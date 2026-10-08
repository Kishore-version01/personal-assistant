"""Deterministic recurrence engine for recurring schedule calculations.

Calculates future occurrences from structured recurrence rules using calendar-aware
datetime mathematics. Pure Python, strictly timezone-aware, with zero LLM/API calls.
"""

from __future__ import annotations

import calendar
from datetime import date, datetime, time, timedelta
from enum import Enum
from pydantic import BaseModel, Field, model_validator


class RecurrenceFreq(str, Enum):
    DAILY = "daily"
    WEEKLY = "weekly"
    WEEKDAYS = "weekdays"
    SPECIFIC_DAYS = "specific_days"
    MONTHLY = "monthly"


class RecurrenceRule(BaseModel):
    """Structured representation of a recurrence pattern.

    Days of week use Python's standard Monday=0 ... Sunday=6 mapping.
    """

    frequency: RecurrenceFreq
    days_of_week: list[int] = Field(default_factory=list)
    time_of_day: time
    day_of_month: int | None = None

    @model_validator(mode="after")
    def validate_rule(self) -> RecurrenceRule:
        freq = self.frequency

        if freq == RecurrenceFreq.DAILY:
            if self.day_of_month is not None:
                raise ValueError("DAILY recurrence must not specify day_of_month.")
            if self.days_of_week:
                raise ValueError("DAILY recurrence must not specify days_of_week.")

        elif freq == RecurrenceFreq.WEEKDAYS:
            if self.day_of_month is not None:
                raise ValueError("WEEKDAYS recurrence must not specify day_of_month.")
            if self.days_of_week:
                for d in self.days_of_week:
                    if d not in (0, 1, 2, 3, 4):
                        raise ValueError(
                            f"WEEKDAYS recurrence only supports Monday-Friday (0-4), got weekday {d}."
                        )

        elif freq == RecurrenceFreq.WEEKLY:
            if self.day_of_month is not None:
                raise ValueError("WEEKLY recurrence must not specify day_of_month.")
            if not self.days_of_week:
                raise ValueError("WEEKLY recurrence requires exactly one weekday in days_of_week.")
            if len(self.days_of_week) != 1:
                raise ValueError(
                    "WEEKLY recurrence requires exactly one weekday. Use SPECIFIC_DAYS for multiple weekdays."
                )
            d = self.days_of_week[0]
            if d not in range(7):
                raise ValueError(f"Invalid weekday: {d}. Must be between 0 (Monday) and 6 (Sunday).")

        elif freq == RecurrenceFreq.SPECIFIC_DAYS:
            if self.day_of_month is not None:
                raise ValueError("SPECIFIC_DAYS recurrence must not specify day_of_month.")
            if not self.days_of_week:
                raise ValueError("SPECIFIC_DAYS recurrence requires a non-empty days_of_week list.")
            for d in self.days_of_week:
                if d not in range(7):
                    raise ValueError(f"Invalid weekday: {d}. Must be between 0 (Monday) and 6 (Sunday).")

        elif freq == RecurrenceFreq.MONTHLY:
            if self.days_of_week:
                raise ValueError("MONTHLY recurrence must not specify days_of_week.")
            if self.day_of_month is None:
                raise ValueError("MONTHLY recurrence requires day_of_month to be specified.")
            if not (1 <= self.day_of_month <= 31):
                raise ValueError(
                    f"Invalid day_of_month: {self.day_of_month}. Must be between 1 and 31."
                )

        return self


def _validate_tz(dt: datetime) -> None:
    if dt.tzinfo is None:
        raise ValueError("Datetime object must be timezone-aware (tzinfo cannot be None).")


