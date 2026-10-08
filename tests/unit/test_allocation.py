"""Unit tests for schedule allocation, feasibility, break buffers, and workload mathematics."""

from datetime import datetime, timedelta, timezone
import pytest

from local.math.allocation import (
    WorkloadMetrics,
    allocate_sessions,
    calculate_break_buffer,
    calculate_workload,
    is_feasible,
)
from local.math.conflicts import TimeInterval


def make_slot(start_h: float, end_h: float, label: str = "") -> TimeInterval:
    """Helper to create UTC TimeInterval for Oct 8, 2026 given float hours."""
    base = datetime(2026, 10, 8, 0, 0, 0, tzinfo=timezone.utc)
    return TimeInterval(
        start=base + timedelta(hours=start_h),
        end=base + timedelta(hours=end_h),
        label=label,
    )


# ==============================================================================
# 1. Break Buffer Mathematics
# ==============================================================================

def test_break_buffer_calculation():
    """Verify max(sessions - 1, 0) * break_duration formula."""
    break_15 = timedelta(minutes=15)
    # 1 session -> 0 breaks
    assert calculate_break_buffer(1, break_15) == timedelta(0)
    # 2 sessions -> 1 break = 15m
    assert calculate_break_buffer(2, break_15) == timedelta(minutes=15)
    # 3 sessions -> 2 breaks = 30m
    assert calculate_break_buffer(3, break_15) == timedelta(minutes=30)
    # 0 or negative sessions -> 0 breaks
    assert calculate_break_buffer(0, break_15) == timedelta(0)
    assert calculate_break_buffer(-1, break_15) == timedelta(0)


# ==============================================================================
# 2. Workload Metrics Tests
# ==============================================================================

def test_calculate_workload_standard():
    """Available = 10h, Planned = 7h -> Utilization = 70.0%, Remaining = 3h."""
    metrics = calculate_workload(
        available_duration=timedelta(hours=10),
        planned_duration=timedelta(hours=7),
    )
    assert metrics.total_available == timedelta(hours=10)
    assert metrics.total_planned == timedelta(hours=7)
    assert metrics.remaining_available == timedelta(hours=3)
    assert metrics.utilization_percentage == 70.0


def test_calculate_workload_zero_available_division_safe():
    """Zero available duration handles division by zero safely."""
    metrics_zero = calculate_workload(
        available_duration=timedelta(0),
        planned_duration=timedelta(hours=2),
    )
    assert metrics_zero.utilization_percentage == 100.0

    metrics_none = calculate_workload(
        available_duration=timedelta(0),
        planned_duration=timedelta(0),
    )
    assert metrics_none.utilization_percentage == 0.0


def test_calculate_workload_over_utilized():
    """Planned 12h on 10h available -> 120.0% utilization, remaining 0h."""
    metrics = calculate_workload(
        available_duration=timedelta(hours=10),
        planned_duration=timedelta(hours=12),
    )
    assert metrics.utilization_percentage == 120.0
    assert metrics.remaining_available == timedelta(0)


# ==============================================================================
# 3. Feasibility Tests (is_feasible)
# ==============================================================================

def test_is_feasible_single_slot_with_break():
    """Available: 18:00-22:00 (4h). Required: 3h study, 2 sessions, 15m break. Total needed = 3h 15m <= 4h -> FEASIBLE."""
    available = [make_slot(18, 22)]
    result = is_feasible(
        available=available,
        required_duration=timedelta(hours=3),
        number_of_sessions=2,
        break_duration=timedelta(minutes=15),
    )
    assert result is True


def test_is_feasible_impossible():
    """Available: 2h. Required: 3h -> INFEASIBLE."""
    available = [make_slot(10, 12)]
    result = is_feasible(
        available=available,
        required_duration=timedelta(hours=3),
        number_of_sessions=1,
    )
    assert result is False


def test_is_feasible_exact_fit():
    """Available: 3h. Required: 3h -> FEASIBLE."""
    available = [make_slot(9, 12)]
    result = is_feasible(
        available=available,
        required_duration=timedelta(hours=3),
        number_of_sessions=1,
    )
    assert result is True


def test_is_feasible_zero_required():
    """Zero required duration is always feasible."""
    available = [make_slot(9, 10)]
    assert is_feasible(available, timedelta(0)) is True


def test_is_feasible_empty_slots_infeasible():
    """Empty available list is infeasible for positive duration."""
    assert is_feasible([], timedelta(hours=1)) is False


def test_is_feasible_multi_slot_distribution():
    """Available: 09:00-10:00 (1h), 11:00-13:00 (2h), 15:00-17:00 (2h).
    Required: 3h across 2 sessions, min session: 30m. Total = 5h available -> FEASIBLE.
    """
    available = [
        make_slot(9, 10),
        make_slot(11, 13),
        make_slot(15, 17),
    ]
    result = is_feasible(
        available=available,
        required_duration=timedelta(hours=3),
        number_of_sessions=2,
        minimum_session_duration=timedelta(minutes=30),
    )
    assert result is True


def test_is_feasible_minimum_session_too_large():
    """If required 3h across 3 sessions, each session min 90m -> 3 * 90m = 4.5h > 3h -> INFEASIBLE."""
    available = [make_slot(8, 20)]  # 12 hours available
    result = is_feasible(
        available=available,
        required_duration=timedelta(hours=3),
        number_of_sessions=3,
        minimum_session_duration=timedelta(minutes=90),
    )
    assert result is False


# ==============================================================================
# 4. Session Allocation Tests (allocate_sessions)
# ==============================================================================

def test_allocate_sessions_single_slot():
    """Allocates 2 sessions of 90m each with 15m break into a 4h window."""
    available = [make_slot(18, 22)]
    sessions = allocate_sessions(
        available=available,
        required_duration=timedelta(hours=3),
        number_of_sessions=2,
        break_duration=timedelta(minutes=15),
    )
    assert sessions is not None
    assert len(sessions) == 2
    # Session 1: 18:00 - 19:30 (90 min)
    assert sessions[0].start == make_slot(18, 22).start
    assert sessions[0].duration == timedelta(minutes=90)
    # Break: 19:30 - 19:45 (15 min)
    # Session 2: 19:45 - 21:15 (90 min)
    assert sessions[1].start == sessions[0].end + timedelta(minutes=15)
    assert sessions[1].duration == timedelta(minutes=90)
    assert sessions[1].end <= make_slot(18, 22).end


def test_allocate_sessions_infeasible_returns_none():
    """Infeasible request returns None."""
    available = [make_slot(10, 11)]  # 1 hour
    result = allocate_sessions(
        available=available,
        required_duration=timedelta(hours=3),
        number_of_sessions=1,
    )
    assert result is None
