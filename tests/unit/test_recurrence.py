"""Unit tests for the deterministic recurrence engine."""

from datetime import datetime, time, timezone
from zoneinfo import ZoneInfo
import pytest
from pydantic import ValidationError

from local.math.recurrence import (
    RecurrenceFreq,
    RecurrenceRule,
    get_next_occurrence,
    get_next_occurrences,
)


@pytest.fixture
def ref_thursday() -> datetime:
    """Fixed reference: Thursday, Oct 8, 2026 at 14:00:00 UTC."""
    return datetime(2026, 10, 8, 14, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 1. Daily Recurrence Tests
# ==============================================================================

def test_daily_next_occurrence_same_day(ref_thursday: datetime):
    """If rule time is later today, return today at that time."""
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.DAILY,
        time_of_day=time(19, 0),
    )
    result = get_next_occurrence(rule, ref_thursday)
    assert result == datetime(2026, 10, 8, 19, 0, 0, tzinfo=timezone.utc)


def test_daily_next_occurrence_rolls_to_tomorrow(ref_thursday: datetime):
    """If rule time already passed today, return tomorrow at that time."""
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.DAILY,
        time_of_day=time(10, 0),
    )
    result = get_next_occurrence(rule, ref_thursday)
    assert result == datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)


def test_daily_exact_boundary_rolls_to_next_day():
    """'after' exactly equal to occurrence time must return the next occurrence strictly after."""
    exact_time = datetime(2026, 10, 8, 19, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.DAILY,
        time_of_day=time(19, 0),
    )
    result = get_next_occurrence(rule, exact_time)
    assert result == datetime(2026, 10, 9, 19, 0, 0, tzinfo=timezone.utc)


def test_daily_multiple_occurrences(ref_thursday: datetime):
    """get_next_occurrences generates chronological daily occurrences without duplicates."""
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.DAILY,
        time_of_day=time(19, 0),
    )
    results = get_next_occurrences(rule, ref_thursday, count=3)
    assert len(results) == 3
    assert results == [
        datetime(2026, 10, 8, 19, 0, 0, tzinfo=timezone.utc),
        datetime(2026, 10, 9, 19, 0, 0, tzinfo=timezone.utc),
        datetime(2026, 10, 10, 19, 0, 0, tzinfo=timezone.utc),
    ]


# ==============================================================================
# 2. Weekly Recurrence Tests
# ==============================================================================

def test_weekly_next_occurrence(ref_thursday: datetime):
    """From Thursday Oct 8, weekly recurrence on Monday (0) returns Oct 12."""
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.WEEKLY,
        days_of_week=[0],  # Monday
        time_of_day=time(19, 0),
    )
    result = get_next_occurrence(rule, ref_thursday)
    assert result == datetime(2026, 10, 12, 19, 0, 0, tzinfo=timezone.utc)
    assert result.weekday() == 0


