"""Deterministic temporal and datetime arithmetic utility module.

Parses unambiguous relative and absolute datetime expressions with sub-millisecond
latency and zero AI model consumption. All operations are strictly timezone-aware.
"""

from __future__ import annotations

import calendar
from datetime import date, datetime, time, timedelta, timezone, tzinfo
import re

WEEKDAYS: dict[str, int] = {
    "monday": 0,
    "mon": 0,
    "tuesday": 1,
    "tue": 1,
    "tues": 1,
    "wednesday": 2,
    "wed": 2,
    "thursday": 3,
    "thu": 3,
    "thur": 3,
    "thurs": 3,
    "friday": 4,
    "fri": 4,
    "saturday": 5,
    "sat": 5,
    "sunday": 6,
    "sun": 6,
}

_DURATION_RE = re.compile(
    r"^in\s+"
    r"(?:(?P<days>\d+)\s*(?:days?|d)\b)?\s*(?:and\s*)?"
    r"(?:(?P<hours>\d+)\s*(?:hours?|hrs?|hr|h)\b)?\s*(?:and\s*)?"
    r"(?:(?P<minutes>\d+)\s*(?:minutes?|mins?|min|m)\b)?\s*(?:and\s*)?"
    r"(?:(?P<seconds>\d+)\s*(?:seconds?|secs?|sec|s)\b)?$",
    re.IGNORECASE,
)

_12H_TIME_RE = re.compile(
    r"^(0?[1-9]|1[0-2])(?::([0-5]\d))?(?::([0-5]\d))?\s*([ap]m)$",
    re.IGNORECASE,
)

_24H_TIME_RE = re.compile(
    r"^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$",
    re.IGNORECASE,
)

_WEEKDAY_NAMES_PATTERN = "|".join(WEEKDAYS.keys())

_NEXT_WEEKDAY_RE = re.compile(
    rf"^next\s+({_WEEKDAY_NAMES_PATTERN})$",
    re.IGNORECASE,
)

_THIS_OR_BARE_WEEKDAY_RE = re.compile(
    rf"^(?:this\s+)?({_WEEKDAY_NAMES_PATTERN})$",
    re.IGNORECASE,
)

_IN_N_DAYS_RE = re.compile(
    r"^in\s+(\d+)\s*days?$",
    re.IGNORECASE,
)


def _validate_tz(dt: datetime) -> None:
    if dt.tzinfo is None:
        raise ValueError("Datetime object must be timezone-aware (tzinfo cannot be None).")


def _parse_12h_time(hour_str: str, min_str: str | None, sec_str: str | None, meridiem: str) -> time:
    hour = int(hour_str)
    minute = int(min_str) if min_str is not None else 0
    second = int(sec_str) if sec_str is not None else 0
    meridiem = meridiem.lower()

    if meridiem == "am":
        if hour == 12:
            hour = 0
    elif meridiem == "pm":
        if hour != 12:
            hour += 12
    return time(hour, minute, second)


def _parse_24h_time(hour_str: str, min_str: str, sec_str: str | None) -> time:
    hour = int(hour_str)
    minute = int(min_str)
    second = int(sec_str) if sec_str is not None else 0
    return time(hour, minute, second)


def _parse_clock_expression(text: str) -> time | None:
    text = text.strip()
    lower = text.lower()

    if lower == "noon":
        return time(12, 0, 0)
    if lower == "midnight":
        return time(0, 0, 0)

    m12 = _12H_TIME_RE.match(text)
    if m12:
        return _parse_12h_time(m12.group(1), m12.group(2), m12.group(3), m12.group(4))

    m24 = _24H_TIME_RE.match(text)
    if m24:
        return _parse_24h_time(m24.group(1), m24.group(2), m24.group(3))

    return None


