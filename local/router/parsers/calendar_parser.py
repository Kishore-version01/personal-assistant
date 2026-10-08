"""Deterministic calendar query parser module.

Extracts high-confidence calendar actions (LIST_CALENDAR, CHECK_AVAILABILITY,
CHECK_CONFLICTS, FIND_FREE_TIME) without AI/LLM calls. Uses existing datetime
utilities for interval and date resolution.
"""

from __future__ import annotations

from datetime import datetime, timedelta
import re
from typing import Any

from local.math.datetime_utils import _parse_clock_expression, _parse_date_expression
from local.router.models import ActionType, ParsedIntent

# Strict regex components for unambiguous clock and date matching
_CLOCK_PAT = (
    r"(?:noon|midnight|(?:0?[1-9]|1[0-2])(?::[0-5]\d)?\s*[ap]m|(?:[01]?\d|2[0-3]):[0-5]\d)"
)

_DATE_PAT = (
    r"(?:today|tomorrow|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|"
    r"(?:this\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))"
)

# Ambiguous phrases, subjective questions, or open-ended scheduling requests
_AMBIGUOUS_CALENDAR_RE = re.compile(
    r"\b(?:"
    r"later|"
    r"after\s+(?:class|lunch|dinner|work|school|meeting)|"
    r"(?:tomorrow|today|yesterday)\s+evening|"
    r"(?:in\s+the\s+)?(?:evening|morning|afternoon|night)|"
    r"good\s+time|"
    r"some\s+time|"
    r"someone|"
    r"something|"
    r"for\s+studying|"
    r"make\s+room|"
    r"schedule\s+(?:something|a\s+meeting|for\s+me)|"
    r"when\s+should\s+i|"
    r"can\s+i\s+meet|"
    r"sometime"
    r")\b",
    re.IGNORECASE,
)

# Reject reminder and task commands from being stolen by calendar parser
_REMINDER_TASK_KEYWORD_RE = re.compile(
    r"\b(?:remind|task|assignment|todo|homework)\b",
    re.IGNORECASE,
)


def _resolve_target_date(date_str: str | None, reference_time: datetime) -> Any:
    if not date_str:
        return reference_time.date()
    cleaned = date_str.strip().lower()
    if cleaned in ("today", "today's"):
        return reference_time.date()
    if cleaned in ("tomorrow", "tomorrow's"):
        return reference_time.date() + timedelta(days=1)
    parsed = _parse_date_expression(cleaned, reference_time)
    if parsed is not None:
        return parsed
    return None