def test_weekly_same_day_rolls_forward_week():
    """If today is Monday 19:30, weekly Monday 19:00 returns next Monday (+7 days)."""
    monday_evening = datetime(2026, 10, 12, 19, 30, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.WEEKLY,
        days_of_week=[0],  # Monday
        time_of_day=time(19, 0),
    )
    result = get_next_occurrence(rule, monday_evening)
    assert result == datetime(2026, 10, 19, 19, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 3. Weekdays Recurrence Tests
# ==============================================================================

def test_weekdays_monday_to_tuesday():
    """Monday 14:00 with 19:00 rule returns Monday 19:00; after 19:00 returns Tuesday 19:00."""
    mon_afternoon = datetime(2026, 10, 12, 14, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.WEEKDAYS,
        time_of_day=time(19, 0),
    )
    res1 = get_next_occurrence(rule, mon_afternoon)
    assert res1 == datetime(2026, 10, 12, 19, 0, 0, tzinfo=timezone.utc)

    mon_night = datetime(2026, 10, 12, 19, 30, 0, tzinfo=timezone.utc)
    res2 = get_next_occurrence(rule, mon_night)
    assert res2 == datetime(2026, 10, 13, 19, 0, 0, tzinfo=timezone.utc)


def test_weekdays_friday_to_monday():
    """Friday night rolls over the weekend directly to Monday."""
    fri_night = datetime(2026, 10, 9, 20, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.WEEKDAYS,
        time_of_day=time(19, 0),
    )
    result = get_next_occurrence(rule, fri_night)
    assert result == datetime(2026, 10, 12, 19, 0, 0, tzinfo=timezone.utc)
    assert result.weekday() == 0  # Monday


def test_weekdays_weekend_exclusion():
    """Starting on Saturday or Sunday correctly advances to Monday."""
    saturday_noon = datetime(2026, 10, 10, 12, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.WEEKDAYS,
        time_of_day=time(9, 0),
    )
    res_sat = get_next_occurrence(rule, saturday_noon)
    assert res_sat == datetime(2026, 10, 12, 9, 0, 0, tzinfo=timezone.utc)

    sunday_noon = datetime(2026, 10, 11, 12, 0, 0, tzinfo=timezone.utc)
    res_sun = get_next_occurrence(rule, sunday_noon)
    assert res_sun == datetime(2026, 10, 12, 9, 0, 0, tzinfo=timezone.utc)


def test_weekdays_multiple_skips_weekends():
    """A series of 5 occurrences across a weekend skips Saturday and Sunday."""
    thurs_morning = datetime(2026, 10, 8, 8, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.WEEKDAYS,
        time_of_day=time(10, 0),
    )
    occurrences = get_next_occurrences(rule, thurs_morning, count=4)
    # Thursday, Friday, Monday, Tuesday
    assert len(occurrences) == 4
    weekdays = [dt.weekday() for dt in occurrences]
    assert weekdays == [3, 4, 0, 1]
    assert 5 not in weekdays and 6 not in weekdays


# ==============================================================================
# 4. Specific Days Recurrence Tests
# ==============================================================================

def test_specific_days_mon_wed_fri():
    """Rule for Monday, Wednesday, Friday at 19:00 starting Sunday 12:00."""
    sunday_noon = datetime(2026, 10, 11, 12, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.SPECIFIC_DAYS,
        days_of_week=[0, 2, 4],  # Mon, Wed, Fri
        time_of_day=time(19, 0),
    )
    results = get_next_occurrences(rule, sunday_noon, count=4)
    assert results == [
        datetime(2026, 10, 12, 19, 0, 0, tzinfo=timezone.utc),  # Mon
        datetime(2026, 10, 14, 19, 0, 0, tzinfo=timezone.utc),  # Wed
        datetime(2026, 10, 16, 19, 0, 0, tzinfo=timezone.utc),  # Fri
        datetime(2026, 10, 19, 19, 0, 0, tzinfo=timezone.utc),  # Next Mon
    ]


def test_specific_days_crossing_week_boundary():
    """Friday night rolls over to next week's Monday."""
    fri_night = datetime(2026, 10, 16, 20, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.SPECIFIC_DAYS,
        days_of_week=[0, 2, 4],
        time_of_day=time(19, 0),
    )
    result = get_next_occurrence(rule, fri_night)
    assert result == datetime(2026, 10, 19, 19, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 5. Monthly Recurrence Tests
# ==============================================================================

def test_monthly_normal_month():
    """Monthly on the 15th at 19:00 advances from month to month."""
    after = datetime(2026, 1, 10, 10, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.MONTHLY,
        day_of_month=15,
        time_of_day=time(19, 0),
    )
    results = get_next_occurrences(rule, after, count=3)
    assert results == [
        datetime(2026, 1, 15, 19, 0, 0, tzinfo=timezone.utc),
        datetime(2026, 2, 15, 19, 0, 0, tzinfo=timezone.utc),
        datetime(2026, 3, 15, 19, 0, 0, tzinfo=timezone.utc),
    ]


def test_monthly_skips_months_without_requested_day():
    """Monthly on the 31st skips February and April (months with < 31 days)."""
    after = datetime(2026, 1, 31, 20, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.MONTHLY,
        day_of_month=31,
        time_of_day=time(19, 0),
    )
    # Feb (28 days) skipped -> March 31.
    # April (30 days) skipped -> May 31.
    results = get_next_occurrences(rule, after, count=2)
    assert results == [
        datetime(2026, 3, 31, 19, 0, 0, tzinfo=timezone.utc),
        datetime(2026, 5, 31, 19, 0, 0, tzinfo=timezone.utc),
    ]


def test_monthly_leap_year_february_29():
    """Monthly on the 29th includes February in leap year 2028, skips Feb in 2027."""
    # 2028 is a leap year (Feb 29 exists)
    after_2028 = datetime(2028, 1, 30, 0, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.MONTHLY,
        day_of_month=29,
        time_of_day=time(12, 0),
    )
    res_2028 = get_next_occurrence(rule, after_2028)
    assert res_2028 == datetime(2028, 2, 29, 12, 0, 0, tzinfo=timezone.utc)

    # 2027 is not a leap year (Feb 29 does not exist, so Feb is skipped -> March 29)
    after_2027 = datetime(2027, 1, 30, 0, 0, 0, tzinfo=timezone.utc)
    res_2027 = get_next_occurrence(rule, after_2027)
    assert res_2027 == datetime(2027, 3, 29, 12, 0, 0, tzinfo=timezone.utc)


def test_monthly_year_transition():
    """Monthly on the 10th transitioning from December to January."""
    after_dec = datetime(2026, 12, 10, 20, 0, 0, tzinfo=timezone.utc)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.MONTHLY,
        day_of_month=10,
        time_of_day=time(19, 0),
    )
    result = get_next_occurrence(rule, after_dec)
    assert result == datetime(2027, 1, 10, 19, 0, 0, tzinfo=timezone.utc)


# ==============================================================================
# 6. Timezone and DST Handling
# ==============================================================================

def test_timezone_preservation():
    """Preserves non-UTC timezone on recurrence outputs."""
    tz_ist = ZoneInfo("Asia/Kolkata")
    after_ist = datetime(2026, 10, 8, 14, 0, 0, tzinfo=tz_ist)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.DAILY,
        time_of_day=time(19, 0),
    )
    result = get_next_occurrence(rule, after_ist)
    assert result.tzinfo == tz_ist
    assert result == datetime(2026, 10, 8, 19, 0, 0, tzinfo=tz_ist)


