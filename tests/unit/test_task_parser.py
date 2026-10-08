"""Unit tests for the deterministic task parser."""

from datetime import date, datetime, timedelta, timezone
import pytest

from local.router.models import ActionType
from local.router.parsers.task_parser import parse_task_intent


@pytest.fixture
def ref_time() -> datetime:
    """Fixed reference: Thursday, Oct 8, 2026 at 14:00:00 UTC."""
    return datetime(2026, 10, 8, 14, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 1. Create Task Tests
# ==============================================================================

def test_create_task_basic(ref_time: datetime):
    """'Add Maths assignment.' parses basic task title."""
    result = parse_task_intent("Add Maths assignment.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_TASK
    assert result.parameters["title"] == "Maths assignment"
    assert "due_date" not in result.parameters


def test_create_task_to_action(ref_time: datetime):
    """'Add a task to study Physics.' extracts title 'study Physics'."""
    result = parse_task_intent("Add a task to study Physics.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_TASK
    assert result.parameters["title"] == "study Physics"


def test_create_task_finish_project(ref_time: datetime):
    """'Create a task to finish the project.' extracts title."""
    result = parse_task_intent("Create a task to finish the project.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_TASK
    assert result.parameters["title"] == "finish the project"


def test_create_task_colon_syntax(ref_time: datetime):
    """'Create task: complete lab record.' extracts title after colon."""
    result = parse_task_intent("Create task: complete lab record.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_TASK
    assert result.parameters["title"] == "complete lab record"


def test_create_task_for_syntax(ref_time: datetime):
    """'Make a task for submitting the assignment.' extracts title after 'for'."""
    result = parse_task_intent("Make a task for submitting the assignment.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_TASK
    assert result.parameters["title"] == "submitting the assignment"


def test_create_task_due_tomorrow_at_time(ref_time: datetime):
    """'Add Maths assignment due tomorrow at 7 PM.' parses title and due datetime."""
    result = parse_task_intent("Add Maths assignment due tomorrow at 7 PM.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_TASK
    assert result.parameters["title"] == "Maths assignment"
    assert result.parameters["due_date"] == datetime(2026, 10, 9, 19, 0, 0, tzinfo=timezone.utc)


def test_create_task_due_in_duration(ref_time: datetime):
    """'Create a task to finish Physics in 2 days.' parses title and due offset."""
    result = parse_task_intent("Create a task to finish Physics in 2 days.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_TASK
    assert result.parameters["title"] == "finish Physics"
    assert result.parameters["due_date"] == ref_time + timedelta(days=2)


def test_create_task_due_next_weekday_at_time(ref_time: datetime):
    """'Add project submission task due next Friday at 5 PM.'"""
    result = parse_task_intent("Add project submission task due next Friday at 5 PM.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_TASK
    assert result.parameters["title"] == "project submission task"
    assert result.parameters["due_date"] == datetime(2026, 10, 9, 17, 0, 0, tzinfo=timezone.utc)


def test_create_task_punctuation_handling(ref_time: datetime):
    """Handles exclamation marks and ellipses cleanly."""
    result = parse_task_intent("Add chemistry lab report due tomorrow at 10 AM!", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_TASK
    assert result.parameters["title"] == "chemistry lab report"
    assert result.parameters["due_date"] == datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 2. Complete Task Tests
# ==============================================================================

def test_complete_task_by_title_complete(ref_time: datetime):
    """'Mark Maths assignment complete.'"""
    result = parse_task_intent("Mark Maths assignment complete.", ref_time)
    assert result is not None
    assert result.action == ActionType.COMPLETE_TASK
    assert result.parameters["identifier"] == "Maths assignment"


def test_complete_task_by_title_done(ref_time: datetime):
    """'Mark the Physics task done.'"""
    result = parse_task_intent("Mark the Physics task done.", ref_time)
    assert result is not None
    assert result.action == ActionType.COMPLETE_TASK
    assert result.parameters["identifier"] == "Physics task"


def test_complete_task_by_id(ref_time: datetime):
    """'Mark task 123 complete.' and 'Complete task 123.'"""
    res1 = parse_task_intent("Mark task 123 complete.", ref_time)
    assert res1 is not None
    assert res1.action == ActionType.COMPLETE_TASK
    assert res1.parameters["identifier"] == "123"

    res2 = parse_task_intent("Complete task 123.", ref_time)
    assert res2 is not None
    assert res2.action == ActionType.COMPLETE_TASK
    assert res2.parameters["identifier"] == "123"


def test_complete_task_prefix_commands(ref_time: datetime):
    """'Complete the project task.' and 'Finish the lab record task.'"""
    res1 = parse_task_intent("Complete the project task.", ref_time)
    assert res1 is not None
    assert res1.action == ActionType.COMPLETE_TASK
    assert res1.parameters["identifier"] == "project task"

    res2 = parse_task_intent("Finish the lab record task.", ref_time)
    assert res2 is not None
    assert res2.action == ActionType.COMPLETE_TASK
    assert res2.parameters["identifier"] == "lab record task"


# ==============================================================================
# 3. Delete Task Tests
# ==============================================================================

def test_delete_task_by_title(ref_time: datetime):
    """'Delete the Maths assignment.'"""
    result = parse_task_intent("Delete the Maths assignment.", ref_time)
    assert result is not None
    assert result.action == ActionType.DELETE_TASK
    assert result.parameters["identifier"] == "Maths assignment"


def test_delete_task_by_id(ref_time: datetime):
    """'Delete task 123.'"""
    result = parse_task_intent("Delete task 123.", ref_time)
    assert result is not None
    assert result.action == ActionType.DELETE_TASK
    assert result.parameters["identifier"] == "123"


def test_delete_task_remove_and_cancel_aliases(ref_time: datetime):
    """'Remove the Physics task.' and 'Cancel the project task.'"""
    res1 = parse_task_intent("Remove the Physics task.", ref_time)
    assert res1 is not None
    assert res1.action == ActionType.DELETE_TASK
    assert res1.parameters["identifier"] == "Physics task"

    res2 = parse_task_intent("Cancel the project task.", ref_time)
    assert res2 is not None
    assert res2.action == ActionType.DELETE_TASK
    assert res2.parameters["identifier"] == "project task"


# ==============================================================================
# 4. List Tasks Tests
# ==============================================================================

def test_list_all_tasks(ref_time: datetime):
    """Standard list all tasks queries."""
    queries = [
        "Show my tasks.",
        "List tasks.",
        "What are my tasks?",
        "Show tasks",
        "List all tasks",
    ]
    for q in queries:
        res = parse_task_intent(q, ref_time)
        assert res is not None, f"Failed on: {q}"
        assert res.action == ActionType.LIST_TASKS
        assert res.parameters == {}


def test_list_tasks_by_status(ref_time: datetime):
    """'Show unfinished tasks.' and 'Show completed tasks.'"""
    res_pend = parse_task_intent("Show unfinished tasks.", ref_time)
    assert res_pend is not None
    assert res_pend.action == ActionType.LIST_TASKS
    assert res_pend.parameters["status"] == "pending"

    res_comp = parse_task_intent("Show completed tasks.", ref_time)
    assert res_comp is not None
    assert res_comp.action == ActionType.LIST_TASKS
    assert res_comp.parameters["status"] == "completed"


def test_list_tasks_date_filters(ref_time: datetime):
    """Today, tomorrow, and this week filters."""
    res_today = parse_task_intent("Show today's tasks.", ref_time)
    assert res_today is not None
    assert res_today.action == ActionType.LIST_TASKS
    assert res_today.parameters["filter_date"] == date(2026, 10, 8)

    res_due_today = parse_task_intent("Show tasks due today.", ref_time)
    assert res_due_today is not None
    assert res_due_today.parameters["filter_date"] == date(2026, 10, 8)

    res_tomorrow = parse_task_intent("Show tasks due tomorrow.", ref_time)
    assert res_tomorrow is not None
    assert res_tomorrow.parameters["filter_date"] == date(2026, 10, 9)

    res_week = parse_task_intent("Show tasks due this week.", ref_time)
    assert res_week is not None
    assert res_week.parameters["filter_range"] == "this_week"


# ==============================================================================
# 5. Ambiguity & Incomplete Rejection (Must Return None)
# ==============================================================================

@pytest.mark.parametrize(
    "ambiguous_query",
    [
        "I need to study more.",
        "I should finish Physics.",
        "Maybe add something for Maths.",
        "Don't let me forget Physics.",
        "Deal with my assignment.",
        "Something about my project.",
        "Add a task.",
        "Delete task.",
        "Complete it.",
        "Show.",
        "Mark complete.",
        "Make a task.",
        "Remind me to study Physics.",  # Belongs to reminder parser, not task parser
        "How do I solve equations?",
        "",
        "   ",
    ],
)
def test_ambiguous_and_conversational_queries_return_none(
    ambiguous_query: str, ref_time: datetime
):
    """Conversational, incomplete, or ambiguous statements return None."""
    assert parse_task_intent(ambiguous_query, ref_time) is None
