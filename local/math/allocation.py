"""Schedule allocation, feasibility, workload metrics, and break buffer mathematics.

Pure Python deterministic calculations for verifying whether workloads fit into
available time windows with required break buffers and minimum session constraints.
"""

from __future__ import annotations

from datetime import timedelta
from pydantic import BaseModel, Field

from local.math.conflicts import TimeInterval


class WorkloadMetrics(BaseModel):
    """Metrics describing schedule workload and utilization."""

    total_available: timedelta
    total_occupied: timedelta
    total_planned: timedelta
    remaining_available: timedelta
    utilization_percentage: float = Field(
        ...,
        description="Percentage of available time consumed by planned duration (0.0 to 100.0).",
    )


def calculate_break_buffer(
    number_of_sessions: int,
    break_duration: timedelta,
) -> timedelta:
    """Calculate total break buffer time required between sessions.

    Formula: max(number_of_sessions - 1, 0) * break_duration.
    No break buffer is added after the final session.
    """
    if number_of_sessions <= 0:
        return timedelta(0)
    breaks_count = max(number_of_sessions - 1, 0)
    return breaks_count * break_duration


def calculate_workload(
    available_duration: timedelta,
    planned_duration: timedelta,
    occupied_duration: timedelta = timedelta(0),
) -> WorkloadMetrics:
    """Compute deterministic workload metrics and utilization percentage.

    Safely handles zero available duration.
    """
    rem = max(available_duration - planned_duration, timedelta(0))

    avail_secs = available_duration.total_seconds()
    planned_secs = planned_duration.total_seconds()

    if avail_secs <= 0:
        utilization = 100.0 if planned_secs > 0 else 0.0
    else:
        utilization = round((planned_secs / avail_secs) * 100.0, 2)

    return WorkloadMetrics(
        total_available=available_duration,
        total_occupied=occupied_duration,
        total_planned=planned_duration,
        remaining_available=rem,
        utilization_percentage=utilization,
    )


def is_feasible(
    available: list[TimeInterval],
    required_duration: timedelta,
    number_of_sessions: int = 1,
    break_duration: timedelta = timedelta(0),
    minimum_session_duration: timedelta | None = None,
) -> bool:
    """Mathematically verify whether required work can fit into available intervals.

    Accounts for break buffers between sessions and minimum session constraints.

    Args:
        available: Free time windows available for scheduling.
        required_duration: Total work/study duration needed.
        number_of_sessions: How many sessions to divide work into (>= 1).
        break_duration: Required buffer between consecutive sessions in the same block.
        minimum_session_duration: Minimum duration each individual session must be.

    Returns:
        True if the request is mathematically feasible, False otherwise.
    """
    if required_duration <= timedelta(0):
        return True

    if number_of_sessions <= 0 or not available:
        return False

    min_s = minimum_session_duration or timedelta(0)
    if required_duration < number_of_sessions * min_s:
        return False

    # 1. Check if all sessions fit inside a single continuous slot
    single_block_needed = required_duration + calculate_break_buffer(
        number_of_sessions, break_duration
    )
    for slot in available:
        if slot.duration >= single_block_needed:
            return True

    # If only 1 session was requested and no single slot fits, it cannot be split
    if number_of_sessions == 1:
        return False

    # 2. Check multi-slot distribution using dynamic programming
    slots = sorted(available, key=lambda s: s.start)
    m = len(slots)
    memo: dict[tuple[int, int], timedelta] = {}

    def max_work_capacity(slot_idx: int, rem_sessions: int) -> timedelta:
        if rem_sessions == 0:
            return timedelta(0)
        if slot_idx >= m:
            return timedelta(seconds=-1)  # Infeasible

        key = (slot_idx, rem_sessions)
        if key in memo:
            return memo[key]

        best_cap = timedelta(seconds=-1)
        slot_dur = slots[slot_idx].duration

        # Try placing k sessions in slots[slot_idx]
        for k in range(rem_sessions + 1):
            if k == 0:
                rest = max_work_capacity(slot_idx + 1, rem_sessions)
                if rest >= timedelta(0):
                    best_cap = max(best_cap, rest)
            else:
                # Slot must fit k sessions each of min_s plus (k-1) breaks
                needed_min = k * min_s + calculate_break_buffer(k, break_duration)
                if slot_dur >= needed_min:
                    work_in_slot = slot_dur - calculate_break_buffer(k, break_duration)
                    rest = max_work_capacity(slot_idx + 1, rem_sessions - k)
                    if rest >= timedelta(0):
                        total = work_in_slot + rest
                        best_cap = max(best_cap, total)

        memo[key] = best_cap
        return best_cap

    total_capacity = max_work_capacity(0, number_of_sessions)
    return total_capacity >= required_duration


def allocate_sessions(
    available: list[TimeInterval],
    required_duration: timedelta,
    number_of_sessions: int = 1,
    break_duration: timedelta = timedelta(0),
    minimum_session_duration: timedelta | None = None,
) -> list[TimeInterval] | None:
    """Deterministically allocate work sessions across available slots.

    Returns:
        List of TimeIntervals representing each allocated session, or None if infeasible.
    """
    if not is_feasible(
        available=available,
        required_duration=required_duration,
        number_of_sessions=number_of_sessions,
        break_duration=break_duration,
        minimum_session_duration=minimum_session_duration,
    ):
        return None

    session_len = required_duration / number_of_sessions
    slots = sorted(available, key=lambda s: s.start)
    allocated: list[TimeInterval] = []
    sessions_remaining = number_of_sessions

    min_s = minimum_session_duration or timedelta(0)

    for slot in slots:
        if sessions_remaining == 0:
            break

        curr_time = slot.start
        while sessions_remaining > 0:
            if curr_time + session_len <= slot.end:
                s_idx = number_of_sessions - sessions_remaining + 1
                session_interval = TimeInterval(
                    start=curr_time,
                    end=curr_time + session_len,
                    label=f"Session {s_idx}",
                )
                allocated.append(session_interval)
                sessions_remaining -= 1
                curr_time = session_interval.end + break_duration
            else:
                break

    if len(allocated) == number_of_sessions:
        return allocated

    return None
