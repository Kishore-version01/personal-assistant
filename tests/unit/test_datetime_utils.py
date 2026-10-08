"""Unit tests for deterministic temporal and datetime arithmetic utility module."""

from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo
import pytest

from local.math.datetime_utils import (
    get_end_of_day,
    get_end_of_month,
    get_end_of_week,
    get_end_of_year,
    get_start_of_day,
    get_start_of_month,
    get_start_of_week,
    get_start_of_year,
    parse_target_datetime,
    to_iso8601,
    to_utc,
)


@pytest.fixture
def fixed_reference() -> datetime:
    """Fixed reference: Thursday, Oct 8, 2026 at 14:30:00 UTC."""
    return datetime(2026, 10, 8, 14, 30, 0, tzinfo=timezone.utc)


# ==============================================================================
# 1. Absolute Clock Expressions
# ==============================================================================

def test_parse_12_hour_future_today(fixed_reference: datetime):
    """'7 PM' (19:00) is after reference 14:30, so it resolves to today at 19:00."""
    result = parse_target_datetime("7 PM", fixed_reference)
    assert result == datetime(2026, 10, 8, 19, 0, 0, tzinfo=timezone.utc)


def test_parse_12_hour_with_minutes(fixed_reference: datetime):
    """'7:30 PM' and '7:00 PM' parse correctly."""
    res1 = parse_target_datetime("7:30 PM", fixed_reference)
    assert res1 == datetime(2026, 10, 8, 19, 30, 0, tzinfo=timezone.utc)

    res2 = parse_target_datetime("7:00 PM", fixed_reference)
    assert res2 == datetime(2026, 10, 8, 19, 0, 0, tzinfo=timezone.utc)


def test_parse_12_hour_past_rolls_to_tomorrow(fixed_reference: datetime):
    """'8:30 AM' (08:30) is before reference 14:30, so it rolls to tomorrow."""
    result = parse_target_datetime("8:30 AM", fixed_reference)
    assert result == datetime(2026, 10, 9, 8, 30, 0, tzinfo=timezone.utc)


def test_parse_12_hour_noon_and_midnight(fixed_reference: datetime):
    """'12 PM' is 12:00 (past 14:30 -> tomorrow), '12 AM' is 00:00 (past 14:30 -> tomorrow)."""
    res_noon_12 = parse_target_datetime("12 PM", fixed_reference)
    assert res_noon_12 == datetime(2026, 10, 9, 12, 0, 0, tzinfo=timezone.utc)

    res_midnight_12 = parse_target_datetime("12 AM", fixed_reference)
    assert res_midnight_12 == datetime(2026, 10, 9, 0, 0, 0, tzinfo=timezone.utc)


def test_parse_24_hour_times(fixed_reference: datetime):
    """'19:00' (future today) and '08:30' (past -> tomorrow)."""
    res1 = parse_target_datetime("19:00", fixed_reference)
    assert res1 == datetime(2026, 10, 8, 19, 0, 0, tzinfo=timezone.utc)

    res2 = parse_target_datetime("08:30", fixed_reference)
    assert res2 == datetime(2026, 10, 9, 8, 30, 0, tzinfo=timezone.utc)


def test_parse_clock_exact_current_time(fixed_reference: datetime):
    """If target time equals reference time exactly, treat as today, not tomorrow."""
    result = parse_target_datetime("14:30", fixed_reference)
    assert result == datetime(2026, 10, 8, 14, 30, 0, tzinfo=timezone.utc)


