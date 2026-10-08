"""Deterministic reminder parser module.

Extracts high-confidence reminder actions (CREATE, DELETE, LIST, SNOOZE) without
AI/LLM calls. Uses existing datetime and recurrence math modules.
"""

from __future__ import annotations

from datetime import datetime, time, timedelta
import re
from typing import Any

from local.math.datetime_utils import parse_target_datetime, WEEKDAYS
from local.math.recurrence import RecurrenceFreq, RecurrenceRule
from local.router.models import ActionType, ParsedIntent

# Phrases that indicate imprecise, subjective, or unsupported natural language
_AMBIGUOUS_PATTERNS = [
    r"\blater\b",
    r"\bsometime\b",
    r"\baround\b",
    r"\babout\b",
    r"\bapprox(?:imately)?\b",
    r"\bafter\s+(?:class|lunch|dinner|school|work|meeting)\b",
    r"\b(?:in\s+the\s+)?(?:morning|evening|afternoon|night)ish\b",
    r"\btomorrow\s+evening\b",
    r"\btoday\s+evening\b",
    r"\bwhenever\b",
    r"\bsomeday\b",
]

_AMBIGUOUS_RE = re.compile("|".join(_AMBIGUOUS_PATTERNS), re.IGNORECASE)

# Duration regex for snooze commands (e.g. "10 minutes", "30 mins", "1 hour", "2 hrs 15 mins")
_SNOOZE_DUR_RE = re.compile(
    r"^(?:(?P<hours>\d+)\s*(?:hours?|hrs?|hr|h)\b)?\s*(?:and\s*)?"
    r"(?:(?P<minutes>\d+)\s*(?:minutes?|mins?|min|m)\b)?$",
    re.IGNORECASE,
)

# Helper regex for clock expression in recurrence
_CLOCK_RE = re.compile(
    r"\b((?:noon|midnight|(?:0?[1-9]|1[0-2])(?::[0-5]\d)?(?::[0-5]\d)?\s*[ap]m|(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?))$",
    re.IGNORECASE,
)


def _parse_snooze_duration(text: str) -> timedelta | None:
    text = text.strip()
    m = _SNOOZE_DUR_RE.match(text)
    if not m:
        return None
    h = int(m.group("hours")) if m.group("hours") else 0
    m_val = int(m.group("minutes")) if m.group("minutes") else 0
    if h == 0 and m_val == 0:
        return None
    return timedelta(hours=h, minutes=m_val)


def _parse_recurrence_pattern(text: str) -> RecurrenceRule | None:
    """Parse expressions like 'every day at 7 PM', 'every Monday at 7 PM',
    'every weekday at 7 PM', 'every Monday Wednesday Friday at 7 PM'.
    """
    text = text.strip()
    # Expect text starting with optional "every "
    if text.lower().startswith("every "):
        text = text[6:].strip()

    # Split off the clock expression at the end
    clock_split = re.split(r"\s+at\s+", text, maxsplit=1, flags=re.IGNORECASE)
    if len(clock_split) != 2:
        return None

    freq_str, time_str = clock_split[0].strip(), clock_split[1].strip()

    # Parse time_str using clock parser
    clock_match = _CLOCK_RE.match(time_str)
    if not clock_match:
        return None

    from local.math.datetime_utils import _parse_clock_expression

    t_val = _parse_clock_expression(time_str)
    if t_val is None:
        return None

    lower_freq = freq_str.lower()

    if lower_freq in ("day", "days"):
        return RecurrenceRule(frequency=RecurrenceFreq.DAILY, time_of_day=t_val)

    if lower_freq in ("weekday", "weekdays"):
        return RecurrenceRule(frequency=RecurrenceFreq.WEEKDAYS, time_of_day=t_val)

    if lower_freq in WEEKDAYS:
        wd = WEEKDAYS[lower_freq]
        return RecurrenceRule(
            frequency=RecurrenceFreq.WEEKLY,
            days_of_week=[wd],
            time_of_day=t_val,
        )

    # Multi-weekday check (e.g. "Monday Wednesday Friday", "Monday, Wednesday and Friday")
    tokens = [
        t.strip().rstrip(",").lower()
        for t in re.split(r"[\s,]+|\s+and\s+", freq_str, flags=re.IGNORECASE)
        if t.strip() and t.strip().lower() != "and"
    ]
    if tokens and all(t in WEEKDAYS for t in tokens):
        wds = sorted(list(set(WEEKDAYS[t] for t in tokens)))
        return RecurrenceRule(
            frequency=RecurrenceFreq.SPECIFIC_DAYS,
            days_of_week=wds,
            time_of_day=t_val,
        )

    return None


