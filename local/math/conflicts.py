"""Deterministic time interval, overlap, conflict detection, and free-slot discovery.

Pure Python, timezone-aware, with O(n log n) conflict detection and half-open
interval [start, end) semantics. Zero AI or external network calls.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from pydantic import BaseModel, Field, model_validator


class TimeInterval(BaseModel):
    """Timezone-aware half-open time interval [start, end)."""

    start: datetime
    end: datetime
    label: str = Field(default="")

    @model_validator(mode="after")
    def validate_interval(self) -> TimeInterval:
        if self.start.tzinfo is None:
            raise ValueError("TimeInterval start must be timezone-aware.")
        if self.end.tzinfo is None:
            raise ValueError("TimeInterval end must be timezone-aware.")
        if self.end <= self.start:
            raise ValueError(
                f"TimeInterval end ({self.end}) must be strictly after start ({self.start})."
            )
        return self

    @property
    def duration(self) -> timedelta:
        """Returns the duration of the interval."""
        return self.end - self.start


def _validate_tz(dt: datetime, name: str = "datetime") -> None:
    if dt.tzinfo is None:
        raise ValueError(f"{name} must be timezone-aware.")


def interval_duration(interval: TimeInterval) -> timedelta:
    """Return the duration of a single interval."""
    return interval.end - interval.start


def intervals_overlap(a: TimeInterval, b: TimeInterval) -> bool:
    """Return True if intervals a and b overlap using half-open [start, end) semantics.

    Condition: max(start_A, start_B) < min(end_A, end_B)
    Adjacent intervals [09:00, 10:00) and [10:00, 11:00) do NOT overlap.
    """
    return max(a.start, b.start) < min(a.end, b.end)


def merge_intervals(intervals: list[TimeInterval]) -> list[TimeInterval]:
    """Merge overlapping and adjacent intervals into continuous non-overlapping blocks.

    Adjacent intervals [09:00, 10:00) and [10:00, 11:00) are merged into [09:00, 11:00).
    """
    if not intervals:
        return []

    # Sort intervals chronologically by start, then end
    sorted_intervals = sorted(intervals, key=lambda iv: (iv.start, iv.end))

    merged: list[TimeInterval] = []
    curr_start = sorted_intervals[0].start
    curr_end = sorted_intervals[0].end
    curr_labels = [sorted_intervals[0].label] if sorted_intervals[0].label else []

    for iv in sorted_intervals[1:]:
        if iv.start <= curr_end:
            # Overlapping or adjacent
            if iv.end > curr_end:
                curr_end = iv.end
            if iv.label:
                curr_labels.append(iv.label)
        else:
            # Disjoint gap
            merged.append(
                TimeInterval(
                    start=curr_start,
                    end=curr_end,
                    label=", ".join(curr_labels),
                )
            )
            curr_start = iv.start
            curr_end = iv.end
            curr_labels = [iv.label] if iv.label else []

    merged.append(
        TimeInterval(
            start=curr_start,
            end=curr_end,
            label=", ".join(curr_labels),
        )
    )

    return merged


def total_duration(intervals: list[TimeInterval]) -> timedelta:
    """Return total occupied duration of intervals without double-counting overlaps."""
    if not intervals:
        return timedelta(0)
    merged = merge_intervals(intervals)
    return sum((iv.duration for iv in merged), timedelta(0))


def find_conflicts(
    intervals: list[TimeInterval],
) -> list[tuple[TimeInterval, TimeInterval]]:
    """Detect all overlapping pairs of intervals in O(n log n) expected time.

    Requirements:
    - Return every conflicting pair (A, B) exactly once without duplicates.
    - Adjacent intervals do NOT conflict.
    - Deterministic output order.
    """
    if len(intervals) < 2:
        return []

    sorted_intervals = sorted(intervals, key=lambda iv: (iv.start, iv.end))
    conflicts: list[tuple[TimeInterval, TimeInterval]] = []
    n = len(sorted_intervals)

    for i in range(n):
        iv_a = sorted_intervals[i]
        for j in range(i + 1, n):
            iv_b = sorted_intervals[j]
            # Since sorted by start time, once iv_b.start >= iv_a.end,
            # no subsequent interval can overlap with iv_a.
            if iv_b.start >= iv_a.end:
                break
            if intervals_overlap(iv_a, iv_b):
                conflicts.append((iv_a, iv_b))

    return conflicts


def find_available_slots(
    occupied: list[TimeInterval],
    day_start: datetime,
    day_end: datetime,
    min_duration_mins: int = 30,
) -> list[TimeInterval]:
    """Compute all continuous free time windows within [day_start, day_end).

    Clips events extending outside the window, merges overlapping/adjacent blocks,
    and discards free slots shorter than `min_duration_mins`.
    """
    _validate_tz(day_start, "day_start")
    _validate_tz(day_end, "day_end")

    if day_end <= day_start:
        raise ValueError(f"day_end ({day_end}) must be strictly after day_start ({day_start}).")

    if min_duration_mins < 0:
        raise ValueError(f"min_duration_mins must be non-negative, got {min_duration_mins}.")

    min_delta = timedelta(minutes=min_duration_mins)

    # 1. Clip occupied intervals to [day_start, day_end)
    clipped_occupied: list[TimeInterval] = []
    for iv in occupied:
        # Ignore intervals completely outside the window
        if iv.end <= day_start or iv.start >= day_end:
            continue
        c_start = max(iv.start, day_start)
        c_end = min(iv.end, day_end)
        if c_start < c_end:
            clipped_occupied.append(TimeInterval(start=c_start, end=c_end, label=iv.label))

    # 2. Merge overlapping and adjacent clipped blocks
    merged_occupied = merge_intervals(clipped_occupied)

    # 3. Find gaps
    free_slots: list[TimeInterval] = []
    current_time = day_start

    for block in merged_occupied:
        if block.start > current_time:
            gap_duration = block.start - current_time
            if gap_duration >= min_delta:
                free_slots.append(
                    TimeInterval(start=current_time, end=block.start, label="Free slot")
                )
        current_time = max(current_time, block.end)

    if current_time < day_end:
        tail_duration = day_end - current_time
        if tail_duration >= min_delta:
            free_slots.append(
                TimeInterval(start=current_time, end=day_end, label="Free slot")
            )

    return free_slots


def available_duration(
    occupied: list[TimeInterval],
    window_start: datetime,
    window_end: datetime,
) -> timedelta:
    """Calculate total free duration in [window_start, window_end) without double-counting."""
    free_slots = find_available_slots(
        occupied=occupied,
        day_start=window_start,
        day_end=window_end,
        min_duration_mins=0,
    )
    return sum((slot.duration for slot in free_slots), timedelta(0))