def get_next_occurrence(rule: RecurrenceRule, after: datetime) -> datetime:
    """Return the first recurrence strictly after `after`.

    Calculations are calendar-aware and preserve the timezone of `after`.
    For DST transitions, local wall-clock time is maintained.

    Args:
        rule: Validated RecurrenceRule instance.
        after: Timezone-aware anchor datetime.

    Returns:
        Timezone-aware datetime representing the next occurrence strictly after `after`.
    """
    _validate_tz(after)

    freq = rule.frequency
    ref_date = after.date()
    target_time = rule.time_of_day
    tz = after.tzinfo

    # 1. DAILY
    if freq == RecurrenceFreq.DAILY:
        candidate_today = datetime.combine(ref_date, target_time, tzinfo=tz)
        if candidate_today > after:
            return candidate_today
        next_date = ref_date + timedelta(days=1)
        return datetime.combine(next_date, target_time, tzinfo=tz)

    # 2. WEEKDAYS (Monday=0 ... Friday=4)
    if freq == RecurrenceFreq.WEEKDAYS:
        if ref_date.weekday() in (0, 1, 2, 3, 4):
            candidate_today = datetime.combine(ref_date, target_time, tzinfo=tz)
            if candidate_today > after:
                return candidate_today

        curr = ref_date + timedelta(days=1)
        while curr.weekday() not in (0, 1, 2, 3, 4):
            curr += timedelta(days=1)
        return datetime.combine(curr, target_time, tzinfo=tz)

    # 3. WEEKLY (single weekday)
    if freq == RecurrenceFreq.WEEKLY:
        target_wd = rule.days_of_week[0]
        if ref_date.weekday() == target_wd:
            candidate_today = datetime.combine(ref_date, target_time, tzinfo=tz)
            if candidate_today > after:
                return candidate_today

        days_ahead = (target_wd - ref_date.weekday()) % 7
        if days_ahead == 0:
            days_ahead = 7
        next_date = ref_date + timedelta(days=days_ahead)
        return datetime.combine(next_date, target_time, tzinfo=tz)

    # 4. SPECIFIC_DAYS (list of weekdays)
    if freq == RecurrenceFreq.SPECIFIC_DAYS:
        allowed_weekdays = set(rule.days_of_week)
        if ref_date.weekday() in allowed_weekdays:
            candidate_today = datetime.combine(ref_date, target_time, tzinfo=tz)
            if candidate_today > after:
                return candidate_today

        curr = ref_date + timedelta(days=1)
        while curr.weekday() not in allowed_weekdays:
            curr += timedelta(days=1)
        return datetime.combine(curr, target_time, tzinfo=tz)

    # 5. MONTHLY (specific day of month)
    if freq == RecurrenceFreq.MONTHLY:
        target_day = rule.day_of_month
        assert target_day is not None  # Guaranteed by model validation

        year = ref_date.year
        month = ref_date.month

        # Check current month first
        max_days = calendar.monthrange(year, month)[1]
        if target_day <= max_days:
            candidate_dt = datetime.combine(date(year, month, target_day), target_time, tzinfo=tz)
            if candidate_dt > after:
                return candidate_dt

        # Search upcoming months skipping those where target_day does not exist
        # (e.g. day 31 in April, or day 29 in Feb in non-leap years)
        while True:
            month += 1
            if month > 12:
                month = 1
                year += 1
            max_days = calendar.monthrange(year, month)[1]
            if target_day <= max_days:
                next_date = date(year, month, target_day)
                return datetime.combine(next_date, target_time, tzinfo=tz)

    raise ValueError(f"Unsupported recurrence frequency: {freq}")


def get_next_occurrences(
    rule: RecurrenceRule,
    after: datetime,
    count: int,
) -> list[datetime]:
    """Return the next `count` recurrence timestamps strictly after `after`.

    Args:
        rule: Validated RecurrenceRule instance.
        after: Timezone-aware anchor datetime.
        count: Positive integer representing how many occurrences to generate.

    Returns:
        List of timezone-aware datetimes in chronological order with no duplicates.

    Raises:
        ValueError: If count <= 0 or after is not timezone-aware.
    """
    if count <= 0:
        raise ValueError(f"count must be a positive integer, got {count}.")

    _validate_tz(after)

    occurrences: list[datetime] = []
    current_after = after

    for _ in range(count):
        next_dt = get_next_occurrence(rule, current_after)
        occurrences.append(next_dt)
        current_after = next_dt

    return occurrences