def parse_calendar_intent(
    query: str,
    reference_time: datetime | None = None,
) -> ParsedIntent | None:
    """Deterministically parse a calendar query into a structured ParsedIntent.

    Args:
        query: User input string.
        reference_time: Anchor datetime for relative calculations.

    Returns:
        ParsedIntent on high-confidence match; None if ambiguous or unsupported.
    """
    if not query or not isinstance(query, str):
        return None

    cleaned = query.strip()
    cleaned = re.sub(r"[.?!]+$", "", cleaned).strip()
    if not cleaned:
        return None

    # Do not handle reminders or tasks
    if _REMINDER_TASK_KEYWORD_RE.search(cleaned):
        return None

    # Reject open-ended, vague, or subjective queries
    if _AMBIGUOUS_CALENDAR_RE.search(cleaned):
        return None

    if reference_time is None:
        reference_time = datetime.now().astimezone()

    tz = reference_time.tzinfo

    # =========================================================================
    # 1. FIND FREE TIME
    # =========================================================================
    # 1a. Bounded window: e.g. "Find free time between 2 PM and 6 PM tomorrow",
    # "Find a free slot from 10 AM to 4 PM today"
    m_free_window = re.match(
        rf"^find\s+(?:an?\s+)?(?:free\s+time|available\s+slot|free\s+slot)\s+"
        rf"(?:between\s+(?P<b_t1>{_CLOCK_PAT})\s+and\s+(?P<b_t2>{_CLOCK_PAT})|"
        rf"from\s+(?P<f_t1>{_CLOCK_PAT})\s+to\s+(?P<f_t2>{_CLOCK_PAT}))"
        rf"(?:\s+(?P<date>{_DATE_PAT}))?$",
        cleaned,
        re.IGNORECASE,
    )
    if m_free_window:
        t1_str = m_free_window.group("b_t1") or m_free_window.group("f_t1")
        t2_str = m_free_window.group("b_t2") or m_free_window.group("f_t2")
        date_str = m_free_window.group("date")

        t1 = _parse_clock_expression(t1_str) if t1_str else None
        t2 = _parse_clock_expression(t2_str) if t2_str else None
        d = _resolve_target_date(date_str, reference_time)

        if t1 is not None and t2 is not None and d is not None:
            start_dt = datetime.combine(d, t1, tzinfo=tz)
            end_dt = datetime.combine(d, t2, tzinfo=tz)
            if end_dt <= start_dt:
                end_dt += timedelta(days=1)
            return ParsedIntent(
                action=ActionType.FIND_FREE_TIME,
                parameters={"start_time": start_dt, "end_time": end_dt},
                raw_query=query,
            )

    # 1b. Whole day: e.g. "Find free time tomorrow", "Find an available slot tomorrow"
    m_free_day = re.match(
        rf"^find\s+(?:an?\s+)?(?:free\s+time|available\s+slot|free\s+slot)"
        rf"(?:\s+(?:on|for))?\s*(?P<date>{_DATE_PAT})?$",
        cleaned,
        re.IGNORECASE,
    )
    if m_free_day:
        date_str = m_free_day.group("date")
        d = _resolve_target_date(date_str, reference_time)
        if d is not None:
            return ParsedIntent(
                action=ActionType.FIND_FREE_TIME,
                parameters={"filter_date": d},
                raw_query=query,
            )

    # =========================================================================
    # 2. CHECK CONFLICTS
    # =========================================================================
    # e.g. "Do I have any conflicts tomorrow?", "Are there conflicts on my calendar today?",
    # "Check for calendar conflicts tomorrow", "Do I have overlapping events tomorrow?"
    m_conflicts = re.match(
        rf"^(?:(?:do\s+i\s+have|are\s+there)\s+(?:any\s+)?(?:conflicts|overlapping\s+events)|"
        rf"check\s+(?:for\s+)?(?:calendar\s+)?conflicts)"
        rf"(?:\s+on\s+my\s+calendar)?"
        rf"(?:\s+(?P<date>{_DATE_PAT}))?$",
        cleaned,
        re.IGNORECASE,
    )
    if m_conflicts:
        date_str = m_conflicts.group("date")
        params: dict[str, Any] = {}
        if date_str:
            d = _resolve_target_date(date_str, reference_time)
            if d is not None:
                params["filter_date"] = d
            else:
                return None
        return ParsedIntent(
            action=ActionType.CHECK_CONFLICTS,
            parameters=params,
            raw_query=query,
        )

    # =========================================================================
    # 3. CHECK AVAILABILITY
    # =========================================================================
    # 3a. Bounded window:
    # e.g. "Am I free between 6 PM and 8 PM tomorrow?", "Am I available from 10 AM to 12 PM today?",
    # "Do I have anything between 3 PM and 5 PM tomorrow?", "Am I free from 14:00 to 16:00?"
    m_avail_window = re.match(
        rf"^(?:am\s+i\s+(?:free|available)|do\s+i\s+have\s+(?:anything|any\s+events?|any\s+meetings?))\s+"
        rf"(?:between\s+(?P<b_t1>{_CLOCK_PAT})\s+and\s+(?P<b_t2>{_CLOCK_PAT})|"
        rf"from\s+(?P<f_t1>{_CLOCK_PAT})\s+to\s+(?P<f_t2>{_CLOCK_PAT}))"
        rf"(?:\s+(?P<date>{_DATE_PAT}))?$",
        cleaned,
        re.IGNORECASE,
    )
    if m_avail_window:
        t1_str = m_avail_window.group("b_t1") or m_avail_window.group("f_t1")
        t2_str = m_avail_window.group("b_t2") or m_avail_window.group("f_t2")
        date_str = m_avail_window.group("date")

        t1 = _parse_clock_expression(t1_str) if t1_str else None
        t2 = _parse_clock_expression(t2_str) if t2_str else None
        d = _resolve_target_date(date_str, reference_time)

        if t1 is not None and t2 is not None and d is not None:
            start_dt = datetime.combine(d, t1, tzinfo=tz)
            end_dt = datetime.combine(d, t2, tzinfo=tz)
            if end_dt <= start_dt:
                end_dt += timedelta(days=1)
            return ParsedIntent(
                action=ActionType.CHECK_AVAILABILITY,
                parameters={"start_time": start_dt, "end_time": end_dt},
                raw_query=query,
            )

    # 3b. Point in time:
    # e.g. "Do I have anything at 5 PM tomorrow?", "Do I have an event at 10 AM today?",
    # "Am I free at 7 PM tomorrow?", "What's happening at 3 PM?"
    m_avail_point = re.match(
        rf"^(?:am\s+i\s+(?:free|available)|do\s+i\s+have\s+(?:anything|an\s+event|a\s+meeting|any\s+meetings?)|what'?s\s+(?:happening|on\s+my\s+schedule))\s+"
        rf"at\s+(?P<time>{_CLOCK_PAT})"
        rf"(?:\s+(?P<date>{_DATE_PAT}))?$",
        cleaned,
        re.IGNORECASE,
    )
    if m_avail_point:
        t_str = m_avail_point.group("time")
        date_str = m_avail_point.group("date")

        t = _parse_clock_expression(t_str) if t_str else None
        d = _resolve_target_date(date_str, reference_time)

        if t is not None and d is not None:
            point_dt = datetime.combine(d, t, tzinfo=tz)
            return ParsedIntent(
                action=ActionType.CHECK_AVAILABILITY,
                parameters={"start_time": point_dt, "end_time": point_dt},
                raw_query=query,
            )

    # =========================================================================
    # 4. LIST CALENDAR
    # =========================================================================
    # Specific phrases for today's / tomorrow's events
    m_events_day = re.match(
        r"^(?:show|list|get|view|what\s+are)\s+(?:all\s+)?(?P<day>today|tomorrow)'?s\s+events$",
        cleaned,
        re.IGNORECASE,
    )
    if m_events_day:
        day_word = m_events_day.group("day").lower()
        d = _resolve_target_date(day_word, reference_time)
        return ParsedIntent(
            action=ActionType.LIST_CALENDAR,
            parameters={"filter_date": d},
            raw_query=query,
        )

    # General calendar listing
    m_list_cal = re.match(
        rf"^(?:(?:show|list|get|view)\s+(?:all\s+)?(?:my\s+)?(?:calendar|events)|"
        rf"what\s+(?:is|are)\s+on\s+my\s+calendar|"
        rf"what'?s\s+on\s+my\s+calendar)"
        rf"(?:\s+(?:for|on))?"
        rf"(?:\s+(?P<date>{_DATE_PAT}))?$",
        cleaned,
        re.IGNORECASE,
    )
    if m_list_cal:
        date_str = m_list_cal.group("date")
        params_cal: dict[str, Any] = {}
        if date_str:
            d = _resolve_target_date(date_str, reference_time)
            if d is not None:
                params_cal["filter_date"] = d
            else:
                return None
        return ParsedIntent(
            action=ActionType.LIST_CALENDAR,
            parameters=params_cal,
            raw_query=query,
        )

    return None
