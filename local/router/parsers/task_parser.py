"""Deterministic task parser module.

Extracts high-confidence task actions (CREATE, COMPLETE, DELETE, LIST) without
AI/LLM calls. Uses existing datetime utilities for due dates/times.
"""

from __future__ import annotations

from datetime import datetime, timedelta
import re
from typing import Any

from local.math.datetime_utils import parse_target_datetime
from local.router.models import ActionType, ParsedIntent

# Conversational or vague indicators that should be rejected
_CONVERSATIONAL_START_RE = re.compile(
    r"^(?:i\s+(?:need|should|want|must|have)|maybe|don't\s+let\s+me|deal\s+with|something\s+about)\b",
    re.IGNORECASE,
)

# Reject incomplete commands that lack a target
_INCOMPLETE_RE = re.compile(
    r"^(?:(?:add|create|make)\s+(?:a\s+)?task|"
    r"(?:delete|remove|cancel)\s+task|"
    r"(?:complete|finish)\s+(?:it|task)|"
    r"show|"
    r"mark\s+(?:as\s+)?(?:done|complete|finished))$",
    re.IGNORECASE,
)


def parse_task_intent(
    text: str,
    reference_time: datetime | None = None,
) -> ParsedIntent | None:
    """Deterministically parse a task command into a structured ParsedIntent.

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

    # Do not parse reminder commands in task parser
    if re.search(r"\bremind\b", cleaned, re.IGNORECASE):
        return None

    # Fast rejection for vague or incomplete commands
    if _CONVERSATIONAL_START_RE.search(cleaned):
        return None
    if _INCOMPLETE_RE.match(cleaned):
        return None

    if reference_time is None:
        reference_time = datetime.now().astimezone()

    # =========================================================================
    # 1. LIST TASKS
    # =========================================================================
    # Today's tasks
    m_list_today = re.match(
        r"^(?:show|list|get|view|what\s+are)\s+(?:all\s+)?(?:my\s+)?(?:today'?s\s+tasks|tasks\s+due\s+today)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_list_today:
        return ParsedIntent(
            action=ActionType.LIST_TASKS,
            parameters={"filter_date": reference_time.date()},
            raw_query=text,
        )

    # Tomorrow's tasks
    m_list_tomorrow = re.match(
        r"^(?:show|list|get|view|what\s+are)\s+(?:all\s+)?(?:my\s+)?(?:tomorrow'?s\s+tasks|tasks\s+due\s+tomorrow)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_list_tomorrow:
        return ParsedIntent(
            action=ActionType.LIST_TASKS,
            parameters={"filter_date": reference_time.date() + timedelta(days=1)},
            raw_query=text,
        )

    # This week's tasks
    m_list_week = re.match(
        r"^(?:show|list|get|view|what\s+are)\s+(?:all\s+)?(?:my\s+)?(?:this\s+week'?s\s+tasks|tasks\s+due\s+this\s+week)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_list_week:
        return ParsedIntent(
            action=ActionType.LIST_TASKS,
            parameters={"filter_range": "this_week"},
            raw_query=text,
        )

    # Pending / Unfinished tasks
    m_list_pending = re.match(
        r"^(?:show|list|get|view|what\s+are)\s+(?:all\s+)?(?:my\s+)?(?:unfinished|pending)\s+tasks$",
        cleaned,
        re.IGNORECASE,
    )
    if m_list_pending:
        return ParsedIntent(
            action=ActionType.LIST_TASKS,
            parameters={"status": "pending"},
            raw_query=text,
        )

    # Completed / Done tasks
    m_list_completed = re.match(
        r"^(?:show|list|get|view|what\s+are)\s+(?:all\s+)?(?:my\s+)?(?:completed|finished|done)\s+tasks$",
        cleaned,
        re.IGNORECASE,
    )
    if m_list_completed:
        return ParsedIntent(
            action=ActionType.LIST_TASKS,
            parameters={"status": "completed"},
            raw_query=text,
        )

    # List all tasks
    m_list_all = re.match(
        r"^(?:(?:show|list|get|view)\s+(?:all\s+)?(?:me\s+)?(?:my\s+)?tasks|what\s+are\s+my\s+tasks)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_list_all:
        return ParsedIntent(
            action=ActionType.LIST_TASKS,
            parameters={},
            raw_query=text,
        )

    # =========================================================================
    # 2. COMPLETE TASK
    # =========================================================================
    # e.g. "Mark Maths assignment complete", "Mark the Physics task done"
    m_mark = re.match(
        r"^mark\s+(?:the\s+)?(.+?)\s+(?:as\s+)?(?:complete|completed|done|finished)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_mark:
        identifier = m_mark.group(1).strip()
        # Clean "task 123" -> "123" if numeric
        m_task_num = re.match(r"^task\s+(\d+)$", identifier, re.IGNORECASE)
        if m_task_num:
            identifier = m_task_num.group(1)
        if identifier and identifier.lower() not in ("it", "task"):
            return ParsedIntent(
                action=ActionType.COMPLETE_TASK,
                parameters={"identifier": identifier},
                raw_query=text,
            )

    # e.g. "Complete the project task", "Finish the lab record task"
    m_complete = re.match(
        r"^(?:complete|finish)\s+(?:the\s+)?(?:task\s+)?(.+)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_complete:
        identifier = m_complete.group(1).strip()
        if identifier and identifier.lower() not in ("it", "task"):
            return ParsedIntent(
                action=ActionType.COMPLETE_TASK,
                parameters={"identifier": identifier},
                raw_query=text,
            )

    # =========================================================================
    # 3. DELETE TASK
    # =========================================================================
    # e.g. "Delete the Maths assignment", "Delete task 123", "Remove the Physics task"
    m_delete = re.match(
        r"^(?:delete|remove|cancel)\s+(?:the\s+)?(?:task\s+)?(.+)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_delete:
        identifier = m_delete.group(1).strip()
        if identifier and identifier.lower() not in ("it", "task", "something"):
            return ParsedIntent(
                action=ActionType.DELETE_TASK,
                parameters={"identifier": identifier},
                raw_query=text,
            )

    # =========================================================================
    # 4. CREATE TASK
    # =========================================================================
    # Patterns for task creation:
    # 4a. "Create task: complete lab record"
    # 4b. "Add a task to study Physics" / "Create a task to finish the project"
    # 4c. "Make a task for submitting the assignment"
    # 4d. "Add Maths assignment [due ...]" / "Add project submission task"
    raw_body: str | None = None

    m_colon = re.match(
        r"^(?:add|create|make)\s+(?:a\s+)?task\s*:\s*(.+)$",
        cleaned,
        re.IGNORECASE,
    )
    if m_colon:
        raw_body = m_colon.group(1).strip()

    if raw_body is None:
        m_to_for = re.match(
            r"^(?:add|create|make)\s+(?:a\s+)?task\s+(?:to|for)\s+(.+)$",
            cleaned,
            re.IGNORECASE,
        )
        if m_to_for:
            raw_body = m_to_for.group(1).strip()

    if raw_body is None:
        m_task = re.match(
            r"^(?:add|create|make)\s+(?:a\s+)?task\s+(.+)$",
            cleaned,
            re.IGNORECASE,
        )
        if m_task:
            raw_body = m_task.group(1).strip()

    if raw_body is None:
        m_add_explicit = re.match(
            r"^add\s+(?:a\s+)?(?P<item>.+?\s+(?:assignment|task|todo|homework|project|record|report|submission).*)$",
            cleaned,
            re.IGNORECASE,
        )
        if m_add_explicit:
            raw_body = m_add_explicit.group("item").strip()

    if raw_body is None:
        m_add_due = re.match(
            r"^add\s+(?:a\s+)?(?P<item>.+?\s+due\s+.*)$",
            cleaned,
            re.IGNORECASE,
        )
        if m_add_due:
            raw_body = m_add_due.group("item").strip()

    if raw_body:
        # Check for due date / time inside raw_body:
        # e.g. "Maths assignment due tomorrow at 7 PM"
        # e.g. "finish Physics in 2 days"
        # e.g. "project submission task due next Friday at 5 PM"
        due_dt: datetime | None = None
        title = raw_body

        # Try splitting on " due (by|on|at)? "
        m_due = re.split(
            r"\s+due(?:\s+by|\s+on|\s+at)?\s+",
            raw_body,
            maxsplit=1,
            flags=re.IGNORECASE,
        )
        if len(m_due) == 2:
            candidate_title = m_due[0].strip()
            due_str = m_due[1].strip()
            parsed_due = parse_target_datetime(due_str, reference_time)
            if parsed_due is not None and candidate_title:
                title = candidate_title
                due_dt = parsed_due

        # If not split by "due", check for trailing duration " in \d+ ..."
        if due_dt is None:
            m_in = re.search(
                r"\s+(in\s+\d+\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m)\b.*)$",
                raw_body,
                re.IGNORECASE,
            )
            if m_in:
                candidate_title = raw_body[: m_in.start()].strip()
                due_str = m_in.group(1).strip()
                parsed_due = parse_target_datetime(due_str, reference_time)
                if parsed_due is not None and candidate_title:
                    title = candidate_title
                    due_dt = parsed_due

        params: dict[str, Any] = {"title": title}
        if due_dt is not None:
            params["due_date"] = due_dt

        if title and title.lower() not in ("task", "it", "something"):
            return ParsedIntent(
                action=ActionType.CREATE_TASK,
                parameters=params,
                raw_query=text,
            )

    return None