def test_parse_noon_and_midnight_keywords():
    """'noon' (12:00) and 'midnight' (00:00) resolve deterministically."""
    # Morning reference (10:00 UTC) -> noon is today, midnight is tomorrow (00:00 has passed)
    morning_ref = datetime(2026, 10, 8, 10, 0, 0, tzinfo=timezone.utc)
    res_noon = parse_target_datetime("noon", morning_ref)
    assert res_noon == datetime(2026, 10, 8, 12, 0, 0, tzinfo=timezone.utc)

    res_midnight = parse_target_datetime("midnight", morning_ref)
    assert res_midnight == datetime(2026, 10, 9, 0, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 2. Relative Day Expressions
# ==============================================================================

def test_parse_relative_day_today(fixed_reference: datetime):
    """'today' defaults to 09:00:00 on today's date."""
    result = parse_target_datetime("today", fixed_reference)
    assert result == datetime(2026, 10, 8, 9, 0, 0, tzinfo=timezone.utc)


def test_parse_relative_day_tomorrow(fixed_reference: datetime):
    """'tomorrow' defaults to 09:00:00 on tomorrow's date."""
    result = parse_target_datetime("tomorrow", fixed_reference)
    assert result == datetime(2026, 10, 9, 9, 0, 0, tzinfo=timezone.utc)


def test_parse_relative_day_after_tomorrow(fixed_reference: datetime):
    """'day after tomorrow' defaults to 09:00:00 +2 days ahead."""
    result = parse_target_datetime("day after tomorrow", fixed_reference)
    assert result == datetime(2026, 10, 10, 9, 0, 0, tzinfo=timezone.utc)


def test_parse_next_weekday(fixed_reference: datetime):
    """Fixed reference is Thursday (2026-10-08).
    'next Friday' -> tomorrow Friday (2026-10-09) at 09:00.
    'next Monday' -> upcoming Monday (2026-10-12) at 09:00.
    """
    res_fri = parse_target_datetime("next Friday", fixed_reference)
    assert res_fri == datetime(2026, 10, 9, 9, 0, 0, tzinfo=timezone.utc)

    res_mon = parse_target_datetime("next Monday", fixed_reference)
    assert res_mon == datetime(2026, 10, 12, 9, 0, 0, tzinfo=timezone.utc)


def test_parse_next_same_weekday():
    """If today is Friday, 'next Friday' targets Friday of next week (+7 days)."""
    friday_ref = datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)
    result = parse_target_datetime("next Friday", friday_ref)
    assert result == datetime(2026, 10, 16, 9, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 3. Relative Durations
# ==============================================================================

def test_parse_duration_minutes(fixed_reference: datetime):
    """'in 15 minutes' and 'in 30 mins' add to reference time."""
    res1 = parse_target_datetime("in 15 minutes", fixed_reference)
    assert res1 == fixed_reference + timedelta(minutes=15)

    res2 = parse_target_datetime("in 30 mins", fixed_reference)
    assert res2 == fixed_reference + timedelta(minutes=30)


def test_parse_duration_hours_and_days(fixed_reference: datetime):
    """'in 2 hours' and 'in 3 days' calculate exact offsets."""
    res_h = parse_target_datetime("in 2 hours", fixed_reference)
    assert res_h == fixed_reference + timedelta(hours=2)

    res_d = parse_target_datetime("in 3 days", fixed_reference)
    assert res_d == fixed_reference + timedelta(days=3)


def test_parse_duration_combined(fixed_reference: datetime):
    """'in 1 hour and 30 minutes' and 'in 2 hrs 15 mins'."""
    res1 = parse_target_datetime("in 1 hour and 30 minutes", fixed_reference)
    assert res1 == fixed_reference + timedelta(hours=1, minutes=30)

    res2 = parse_target_datetime("in 2 hrs 15 mins", fixed_reference)
    assert res2 == fixed_reference + timedelta(hours=2, minutes=15)


def test_parse_duration_midnight_crossing():
    """'in 45 minutes' from 23:30 rolls smoothly over midnight to the next day."""
    late_ref = datetime(2026, 10, 8, 23, 30, 0, tzinfo=timezone.utc)
    result = parse_target_datetime("in 45 minutes", late_ref)
    assert result == datetime(2026, 10, 9, 0, 15, 0, tzinfo=timezone.utc)


# ==============================================================================
# 4. Combined Date & Time Expressions
# ==============================================================================

def test_parse_combined_tomorrow_at_7_pm(fixed_reference: datetime):
    """'tomorrow at 7 PM' -> Oct 9, 2026 at 19:00:00."""
    result = parse_target_datetime("tomorrow at 7 PM", fixed_reference)
    assert result == datetime(2026, 10, 9, 19, 0, 0, tzinfo=timezone.utc)


def test_parse_combined_tomorrow_at_24h(fixed_reference: datetime):
    """'tomorrow at 19:00' -> Oct 9, 2026 at 19:00:00."""
    result = parse_target_datetime("tomorrow at 19:00", fixed_reference)
    assert result == datetime(2026, 10, 9, 19, 0, 0, tzinfo=timezone.utc)


def test_parse_combined_next_weekday_at_time(fixed_reference: datetime):
    """'next Friday at 10 AM' and 'next Monday at 8:30 AM'."""
    res_fri = parse_target_datetime("next Friday at 10 AM", fixed_reference)
    assert res_fri == datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)

    res_mon = parse_target_datetime("next Monday at 8:30 AM", fixed_reference)
    assert res_mon == datetime(2026, 10, 12, 8, 30, 0, tzinfo=timezone.utc)