def test_dst_transition_preserves_wall_clock_time():
    """Across US daylight saving transition (Nov 1, 2026 fall-back), 08:00 local wall-clock time is kept."""
    tz_ny = ZoneInfo("America/New_York")
    # Saturday, Oct 31, 2026 at 09:00 EDT (UTC-4)
    after_ny = datetime(2026, 10, 31, 9, 0, 0, tzinfo=tz_ny)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.DAILY,
        time_of_day=time(8, 0),
    )
    # Next day: Sunday Nov 1 (DST change day) at 08:00 local time
    res1 = get_next_occurrence(rule, after_ny)
    assert res1.date().isoformat() == "2026-11-01"
    assert res1.time() == time(8, 0)
    assert res1.tzinfo == tz_ny

    # Day after: Monday Nov 2 at 08:00 EST (UTC-5)
    res2 = get_next_occurrence(rule, res1)
    assert res2.date().isoformat() == "2026-11-02"
    assert res2.time() == time(8, 0)
    assert res2.tzinfo == tz_ny


def test_naive_datetime_raises_error():
    """Passing a naive datetime raises ValueError."""
    naive_after = datetime(2026, 10, 8, 14, 0, 0)
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.DAILY,
        time_of_day=time(19, 0),
    )
    with pytest.raises(ValueError, match="timezone-aware"):
        get_next_occurrence(rule, naive_after)


# ==============================================================================
# 7. Rule Validation Tests
# ==============================================================================

def test_validation_specific_days_empty_raises():
    """SPECIFIC_DAYS with empty days_of_week raises ValidationError."""
    with pytest.raises(ValidationError):
        RecurrenceRule(
            frequency=RecurrenceFreq.SPECIFIC_DAYS,
            days_of_week=[],
            time_of_day=time(19, 0),
        )


def test_validation_specific_days_invalid_weekday_raises():
    """Weekday 7 is invalid (must be 0-6)."""
    with pytest.raises(ValidationError):
        RecurrenceRule(
            frequency=RecurrenceFreq.SPECIFIC_DAYS,
            days_of_week=[0, 7],
            time_of_day=time(19, 0),
        )


def test_validation_weekly_multiple_or_empty_days_raises():
    """WEEKLY requires exactly one day."""
    with pytest.raises(ValidationError):
        RecurrenceRule(
            frequency=RecurrenceFreq.WEEKLY,
            days_of_week=[],
            time_of_day=time(19, 0),
        )
    with pytest.raises(ValidationError):
        RecurrenceRule(
            frequency=RecurrenceFreq.WEEKLY,
            days_of_week=[0, 1],
            time_of_day=time(19, 0),
        )


def test_validation_monthly_invalid_day_of_month_raises():
    """day_of_month = 0 or 32 must raise ValidationError."""
    with pytest.raises(ValidationError):
        RecurrenceRule(
            frequency=RecurrenceFreq.MONTHLY,
            day_of_month=0,
            time_of_day=time(19, 0),
        )
    with pytest.raises(ValidationError):
        RecurrenceRule(
            frequency=RecurrenceFreq.MONTHLY,
            day_of_month=32,
            time_of_day=time(19, 0),
        )
    with pytest.raises(ValidationError):
        RecurrenceRule(
            frequency=RecurrenceFreq.MONTHLY,
            time_of_day=time(19, 0),
        )


def test_validation_daily_with_invalid_parameters_raises():
    """DAILY recurrence specifying day_of_month or days_of_week raises ValidationError."""
    with pytest.raises(ValidationError):
        RecurrenceRule(
            frequency=RecurrenceFreq.DAILY,
            days_of_week=[0],
            time_of_day=time(19, 0),
        )
    with pytest.raises(ValidationError):
        RecurrenceRule(
            frequency=RecurrenceFreq.DAILY,
            day_of_month=15,
            time_of_day=time(19, 0),
        )


def test_validation_invalid_count_raises(ref_thursday: datetime):
    """count <= 0 in get_next_occurrences raises ValueError."""
    rule = RecurrenceRule(
        frequency=RecurrenceFreq.DAILY,
        time_of_day=time(19, 0),
    )
    with pytest.raises(ValueError, match="positive integer"):
        get_next_occurrences(rule, ref_thursday, count=0)
    with pytest.raises(ValueError, match="positive integer"):
        get_next_occurrences(rule, ref_thursday, count=-5)
