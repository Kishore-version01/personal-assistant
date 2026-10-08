"""Unit tests for the deterministic calendar query parser."""

from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import pytest

from local.router.models import ActionType
from local.router.parsers.calendar_parser import parse_calendar_intent


@pytest.fixture
def ref_time() -> datetime:
    """Fixed reference: Thursday, Oct 8, 2026 at 14:00:00 UTC."""
    return datetime(2026, 10, 8, 14, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 1. List Calendar Tests
# ==============================================================================

def test_list_calendar_unfiltered(ref_time: datetime):
    """'Show my calendar' and 'List my events' return unfiltered LIST_CALENDAR."""
    queries = [
        "Show my calendar",
        "List my events",
        "What is on my calendar?",
        "What's on my calendar?",
        "Show calendar",
    ]
    for q in queries:
        res = parse_calendar_intent(q, ref_time)
        assert res is not None, f"Failed on: {q}"
        assert res.action == ActionType.LIST_CALENDAR
        assert res.parameters == {}
        assert res.raw_query == q


def test_list_calendar_today(ref_time: datetime):
    """'Show my calendar today' and 'Show today's events' filter by today's date."""
    res1 = parse_calendar_intent("Show my calendar today", ref_time)
    assert res1 is not None
    assert res1.action == ActionType.LIST_CALENDAR
    assert res1.parameters["filter_date"] == date(2026, 10, 8)

    res2 = parse_calendar_intent("Show today's events", ref_time)
    assert res2 is not None
    assert res2.action == ActionType.LIST_CALENDAR
    assert res2.parameters["filter_date"] == date(2026, 10, 8)


def test_list_calendar_tomorrow(ref_time: datetime):
    """'What's on my calendar tomorrow?' and 'Show tomorrow's events' filter by tomorrow."""
    res1 = parse_calendar_intent("What's on my calendar tomorrow?", ref_time)
    assert res1 is not None
    assert res1.action == ActionType.LIST_CALENDAR
    assert res1.parameters["filter_date"] == date(2026, 10, 9)

    res2 = parse_calendar_intent("Show tomorrow's events", ref_time)
    assert res2 is not None
    assert res2.action == ActionType.LIST_CALENDAR
    assert res2.parameters["filter_date"] == date(2026, 10, 9)


# ==============================================================================
# 2. Check Availability Tests (Bounded Window)
# ==============================================================================

def test_check_availability_window_between_tomorrow(ref_time: datetime):
    """'Am I free between 6 PM and 8 PM tomorrow?'"""
    res = parse_calendar_intent("Am I free between 6 PM and 8 PM tomorrow?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_AVAILABILITY
    assert res.parameters["start_time"] == datetime(2026, 10, 9, 18, 0, 0, tzinfo=timezone.utc)
    assert res.parameters["end_time"] == datetime(2026, 10, 9, 20, 0, 0, tzinfo=timezone.utc)


def test_check_availability_window_from_to_today(ref_time: datetime):
    """'Am I available from 10 AM to 12 PM today?'"""
    res = parse_calendar_intent("Am I available from 10 AM to 12 PM today?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_AVAILABILITY
    assert res.parameters["start_time"] == datetime(2026, 10, 8, 10, 0, 0, tzinfo=timezone.utc)
    assert res.parameters["end_time"] == datetime(2026, 10, 8, 12, 0, 0, tzinfo=timezone.utc)


def test_check_availability_window_24h_format(ref_time: datetime):
    """'Am I free from 14:00 to 16:00?' defaults to today in 24h clock."""
    res = parse_calendar_intent("Am I free from 14:00 to 16:00?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_AVAILABILITY
    assert res.parameters["start_time"] == datetime(2026, 10, 8, 14, 0, 0, tzinfo=timezone.utc)
    assert res.parameters["end_time"] == datetime(2026, 10, 8, 16, 0, 0, tzinfo=timezone.utc)


def test_check_availability_do_i_have_anything_between(ref_time: datetime):
    """'Do I have anything between 3 PM and 5 PM tomorrow?'"""
    res = parse_calendar_intent("Do I have anything between 3 PM and 5 PM tomorrow?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_AVAILABILITY
    assert res.parameters["start_time"] == datetime(2026, 10, 9, 15, 0, 0, tzinfo=timezone.utc)
    assert res.parameters["end_time"] == datetime(2026, 10, 9, 17, 0, 0, tzinfo=timezone.utc)


def test_check_availability_preserves_timezone():
    """Preserves custom timezone (e.g. Asia/Kolkata)."""
    tz_ist = ZoneInfo("Asia/Kolkata")
    ist_ref = datetime(2026, 10, 8, 14, 0, 0, tzinfo=tz_ist)
    res = parse_calendar_intent("Am I free between 6 PM and 8 PM tomorrow?", ist_ref)
    assert res is not None
    assert res.parameters["start_time"].tzinfo == tz_ist
    assert res.parameters["start_time"] == datetime(2026, 10, 9, 18, 0, 0, tzinfo=tz_ist)


# ==============================================================================
# 3. Check Specific Time Point Tests
# ==============================================================================

def test_check_specific_time_tomorrow_pm(ref_time: datetime):
    """'Do I have anything at 5 PM tomorrow?'"""
    res = parse_calendar_intent("Do I have anything at 5 PM tomorrow?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_AVAILABILITY
    expected = datetime(2026, 10, 9, 17, 0, 0, tzinfo=timezone.utc)
    assert res.parameters["start_time"] == expected
    assert res.parameters["end_time"] == expected


def test_check_specific_time_today_am(ref_time: datetime):
    """'Do I have an event at 10 AM today?'"""
    res = parse_calendar_intent("Do I have an event at 10 AM today?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_AVAILABILITY
    expected = datetime(2026, 10, 8, 10, 0, 0, tzinfo=timezone.utc)
    assert res.parameters["start_time"] == expected
    assert res.parameters["end_time"] == expected


def test_check_specific_time_am_i_free_at(ref_time: datetime):
    """'Am I free at 7 PM tomorrow?'"""
    res = parse_calendar_intent("Am I free at 7 PM tomorrow?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_AVAILABILITY
    expected = datetime(2026, 10, 9, 19, 0, 0, tzinfo=timezone.utc)
    assert res.parameters["start_time"] == expected
    assert res.parameters["end_time"] == expected


def test_check_specific_time_whats_happening_at(ref_time: datetime):
    """'What's happening at 3 PM?' defaults to today."""
    res = parse_calendar_intent("What's happening at 3 PM?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_AVAILABILITY
    expected = datetime(2026, 10, 8, 15, 0, 0, tzinfo=timezone.utc)
    assert res.parameters["start_time"] == expected
    assert res.parameters["end_time"] == expected


# ==============================================================================
# 4. Check Conflicts Tests
# ==============================================================================

def test_check_conflicts_tomorrow(ref_time: datetime):
    """'Do I have any conflicts tomorrow?'"""
    res = parse_calendar_intent("Do I have any conflicts tomorrow?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_CONFLICTS
    assert res.parameters["filter_date"] == date(2026, 10, 9)


def test_check_conflicts_today(ref_time: datetime):
    """'Are there conflicts on my calendar today?'"""
    res = parse_calendar_intent("Are there conflicts on my calendar today?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_CONFLICTS
    assert res.parameters["filter_date"] == date(2026, 10, 8)


def test_check_conflicts_overlapping_events(ref_time: datetime):
    """'Do I have overlapping events tomorrow?'"""
    res = parse_calendar_intent("Do I have overlapping events tomorrow?", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_CONFLICTS
    assert res.parameters["filter_date"] == date(2026, 10, 9)


def test_check_conflicts_unfiltered(ref_time: datetime):
    """'Check for calendar conflicts' returns unfiltered CHECK_CONFLICTS."""
    res = parse_calendar_intent("Check for calendar conflicts", ref_time)
    assert res is not None
    assert res.action == ActionType.CHECK_CONFLICTS
    assert res.parameters == {}


# ==============================================================================
# 5. Find Free Time Tests
# ==============================================================================

def test_find_free_time_whole_day_tomorrow(ref_time: datetime):
    """'Find free time tomorrow' and 'Find an available slot tomorrow'."""
    res1 = parse_calendar_intent("Find free time tomorrow", ref_time)
    assert res1 is not None
    assert res1.action == ActionType.FIND_FREE_TIME
    assert res1.parameters["filter_date"] == date(2026, 10, 9)

    res2 = parse_calendar_intent("Find an available slot tomorrow", ref_time)
    assert res2 is not None
    assert res2.action == ActionType.FIND_FREE_TIME
    assert res2.parameters["filter_date"] == date(2026, 10, 9)


def test_find_free_time_whole_day_today(ref_time: datetime):
    """'Find free time today'"""
    res = parse_calendar_intent("Find free time today", ref_time)
    assert res is not None
    assert res.action == ActionType.FIND_FREE_TIME
    assert res.parameters["filter_date"] == date(2026, 10, 8)


def test_find_free_time_bounded_window_between(ref_time: datetime):
    """'Find free time between 2 PM and 6 PM tomorrow'"""
    res = parse_calendar_intent("Find free time between 2 PM and 6 PM tomorrow", ref_time)
    assert res is not None
    assert res.action == ActionType.FIND_FREE_TIME
    assert res.parameters["start_time"] == datetime(2026, 10, 9, 14, 0, 0, tzinfo=timezone.utc)
    assert res.parameters["end_time"] == datetime(2026, 10, 9, 18, 0, 0, tzinfo=timezone.utc)


def test_find_free_time_bounded_window_from_to_today(ref_time: datetime):
    """'Find a free slot from 10 AM to 4 PM today'"""
    res = parse_calendar_intent("Find a free slot from 10 AM to 4 PM today", ref_time)
    assert res is not None
    assert res.action == ActionType.FIND_FREE_TIME
    assert res.parameters["start_time"] == datetime(2026, 10, 8, 10, 0, 0, tzinfo=timezone.utc)
    assert res.parameters["end_time"] == datetime(2026, 10, 8, 16, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 6. Ambiguity, Vague, and Disambiguation Rejection (Must Return None)
# ==============================================================================

@pytest.mark.parametrize(
    "ambiguous_query",
    [
        # Vague scheduling requests
        "Can you schedule something for me?",
        "Find some time for me",
        "When should I meet John?",
        "What's a good time tomorrow?",
        "Find time for studying",
        "Make room for my assignment",
        "Can I meet someone tomorrow?",
        "Do I have time later?",
        "Am I free after class?",
        "Am I free tomorrow evening?",
        # Bare hours without AM/PM
        "Am I free between 2 and 4?",
        "Do I have anything at 5?",
        "What's happening at 3?",
        # Reminder commands (must be rejected by calendar parser)
        "Remind me about my meeting tomorrow",
        "Remind me to schedule a meeting",
        # Task commands (must be rejected by calendar parser)
        "Add a task for tomorrow",
        "Create a task at 5 PM",
        # Incomplete commands
        "Show",
        "Am I free",
        "Do I have anything",
        # Conversational
        "Hello",
        "What is quantum computing?",
        "",
        "   ",
    ],
)
def test_ambiguous_and_disallowed_queries_return_none(
    ambiguous_query: str, ref_time: datetime
):
    """Ambiguous queries, bare hours, and non-calendar commands must return None."""
    assert parse_calendar_intent(ambiguous_query, ref_time) is None