def test_parse_combined_noon_and_midnight(fixed_reference: datetime):
    """'tomorrow at noon' and 'tomorrow at midnight'."""
    res_noon = parse_target_datetime("tomorrow at noon", fixed_reference)
    assert res_noon == datetime(2026, 10, 9, 12, 0, 0, tzinfo=timezone.utc)

    res_midnight = parse_target_datetime("tomorrow at midnight", fixed_reference)
    assert res_midnight == datetime(2026, 10, 9, 0, 0, 0, tzinfo=timezone.utc)


def test_parse_combined_in_n_days_at_time(fixed_reference: datetime):
    """'in 3 days at 7 PM' -> reference date + 3 days at 19:00."""
    result = parse_target_datetime("in 3 days at 7 PM", fixed_reference)
    assert result == datetime(2026, 10, 11, 19, 0, 0, tzinfo=timezone.utc)


def test_parse_combined_reverse_order(fixed_reference: datetime):
    """'7 PM tomorrow' and '19:00 on tomorrow'."""
    res1 = parse_target_datetime("7 PM tomorrow", fixed_reference)
    assert res1 == datetime(2026, 10, 9, 19, 0, 0, tzinfo=timezone.utc)

    res2 = parse_target_datetime("19:00 on tomorrow", fixed_reference)
    assert res2 == datetime(2026, 10, 9, 19, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 5. Ambiguous & Invalid Expressions (Must Return None)
# ==============================================================================

@pytest.mark.parametrize(
    "ambiguous_text",
    [
        "sometime tomorrow",
        "later",
        "in the evening",
        "after lunch",
        "around 7",
        "whenever I'm free",
        "next Friday at 10",  # Bare hour without AM/PM is ambiguous
        "at 8",               # Bare hour without AM/PM is ambiguous
        "someday",
        "tomorrow morningish",
        "",
        "   ",
        "hello world",
        "buy milk",
    ],
)
def test_ambiguous_and_invalid_expressions_return_none(
    ambiguous_text: str, fixed_reference: datetime
):
    """Unsupported, ambiguous, or conversational expressions must return None."""
    assert parse_target_datetime(ambiguous_text, fixed_reference) is None


# ==============================================================================
# 6. Month & Year Boundary Transitions
# ==============================================================================

def test_month_boundary_transition():
    """Oct 31 'tomorrow at 7 PM' transitions into Nov 1."""
    oct_end = datetime(2026, 10, 31, 10, 0, 0, tzinfo=timezone.utc)
    result = parse_target_datetime("tomorrow at 7 PM", oct_end)
    assert result == datetime(2026, 11, 1, 19, 0, 0, tzinfo=timezone.utc)


def test_year_boundary_transition():
    """Dec 31 'tomorrow at 7 PM' transitions into Jan 1 of the new year."""
    dec_end = datetime(2026, 12, 31, 10, 0, 0, tzinfo=timezone.utc)
    result = parse_target_datetime("tomorrow at 7 PM", dec_end)
    assert result == datetime(2027, 1, 1, 19, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 7. Boundary Helper Functions
# ==============================================================================

def test_boundary_helpers(fixed_reference: datetime):
    """Test start/end of day, week, month, and year."""
    # Day
    assert get_start_of_day(fixed_reference) == datetime(2026, 10, 8, 0, 0, 0, 0, tzinfo=timezone.utc)
    assert get_end_of_day(fixed_reference) == datetime(2026, 10, 8, 23, 59, 59, 999999, tzinfo=timezone.utc)

    # Week (Oct 8, 2026 is Thursday -> Monday is Oct 5, Sunday is Oct 11)
    assert get_start_of_week(fixed_reference) == datetime(2026, 10, 5, 0, 0, 0, 0, tzinfo=timezone.utc)
    assert get_end_of_week(fixed_reference) == datetime(2026, 10, 11, 23, 59, 59, 999999, tzinfo=timezone.utc)

    # Month (October has 31 days)
    assert get_start_of_month(fixed_reference) == datetime(2026, 10, 1, 0, 0, 0, 0, tzinfo=timezone.utc)
    assert get_end_of_month(fixed_reference) == datetime(2026, 10, 31, 23, 59, 59, 999999, tzinfo=timezone.utc)

    # Year
    assert get_start_of_year(fixed_reference) == datetime(2026, 1, 1, 0, 0, 0, 0, tzinfo=timezone.utc)
    assert get_end_of_year(fixed_reference) == datetime(2026, 12, 31, 23, 59, 59, 999999, tzinfo=timezone.utc)


def test_leap_year_month_boundary():
    """February in leap year (2028) ends on the 29th."""
    leap_feb = datetime(2028, 2, 10, 12, 0, 0, tzinfo=timezone.utc)
    end_feb_leap = get_end_of_month(leap_feb)
    assert end_feb_leap == datetime(2028, 2, 29, 23, 59, 59, 999999, tzinfo=timezone.utc)

    non_leap_feb = datetime(2026, 2, 10, 12, 0, 0, tzinfo=timezone.utc)
    end_feb_non_leap = get_end_of_month(non_leap_feb)
    assert end_feb_non_leap == datetime(2026, 2, 28, 23, 59, 59, 999999, tzinfo=timezone.utc)


# ==============================================================================
# 8. Timezone Awareness and Conversions
# ==============================================================================

def test_timezone_preservation_and_conversion():
    """Preserves non-UTC timezone and cleanly converts to UTC and ISO-8601."""
    tz_ist = ZoneInfo("Asia/Kolkata")  # UTC+05:30
    ist_ref = datetime(2026, 10, 8, 14, 0, 0, tzinfo=tz_ist)

    # Parse returns target in same timezone as reference
    result = parse_target_datetime("7 PM", ist_ref)
    assert result is not None
    assert result.tzinfo == tz_ist
    assert result == datetime(2026, 10, 8, 19, 0, 0, tzinfo=tz_ist)

    # to_utc converts accurately: 19:00 IST is 13:30 UTC
    utc_dt = to_utc(result)
    assert utc_dt == datetime(2026, 10, 8, 13, 30, 0, tzinfo=timezone.utc)

    # to_iso8601 returns standard ISO format with Z
    iso_str = to_iso8601(result)
    assert iso_str == "2026-10-08T13:30:00Z"


def test_naive_datetime_raises_value_error():
    """Ensures naive datetime is rejected and not silently mixed."""
    naive_dt = datetime(2026, 10, 8, 14, 0, 0)

    with pytest.raises(ValueError, match="timezone-aware"):
        get_start_of_day(naive_dt)

    with pytest.raises(ValueError, match="timezone-aware"):
        to_utc(naive_dt)

    with pytest.raises(ValueError, match="timezone-aware"):
        parse_target_datetime("7 PM", naive_dt)
