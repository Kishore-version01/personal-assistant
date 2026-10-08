"""Unit tests for the lightweight global request router."""

from datetime import datetime, timezone
import pytest

from local.router.models import ActionType, RouteDecision, RouteType
from local.router.router import route_request


@pytest.fixture
def ref_time() -> datetime:
    """Fixed reference: Thursday, Oct 8, 2026 at 14:00:00 UTC."""
    return datetime(2026, 10, 8, 14, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 1. Deterministic Routing — Reminders
# ==============================================================================

def test_route_reminder_create(ref_time: datetime):
    """'Remind me to study tomorrow at 7 PM' routes to DETERMINISTIC."""
    decision = route_request("Remind me to study tomorrow at 7 PM", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.CREATE_REMINDER
    assert decision.confidence == 0.95
    assert decision.raw_query == "Remind me to study tomorrow at 7 PM"


def test_route_reminder_duration(ref_time: datetime):
    """'Remind me in 30 minutes to call Mom' routes to DETERMINISTIC."""
    decision = route_request("Remind me in 30 minutes to call Mom", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.CREATE_REMINDER


def test_route_reminder_recurring(ref_time: datetime):
    """'Remind me to study every weekday at 7 PM' routes to DETERMINISTIC."""
    decision = route_request("Remind me to study every weekday at 7 PM", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.CREATE_REMINDER


def test_route_reminder_list(ref_time: datetime):
    """'Show my reminders' routes to DETERMINISTIC."""
    decision = route_request("Show my reminders", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.LIST_REMINDERS


def test_route_reminder_delete(ref_time: datetime):
    """'Delete reminder 123' routes to DETERMINISTIC."""
    decision = route_request("Delete reminder 123", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.DELETE_REMINDER


def test_route_reminder_snooze(ref_time: datetime):
    """'Snooze reminder 123 by 10 minutes' routes to DETERMINISTIC."""
    decision = route_request("Snooze reminder 123 by 10 minutes", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.SNOOZE_REMINDER


# ==============================================================================
# 2. Deterministic Routing — Tasks
# ==============================================================================

def test_route_task_create_basic(ref_time: datetime):
    """'Add a task to study Physics' routes to DETERMINISTIC."""
    decision = route_request("Add a task to study Physics", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.CREATE_TASK
    assert decision.intent.parameters["title"] == "study Physics"


def test_route_task_create_due_date(ref_time: datetime):
    """'Add Maths assignment due Friday at 5 PM' routes to DETERMINISTIC."""
    decision = route_request("Add Maths assignment due Friday at 5 PM", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.CREATE_TASK
    assert "due_date" in decision.intent.parameters


def test_route_task_create_colon_syntax(ref_time: datetime):
    """'Create task: complete lab record' routes to DETERMINISTIC."""
    decision = route_request("Create task: complete lab record", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.CREATE_TASK


def test_route_task_complete(ref_time: datetime):
    """'Mark Maths assignment complete' routes to DETERMINISTIC."""
    decision = route_request("Mark Maths assignment complete", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.COMPLETE_TASK


def test_route_task_delete(ref_time: datetime):
    """'Delete task 123' routes to DETERMINISTIC."""
    decision = route_request("Delete task 123", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.DELETE_TASK


def test_route_task_list(ref_time: datetime):
    """'Show my tasks' and 'Show pending tasks' route to DETERMINISTIC."""
    d1 = route_request("Show my tasks", ref_time)
    assert d1.route == RouteType.DETERMINISTIC
    assert d1.intent.action == ActionType.LIST_TASKS

    d2 = route_request("Show pending tasks", ref_time)
    assert d2.route == RouteType.DETERMINISTIC
    assert d2.intent.action == ActionType.LIST_TASKS


# ==============================================================================
# 3. Deterministic Routing — Calendar
# ==============================================================================

def test_route_calendar_list(ref_time: datetime):
    """'What's on my calendar tomorrow?' and 'List my events' route to DETERMINISTIC."""
    d1 = route_request("What's on my calendar tomorrow?", ref_time)
    assert d1.route == RouteType.DETERMINISTIC
    assert d1.intent.action == ActionType.LIST_CALENDAR

    d2 = route_request("List my events", ref_time)
    assert d2.route == RouteType.DETERMINISTIC
    assert d2.intent.action == ActionType.LIST_CALENDAR


def test_route_calendar_availability_window(ref_time: datetime):
    """'Am I free between 6 PM and 8 PM tomorrow?' routes to DETERMINISTIC."""
    decision = route_request("Am I free between 6 PM and 8 PM tomorrow?", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent.action == ActionType.CHECK_AVAILABILITY


def test_route_calendar_availability_point(ref_time: datetime):
    """'Am I free at 7 PM tomorrow?' routes to DETERMINISTIC."""
    decision = route_request("Am I free at 7 PM tomorrow?", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent.action == ActionType.CHECK_AVAILABILITY


def test_route_calendar_conflicts(ref_time: datetime):
    """'Do I have any conflicts tomorrow?' routes to DETERMINISTIC."""
    decision = route_request("Do I have any conflicts tomorrow?", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent.action == ActionType.CHECK_CONFLICTS


def test_route_calendar_free_time(ref_time: datetime):
    """'Find free time between 2 PM and 6 PM tomorrow' routes to DETERMINISTIC."""
    decision = route_request("Find free time between 2 PM and 6 PM tomorrow", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent.action == ActionType.FIND_FREE_TIME


# ==============================================================================
# 4. Conversational Wrappers (Do NOT Over-Escalate)
# ==============================================================================

def test_route_conversational_reminder(ref_time: datetime):
    """'Could you remind me to call John at 6 PM?' routes to DETERMINISTIC."""
    decision = route_request("Could you remind me to call John at 6 PM?", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.CREATE_REMINDER


def test_route_conversational_show_tasks(ref_time: datetime):
    """'Can you show me my tasks?' routes to DETERMINISTIC."""
    decision = route_request("Can you show me my tasks?", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.LIST_TASKS


def test_route_conversational_calendar(ref_time: datetime):
    """'Could you tell me what's on my calendar tomorrow?' routes to DETERMINISTIC."""
    decision = route_request(
        "Could you tell me what's on my calendar tomorrow?", ref_time
    )
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.LIST_CALENDAR


def test_route_conversational_i_need_reminder(ref_time: datetime):
    """'I need a reminder to study at 8 PM.' routes to DETERMINISTIC."""
    decision = route_request("I need a reminder to study at 8 PM.", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.CREATE_REMINDER


# ==============================================================================
# 5. AI Escalation Routing
# ==============================================================================

def test_route_ai_plan_study_schedule(ref_time: datetime):
    """'Plan my study schedule for next week' routes to ESCALATE_TO_AI."""
    decision = route_request("Plan my study schedule for next week", ref_time)
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None
    assert decision.confidence == 0.80


def test_route_ai_organize_week_around_classes(ref_time: datetime):
    """'Help me organize my week around my classes' routes to ESCALATE_TO_AI."""
    decision = route_request("Help me organize my week around my classes", ref_time)
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None


def test_route_ai_balance_schedule(ref_time: datetime):
    """'Create a realistic schedule that balances studying and gym' routes to ESCALATE_TO_AI."""
    decision = route_request(
        "Create a realistic schedule that balances studying and gym", ref_time
    )
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None


def test_route_ai_best_time_optimization(ref_time: datetime):
    """'Find the best time for me to study considering my existing commitments' routes to ESCALATE_TO_AI."""
    decision = route_request(
        "Find the best time for me to study considering my existing commitments", ref_time
    )
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None


def test_route_ai_rearrange_week(ref_time: datetime):
    """'Rearrange my week to give me more free time' routes to ESCALATE_TO_AI."""
    decision = route_request("Rearrange my week to give me more free time", ref_time)
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None


def test_route_ai_prioritization(ref_time: datetime):
    """'How should I prioritize these tasks?' routes to ESCALATE_TO_AI."""
    decision = route_request("How should I prioritize these tasks?", ref_time)
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None


def test_route_ai_lot_going_on(ref_time: datetime):
    """'I've got a lot going on next week, help me organize it' routes to ESCALATE_TO_AI."""
    decision = route_request(
        "I've got a lot going on next week, help me organize it", ref_time
    )
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None


def test_route_ai_less_stressful(ref_time: datetime):
    """'Make my schedule less stressful' routes to ESCALATE_TO_AI."""
    decision = route_request("Make my schedule less stressful", ref_time)
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None


def test_route_ai_figure_out_project(ref_time: datetime):
    """'Figure out when I should work on the project' routes to ESCALATE_TO_AI."""
    decision = route_request("Figure out when I should work on the project", ref_time)
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None


def test_route_ai_multi_constraint_reasoning(ref_time: datetime):
    """Multi-constraint scheduling request routes to ESCALATE_TO_AI."""
    query = (
        "Schedule my Physics and Maths study sessions around my classes, "
        "while keeping evenings free and giving me at least one hour of rest between sessions."
    )
    decision = route_request(query, ref_time)
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None


def test_route_ai_tradeoff_strategy(ref_time: datetime):
    """'Help me decide the tradeoff between working today vs tomorrow' routes to ESCALATE_TO_AI."""
    decision = route_request(
        "Help me decide the tradeoff between working today vs tomorrow", ref_time
    )
    assert decision.route == RouteType.ESCALATE_TO_AI
    assert decision.intent is None


# ==============================================================================
# 6. Clarification Routing
# ==============================================================================

@pytest.mark.parametrize(
    "vague_query",
    [
        "Do something with my schedule",
        "Handle my tasks",
        "Take care of tomorrow",
        "Schedule something",
        "Help",
        "What should I do?",
        "Add a task.",
        "Delete task.",
        "Show.",
        "Mark complete.",
        "Am I free",
        "Do I have anything",
        "Hello",
        "What is quantum computing?",
    ],
)
def test_route_ask_clarification(vague_query: str, ref_time: datetime):
    """Ambiguous or unparseable queries route to ASK_CLARIFICATION."""
    decision = route_request(vague_query, ref_time)
    assert decision.route == RouteType.ASK_CLARIFICATION
    assert decision.intent is None
    assert decision.confidence == 0.30


# ==============================================================================
# 7. Robustness & Invalid Input Handling
# ==============================================================================

def test_route_none_input(ref_time: datetime):
    """None query safely returns ASK_CLARIFICATION without crashing."""
    decision = route_request(None, ref_time)
    assert decision.route == RouteType.ASK_CLARIFICATION
    assert decision.intent is None
    assert decision.raw_query == ""


def test_route_empty_and_whitespace(ref_time: datetime):
    """Empty and whitespace queries safely return ASK_CLARIFICATION."""
    d_empty = route_request("", ref_time)
    assert d_empty.route == RouteType.ASK_CLARIFICATION
    assert d_empty.intent is None

    d_ws = route_request("   ", ref_time)
    assert d_ws.route == RouteType.ASK_CLARIFICATION
    assert d_ws.intent is None


def test_route_non_string_input(ref_time: datetime):
    """Non-string objects safely return ASK_CLARIFICATION without crashing."""
    decision = route_request(12345, ref_time)  # type: ignore
    assert decision.route == RouteType.ASK_CLARIFICATION
    assert decision.intent is None


def test_route_whitespace_trimming(ref_time: datetime):
    """Leading and trailing whitespace around valid commands is trimmed."""
    decision = route_request("   Show my tasks   ", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.LIST_TASKS


def test_route_case_insensitivity(ref_time: datetime):
    """ALL-CAPS query parses deterministically."""
    decision = route_request("REMIND ME TO STUDY TOMORROW AT 7 PM", ref_time)
    assert decision.route == RouteType.DETERMINISTIC
    assert decision.intent is not None
    assert decision.intent.action == ActionType.CREATE_REMINDER