def _parse_date_expression(text: str, reference_time: datetime) -> date | None:
    text = text.strip()
    lower = text.lower()

    if lower == "today":
        return reference_time.date()
    if lower == "tomorrow":
        return reference_time.date() + timedelta(days=1)
    if lower in ("day after tomorrow", "the day after tomorrow"):
        return reference_time.date() + timedelta(days=2)

    m_in_days = _IN_N_DAYS_RE.match(text)
    if m_in_days:
        return reference_time.date() + timedelta(days=int(m_in_days.group(1)))

    m_next = _NEXT_WEEKDAY_RE.match(text)
    if m_next:
        target_wd = WEEKDAYS[m_next.group(1).lower()]
        current_wd = reference_time.weekday()
        days_ahead = (target_wd - current_wd) % 7
        if days_ahead == 0:
            days_ahead = 7
        return reference_time.date() + timedelta(days=days_ahead)

    m_bare = _THIS_OR_BARE_WEEKDAY_RE.match(text)
    if m_bare:
        target_wd = WEEKDAYS[m_bare.group(1).lower()]
        current_wd = reference_time.weekday()
        days_ahead = (target_wd - current_wd) % 7
        if days_ahead == 0:
            days_ahead = 7
        return reference_time.date() + timedelta(days=days_ahead)

    return None


def parse_target_datetime(
    text: str,
    reference_time: datetime | None = None,
) -> datetime | None:
    """Parse an unambiguous datetime expression deterministically.

    Args:
        text: Natural language time or date expression.
        reference_time: Anchor datetime for relative offsets. Must be timezone-aware.
            Defaults to current local timezone-aware time if None.

    Returns:
        Timezone-aware datetime when successfully parsed.
        None when the expression is unsupported or ambiguous.
    """
    if not text or not isinstance(text, str):
        return None

    cleaned = text.strip()
    cleaned = re.sub(r"[.?!]+$", "", cleaned).strip()
    if not cleaned:
        return None

    if reference_time is None:
        reference_time = datetime.now().astimezone()
    else:
        _validate_tz(reference_time)

    # 1. Relative durations ("in 15 minutes", "in 2 hours", "in 3 days")
    m_dur = _DURATION_RE.match(cleaned)
    if m_dur:
        days = int(m_dur.group("days")) if m_dur.group("days") else 0
        hours = int(m_dur.group("hours")) if m_dur.group("hours") else 0
        minutes = int(m_dur.group("minutes")) if m_dur.group("minutes") else 0
        seconds = int(m_dur.group("seconds")) if m_dur.group("seconds") else 0

        if days == 0 and hours == 0 and minutes == 0 and seconds == 0:
            return None

        return reference_time + timedelta(
            days=days,
            hours=hours,
            minutes=minutes,
            seconds=seconds,
        )

    # 2. Standalone clock expression ("7 PM", "19:00", "noon", "midnight")
    clock_only = _parse_clock_expression(cleaned)
    if clock_only is not None:
        ref_time = reference_time.time()
        # If the target clock time is strictly before the reference time,
        # roll over to the next day; if equal or later, target is today.
        if clock_only < ref_time:
            target_date = reference_time.date() + timedelta(days=1)
        else:
            target_date = reference_time.date()
        return datetime.combine(target_date, clock_only, tzinfo=reference_time.tzinfo)

    # 3. Standalone relative day expression ("today", "tomorrow", "next Monday")
    # Defaults to 09:00:00 (standard morning start) on the target date.
    date_only = _parse_date_expression(cleaned, reference_time)
    if date_only is not None:
        return datetime.combine(date_only, time(9, 0, 0), tzinfo=reference_time.tzinfo)

    # 4. Combined expressions ("tomorrow at 7 PM", "next Friday at 10 AM", "7 PM tomorrow")
    # 4a. Split by explicit connector "at" or "on"
    split_connector = re.split(r"\s+(?:at|on)\s+", cleaned, maxsplit=1, flags=re.IGNORECASE)
    if len(split_connector) == 2:
        part_a, part_b = split_connector[0].strip(), split_connector[1].strip()
        # Try date at time
        d_a = _parse_date_expression(part_a, reference_time)
        t_b = _parse_clock_expression(part_b)
        if d_a is not None and t_b is not None:
            return datetime.combine(d_a, t_b, tzinfo=reference_time.tzinfo)

        # Try time on date
        t_a = _parse_clock_expression(part_a)
        d_b = _parse_date_expression(part_b, reference_time)
        if t_a is not None and d_b is not None:
            return datetime.combine(d_b, t_a, tzinfo=reference_time.tzinfo)

    # 4b. Combined expressions without "at" / "on" (e.g. "tomorrow 7 PM", "next Monday 19:00")
    # Suffix clock match
    suffix_clock = re.search(
        r"\s+((?:noon|midnight|(?:0?[1-9]|1[0-2])(?::[0-5]\d)?(?::[0-5]\d)?\s*[ap]m|(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?))$",
        cleaned,
        re.IGNORECASE,
    )
    if suffix_clock:
        date_str = cleaned[: suffix_clock.start()].strip()
        time_str = suffix_clock.group(1).strip()
        d = _parse_date_expression(date_str, reference_time)
        t = _parse_clock_expression(time_str)
        if d is not None and t is not None:
            return datetime.combine(d, t, tzinfo=reference_time.tzinfo)

    # Prefix clock match (e.g. "7 PM tomorrow")
    prefix_clock = re.match(
        r"^((?:noon|midnight|(?:0?[1-9]|1[0-2])(?::[0-5]\d)?(?::[0-5]\d)?\s*[ap]m|(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?))\s+(.+)$",
        cleaned,
        re.IGNORECASE,
    )
    if prefix_clock:
        time_str = prefix_clock.group(1).strip()
        date_str = prefix_clock.group(2).strip()
        d = _parse_date_expression(date_str, reference_time)
        t = _parse_clock_expression(time_str)
        if d is not None and t is not None:
            return datetime.combine(d, t, tzinfo=reference_time.tzinfo)

    return None


