"""Unit tests for the deterministic reminder parser."""

from datetime import date, datetime, time, timedelta, timezone
import pytest

from local.math.recurrence import RecurrenceFreq, RecurrenceRule
from local.router.models import ActionType, ParsedIntent
from local.router.parsers.reminder_parser import parse_reminder_intent


@pytest.fixture
def ref_time() -> datetime:
    """Fixed reference: Thursday, Oct 8, 2026 at 14:00:00 UTC."""
    return datetime(2026, 10, 8, 14, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 1. Create Reminder (One-time) Tests
# ==============================================================================

def test_create_reminder_at_time(ref_time: datetime):
    """'Remind me to study at 7 PM.' parses accurately."""
    result = parse_reminder_intent("Remind me to study at 7 PM.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_REMINDER
    assert result.parameters["title"] == "study"
    assert result.parameters["scheduled_at"] == datetime(2026, 10, 8, 19, 0, 0, tzinfo=timezone.utc)


def test_create_reminder_tomorrow_at_time(ref_time: datetime):
    """'Remind me to study tomorrow at 7 PM.' parses accurately."""
    result = parse_reminder_intent("Remind me to study tomorrow at 7 PM.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_REMINDER
    assert result.parameters["title"] == "study"
    assert result.parameters["scheduled_at"] == datetime(2026, 10, 9, 19, 0, 0, tzinfo=timezone.utc)


def test_create_reminder_relative_duration(ref_time: datetime):
    """'Remind me to study in 30 minutes.' calculates scheduled_at from reference."""
    result = parse_reminder_intent("Remind me to study in 30 minutes.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_REMINDER
    assert result.parameters["title"] == "study"
    assert result.parameters["scheduled_at"] == ref_time + timedelta(minutes=30)


def test_create_reminder_next_weekday(ref_time: datetime):
    """'Remind me to call Mom next Monday at 8 AM.'"""
    result = parse_reminder_intent("Remind me to call Mom next Monday at 8 AM.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_REMINDER
    assert result.parameters["title"] == "call Mom"
    assert result.parameters["scheduled_at"] == datetime(2026, 10, 12, 8, 0, 0, tzinfo=timezone.utc)


def test_create_reminder_title_extraction(ref_time: datetime):
    """'Remind me to study algorithms tomorrow at 7 PM.' extracts multi-word title cleanly."""
    result = parse_reminder_intent("Remind me to study algorithms tomorrow at 7 PM.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_REMINDER
    assert result.parameters["title"] == "study algorithms"
    assert result.parameters["scheduled_at"] == datetime(2026, 10, 9, 19, 0, 0, tzinfo=timezone.utc)


def test_create_reminder_time_first_order(ref_time: datetime):
    """'Remind me at 7 PM to study.' supports inverted order."""
    result = parse_reminder_intent("Remind me at 7 PM to study.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_REMINDER
    assert result.parameters["title"] == "study"
    assert result.parameters["scheduled_at"] == datetime(2026, 10, 8, 19, 0, 0, tzinfo=timezone.utc)


def test_create_reminder_punctuation_handling(ref_time: datetime):
    """Handles various trailing punctuation cleanly."""
    res1 = parse_reminder_intent("Please remind me to call Mom tomorrow at 7 PM!", ref_time)
    assert res1 is not None
    assert res1.parameters["title"] == "call Mom"

    res2 = parse_reminder_intent("Remind me to take medicine in 15 mins...", ref_time)
    assert res2 is not None
    assert res2.parameters["title"] == "take medicine"


# ==============================================================================
# 2. Recurring Reminder Tests
# ==============================================================================

def test_recurring_reminder_daily(ref_time: datetime):
    """'Remind me to study every day at 7 PM.' produces DAILY recurrence rule."""
    result = parse_reminder_intent("Remind me to study every day at 7 PM.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_REMINDER
    assert result.parameters["title"] == "study"
    rule: RecurrenceRule = result.parameters["recurrence"]
    assert rule.frequency == RecurrenceFreq.DAILY
    assert rule.time_of_day == time(19, 0)


def test_recurring_reminder_weekly(ref_time: datetime):
    """'Remind me to study every Monday at 7 PM.' produces WEEKLY recurrence rule."""
    result = parse_reminder_intent("Remind me to study every Monday at 7 PM.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_REMINDER
    assert result.parameters["title"] == "study"
    rule: RecurrenceRule = result.parameters["recurrence"]
    assert rule.frequency == RecurrenceFreq.WEEKLY
    assert rule.days_of_week == [0]
    assert rule.time_of_day == time(19, 0)


def test_recurring_reminder_weekdays(ref_time: datetime):
    """'Remind me to study every weekday at 7 PM.' produces WEEKDAYS recurrence rule."""
    result = parse_reminder_intent("Remind me to study every weekday at 7 PM.", ref_time)
    assert result is not None
    assert result.action == ActionType.CREATE_REMINDER
    assert result.parameters["title"] == "study"
    rule: RecurrenceRule = result.parameters["recurrence"]
    assert rule.frequency == RecurrenceFreq.WEEKDAYS
    assert rule.time_of_day == time(19, 0)


def test_recurring_reminder_specific_weekdays(ref_time: datetime):
    """'Remind me to study every Monday Wednesday Friday at 7 PM.' produces SPECIFIC_DAYS."""
    result = parse_reminder_intent(
        "Remind me to study every Monday Wednesday Friday at 7 PM.", ref_time
    )
    assert result is not None
    assert result.action == ActionType.CREATE_REMINDER
    assert result.parameters["title"] == "study"
    rule: RecurrenceRule = result.parameters["recurrence"]
    assert rule.frequency == RecurrenceFreq.SPECIFIC_DAYS
    assert rule.days_of_week == [0, 2, 4]  # Mon, Wed, Fri
    assert rule.time_of_day == time(19, 0)


def test_recurring_reminder_specific_weekdays_with_commas_and_and(ref_time: datetime):
    """'Remind me to workout every Monday, Wednesday, and Friday at 6:30 AM.'"""
    result = parse_reminder_intent(
        "Remind me to workout every Monday, Wednesday, and Friday at 6:30 AM.", ref_time
    )
    assert result is not None
    rule: RecurrenceRule = result.parameters["recurrence"]
    assert rule.frequency == RecurrenceFreq.SPECIFIC_DAYS
    assert rule.days_of_week == [0, 2, 4]
    assert rule.time_of_day == time(6, 30)


# ==============================================================================
# 3. Delete Reminder Tests
# ==============================================================================

def test_delete_reminder_by_id(ref_time: datetime):
    """'Delete reminder 123.' extracts ID identifier."""
    result = parse_reminder_intent("Delete reminder 123.", ref_time)
    assert result is not None
    assert result.action == ActionType.DELETE_REMINDER
    assert result.parameters["identifier"] == "123"


def test_delete_reminder_by_title(ref_time: datetime):
    """'Delete my study reminder.' extracts title identifier."""
    result = parse_reminder_intent("Delete my study reminder.", ref_time)
    assert result is not None
    assert result.action == ActionType.DELETE_REMINDER
    assert result.parameters["identifier"] == "study"


def test_delete_reminder_for_subject(ref_time: datetime):
    """'Remove the reminder for Maths.' extracts subject identifier."""
    result = parse_reminder_intent("Remove the reminder for Maths.", ref_time)
    assert result is not None
    assert result.action == ActionType.DELETE_REMINDER
    assert result.parameters["identifier"] == "Maths"


def test_delete_reminder_cancel_alias(ref_time: datetime):
    """'Cancel reminder gym session.' extracts title identifier."""
    result = parse_reminder_intent("Cancel reminder gym session.", ref_time)
    assert result is not None
    assert result.action == ActionType.DELETE_REMINDER
    assert result.parameters["identifier"] == "gym session"


# ==============================================================================
# 4. List Reminders Tests
# ==============================================================================

def test_list_all_reminders_variations(ref_time: datetime):
    """Standard list queries return LIST_REMINDERS with empty filter_date."""
    queries = [
        "Show my reminders.",
        "List reminders.",
        "What are my reminders?",
        "Show reminders",
        "List all reminders",
    ]
    for q in queries:
        res = parse_reminder_intent(q, ref_time)
        assert res is not None, f"Failed on query: {q}"
        assert res.action == ActionType.LIST_REMINDERS
        assert res.parameters == {}


def test_list_todays_reminders(ref_time: datetime):
    """'Show today's reminders.' includes today's date filter."""
    result = parse_reminder_intent("Show today's reminders.", ref_time)
    assert result is not None
    assert result.action == ActionType.LIST_REMINDERS
    assert result.parameters["filter_date"] == date(2026, 10, 8)


def test_list_tomorrows_reminders(ref_time: datetime):
    """'Show tomorrow's reminders.' includes tomorrow's date filter."""
    result = parse_reminder_intent("Show tomorrow's reminders.", ref_time)
    assert result is not None
    assert result.action == ActionType.LIST_REMINDERS
    assert result.parameters["filter_date"] == date(2026, 10, 9)


# ==============================================================================
# 5. Snooze Reminder Tests
# ==============================================================================

def test_snooze_reminder_by_minutes(ref_time: datetime):
    """'Snooze reminder 123 by 10 minutes.'"""
    result = parse_reminder_intent("Snooze reminder 123 by 10 minutes.", ref_time)
    assert result is not None
    assert result.action == ActionType.SNOOZE_REMINDER
    assert result.parameters["identifier"] == "123"
    assert result.parameters["duration"] == timedelta(minutes=10)


def test_snooze_reminder_for_hours(ref_time: datetime):
    """'Snooze my study reminder for 1 hour.'"""
    result = parse_reminder_intent("Snooze my study reminder for 1 hour.", ref_time)
    assert result is not None
    assert result.action == ActionType.SNOOZE_REMINDER
    assert result.parameters["identifier"] == "study"
    assert result.parameters["duration"] == timedelta(hours=1)


def test_snooze_reminder_combined_duration(ref_time: datetime):
    """'Snooze reminder 456 by 1 hr 30 mins.'"""
    result = parse_reminder_intent("Snooze reminder 456 by 1 hr 30 mins.", ref_time)
    assert result is not None
    assert result.action == ActionType.SNOOZE_REMINDER
    assert result.parameters["duration"] == timedelta(hours=1, minutes=30)


# ==============================================================================
# 6. Ambiguity & Safety (Must Return None)
# ==============================================================================

@pytest.mark.parametrize(
    "ambiguous_query",
    [
        "Remind me later.",
        "Remind me sometime tomorrow.",
        "Remind me around 7.",
        "Remind me after class.",
        "Remind me tomorrow evening.",
        "Remind me tomorrow at 10.",  # Bare hour without AM/PM is ambiguous
        "Remind me about life.",
        "Remind me to sleep sometime.",
        "Remind me whenever you can.",
        "Delete reminder",           # Missing target identifier
        "Snooze reminder",           # Missing target and duration
        "What is the weather today?",
        "Write a python script",
        "",
        "   ",
    ],
)
def test_ambiguous_and_unsupported_queries_return_none(
    ambiguous_query: str, ref_time: datetime
):
    """Ambiguous or unsupported natural language must return None."""
    assert parse_reminder_intent(ambiguous_query, ref_time) is None