def parse_reminder_intent(
    text: str,
    reference_time: datetime | None = None,
) -> ParsedIntent | None:
    """Deterministically parse a reminder command into a structured ParsedIntent.

    Args:
        text: User query string.
        reference_time: Anchor datetime for relative calculations.

    Returns:
        ParsedIntent on high-confidence match; None if ambiguous or unsupported.
    """
    if not text or not isinstance(text, str):
        return None

    cleaned = text.strip()
    cleaned = re.sub(r"[.?!]+$", "", cleaned).strip()
    if not cleaned:
        return None

    # Ambiguity fast-rejection
    if _AMBIGUOUS_RE.search(cleaned):
        return None

    if reference_time is None:
        reference_time = datetime.now().astimezone()

    # =========================================================================
    # 1. LIST REMINDERS
    # =========================================================================
    # e.g. "show today's reminders", "show tomorrow's reminders"
    m_list_today = re.match(
        r"^(?:show|list|get|view|what\s+are)\s+(?:all\s+)?today'?s\s+reminders$",
        cleaned,
        re.IGNORECASE,
    )
    if m_list_today:
        return ParsedIntent(
            action=ActionType.LIST_REMINDERS,
            parameters={"filter_date": reference_time.date()},
            raw_query=text,
        )

    m_list_tomorrow = re.match(
        r"^(?:show|list|get|view|what\s+are)\s+(?:all\s+)?tomorrow'?s\s+reminders$",
        cleaned,
        re.IGNORECASE,
    )
    if m_list_tomorrow:
        return ParsedIntent(
            action=ActionType.LIST_REMINDERS,
            parameters={"filter_date": reference_time.date() + timedelta(days=1)},
            raw_query=text,
        )

    # e.g. "show my reminders", "list reminders", "what are my reminders?"
    m_list_all = re.match(
        r"^(?:(?:show|list|get|view)\s+(?:all\s+)?(?:my\s+)?reminders|what\s+are\s+my\s+reminders)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_list_all:
        return ParsedIntent(
            action=ActionType.LIST_REMINDERS,
            parameters={},
            raw_query=text,
        )

    # =========================================================================
    # 2. DELETE REMINDER
    # =========================================================================
    # e.g. "Delete my study reminder"
    m_del_my = re.match(
        r"^(?:delete|remove|cancel)\s+my\s+(.+?)\s+reminder$",
        cleaned,
        re.IGNORECASE,
    )
    if m_del_my:
        identifier = m_del_my.group(1).strip()
        if identifier:
            return ParsedIntent(
                action=ActionType.DELETE_REMINDER,
                parameters={"identifier": identifier},
                raw_query=text,
            )

    # e.g. "Remove the reminder for Maths", "Delete reminder for Maths"
    m_del_for = re.match(
        r"^(?:delete|remove|cancel)\s+(?:the\s+|my\s+)?reminder\s+for\s+(.+)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_del_for:
        identifier = m_del_for.group(1).strip()
        if identifier:
            return ParsedIntent(
                action=ActionType.DELETE_REMINDER,
                parameters={"identifier": identifier},
                raw_query=text,
            )

    # e.g. "Delete reminder 123", "Delete reminder study"
    m_del_direct = re.match(
        r"^(?:delete|remove|cancel)\s+(?:the\s+|my\s+)?reminder\s+(?:with\s+id\s+|id\s+|called\s+|named\s+)?(.+)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_del_direct:
        identifier = m_del_direct.group(1).strip()
        if identifier:
            return ParsedIntent(
                action=ActionType.DELETE_REMINDER,
                parameters={"identifier": identifier},
                raw_query=text,
            )

    # =========================================================================
    # 3. SNOOZE REMINDER
    # =========================================================================
    # e.g. "Snooze reminder 123 by 10 minutes", "Snooze my study reminder for 30 minutes"
    m_snooze = re.match(
        r"^snooze\s+(?:the\s+|my\s+)?reminder\s+(?P<target>.+?)\s+(?:by|for)\s+(?P<dur>.+)$",
        cleaned,
        re.IGNORECASE,
    )
    if not m_snooze:
        m_snooze = re.match(
            r"^snooze\s+my\s+(?P<target>.+?)\s+reminder\s+(?:by|for)\s+(?P<dur>.+)$",
            cleaned,
            re.IGNORECASE,
        )

    if m_snooze:
        target = m_snooze.group("target").strip()
        dur_str = m_snooze.group("dur").strip()
        dur = _parse_snooze_duration(dur_str)
        if target and dur is not None:
            return ParsedIntent(
                action=ActionType.SNOOZE_REMINDER,
                parameters={"identifier": target, "duration": dur},
                raw_query=text,
            )

    # =========================================================================
    # 4. RECURRING CREATE REMINDER
    # =========================================================================
    # e.g. "Remind me to study every day at 7 PM"
    m_rec = re.match(
        r"^(?:please\s+)?remind\s+me(?:\s+to)?\s+(?P<title>.+?)\s+every\s+(?P<rec>.+)$",
        cleaned,
        re.IGNORECASE,
    )
    if not m_rec:
        m_rec = re.match(
            r"^(?:please\s+)?remind\s+me\s+every\s+(?P<rec>.+?)\s+to\s+(?P<title>.+)$",
            cleaned,
            re.IGNORECASE,
        )

    if m_rec:
        title = m_rec.group("title").strip()
        rec_str = m_rec.group("rec").strip()
        rule = _parse_recurrence_pattern("every " + rec_str)
        if title and rule is not None:
            return ParsedIntent(
                action=ActionType.CREATE_REMINDER,
                parameters={
                    "title": title,
                    "recurrence": rule,
                    "time_of_day": rule.time_of_day,
                },
                raw_query=text,
            )

    # =========================================================================
    # 5. ONE-TIME CREATE REMINDER
    # =========================================================================
    # Pattern A: Time first, e.g. "Remind me at 7 PM to study", "Remind me in 30 minutes to call Mom"
    m_create_time_first = re.match(
        r"^(?:please\s+)?remind\s+me\s+(?P<time_expr>.+?)\s+to\s+(?P<title>.+)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_create_time_first:
        time_expr = m_create_time_first.group("time_expr").strip()
        # Clean leading "at " if present
        cleaned_time_expr = re.sub(r"^at\s+", "", time_expr, flags=re.IGNORECASE)
        dt = parse_target_datetime(cleaned_time_expr, reference_time) or parse_target_datetime(
            time_expr, reference_time
        )
        title = m_create_time_first.group("title").strip()
        if dt is not None and title:
            return ParsedIntent(
                action=ActionType.CREATE_REMINDER,
                parameters={"title": title, "scheduled_at": dt},
                raw_query=text,
            )

    # Pattern B: Title first, e.g. "Remind me to study algorithms tomorrow at 7 PM"
    m_create_title_first = re.match(
        r"^(?:please\s+)?remind\s+me(?:\s+to)?\s+(?P<body_text>.+)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_create_title_first:
        body = m_create_title_first.group("body_text").strip()

        # Iterate split points from left to right to match the longest valid temporal expression
        words = body.split()
        for i in range(1, len(words)):
            candidate_title = " ".join(words[:i]).strip()
            candidate_time = " ".join(words[i:]).strip()

            # Clean leading connector "at " or "on " for datetime parsing
            cleaned_time = re.sub(r"^(?:at|on)\s+", "", candidate_time, flags=re.IGNORECASE)

            dt = parse_target_datetime(cleaned_time, reference_time) or parse_target_datetime(
                candidate_time, reference_time
            )

            # Strip trailing connectors if left on candidate_title (e.g. "at", "on")
            candidate_title = re.sub(
                r"\s+(?:at|on|for)$", "", candidate_title, flags=re.IGNORECASE
            ).strip()

            if dt is not None and candidate_title:
                return ParsedIntent(
                    action=ActionType.CREATE_REMINDER,
                    parameters={"title": candidate_title, "scheduled_at": dt},
                    raw_query=text,
                )

    return None