# ==============================================================================
# Boundary Calculations
# ==============================================================================

def get_start_of_day(dt: datetime) -> datetime:
    """Returns the start of the day (00:00:00.000000) preserving timezone."""
    _validate_tz(dt)
    return dt.replace(hour=0, minute=0, second=0, microsecond=0)


def get_end_of_day(dt: datetime) -> datetime:
    """Returns the end of the day (23:59:59.999999) preserving timezone."""
    _validate_tz(dt)
    return dt.replace(hour=23, minute=59, second=59, microsecond=999999)


def get_start_of_week(dt: datetime) -> datetime:
    """Returns the start of the week (Monday 00:00:00.000000) preserving timezone."""
    _validate_tz(dt)
    start_date = dt - timedelta(days=dt.weekday())
    return start_date.replace(hour=0, minute=0, second=0, microsecond=0)


def get_end_of_week(dt: datetime) -> datetime:
    """Returns the end of the week (Sunday 23:59:59.999999) preserving timezone."""
    _validate_tz(dt)
    start_week = get_start_of_week(dt)
    end_date = start_week + timedelta(days=6)
    return end_date.replace(hour=23, minute=59, second=59, microsecond=999999)


def get_start_of_month(dt: datetime) -> datetime:
    """Returns the start of the month (1st day 00:00:00.000000) preserving timezone."""
    _validate_tz(dt)
    return dt.replace(day=1, hour=0, minute=0, second=0, microsecond=0)


def get_end_of_month(dt: datetime) -> datetime:
    """Returns the end of the month (last day 23:59:59.999999) preserving timezone."""
    _validate_tz(dt)
    last_day = calendar.monthrange(dt.year, dt.month)[1]
    return dt.replace(day=last_day, hour=23, minute=59, second=59, microsecond=999999)


def get_start_of_year(dt: datetime) -> datetime:
    """Returns the start of the year (Jan 1 00:00:00.000000) preserving timezone."""
    _validate_tz(dt)
    return dt.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0)


def get_end_of_year(dt: datetime) -> datetime:
    """Returns the end of the year (Dec 31 23:59:59.999999) preserving timezone."""
    _validate_tz(dt)
    return dt.replace(month=12, day=31, hour=23, minute=59, second=59, microsecond=999999)


# ==============================================================================
# Timezone Conversion Helpers
# ==============================================================================

def to_utc(dt: datetime) -> datetime:
    """Converts a timezone-aware datetime to UTC.

    Raises:
        ValueError: If dt is timezone-naive.
    """
    _validate_tz(dt)
    return dt.astimezone(timezone.utc)


def to_iso8601(dt: datetime) -> str:
    """Converts a timezone-aware datetime to an ISO-8601 string in UTC.

    Raises:
        ValueError: If dt is timezone-naive.
    """
    utc_dt = to_utc(dt)
    return utc_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
