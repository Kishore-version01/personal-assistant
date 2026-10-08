"""Unit tests for TimeInterval, interval overlaps, conflict detection, and free slot discovery."""

from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import pytest
from pydantic import ValidationError

from local.math.conflicts import (
    TimeInterval,
    available_duration,
    find_available_slots,
    find_conflicts,
    interval_duration,
    intervals_overlap,
    merge_intervals,
    total_duration,
)


@pytest.fixture
def base_date() -> datetime:
    return datetime(2026, 10, 8, 0, 0, 0, tzinfo=timezone.utc)


def make_iv(start_h: float, end_h: float, label: str = "") -> TimeInterval:
    """Helper to create UTC TimeInterval for Oct 8, 2026 given float hours."""
    base = datetime(2026, 10, 8, 0, 0, 0, tzinfo=timezone.utc)
    return TimeInterval(
        start=base + timedelta(hours=start_h),
        end=base + timedelta(hours=end_h),
        label=label,
    )


# ==============================================================================
# 1. TimeInterval Validation
# ==============================================================================

def test_time_interval_valid():
    """Valid timezone-aware interval is created successfully."""
    start = datetime(2026, 10, 8, 9, 0, tzinfo=timezone.utc)
    end = datetime(2026, 10, 8, 10, 30, tzinfo=timezone.utc)
    iv = TimeInterval(start=start, end=end, label="Meeting")
    assert iv.start == start
    assert iv.end == end
    assert iv.duration == timedelta(minutes=90)
    assert interval_duration(iv) == timedelta(minutes=90)


def test_time_interval_rejects_naive_start():
    """Naive start datetime raises ValidationError."""
    with pytest.raises(ValidationError):
        TimeInterval(
            start=datetime(2026, 10, 8, 9, 0),
            end=datetime(2026, 10, 8, 10, 0, tzinfo=timezone.utc),
        )


def test_time_interval_rejects_naive_end():
    """Naive end datetime raises ValidationError."""
    with pytest.raises(ValidationError):
        TimeInterval(
            start=datetime(2026, 10, 8, 9, 0, tzinfo=timezone.utc),
            end=datetime(2026, 10, 8, 10, 0),
        )


def test_time_interval_rejects_end_before_start():
    """End earlier than start raises ValidationError."""
    with pytest.raises(ValidationError):
        TimeInterval(
            start=datetime(2026, 10, 8, 10, 0, tzinfo=timezone.utc),
            end=datetime(2026, 10, 8, 9, 0, tzinfo=timezone.utc),
        )


def test_time_interval_rejects_zero_duration():
    """Equal start and end raises ValidationError."""
    t = datetime(2026, 10, 8, 10, 0, tzinfo=timezone.utc)
    with pytest.raises(ValidationError):
        TimeInterval(start=t, end=t)


# ==============================================================================
# 2. Interval Overlap Tests
# ==============================================================================

def test_intervals_overlap_normal():
    """09:00-10:00 and 09:30-11:00 overlap."""
    a = make_iv(9, 10)
    b = make_iv(9.5, 11)
    assert intervals_overlap(a, b) is True
    assert intervals_overlap(b, a) is True


def test_intervals_overlap_disjoint():
    """09:00-10:00 and 11:00-12:00 do not overlap."""
    a = make_iv(9, 10)
    b = make_iv(11, 12)
    assert intervals_overlap(a, b) is False
    assert intervals_overlap(b, a) is False


def test_intervals_overlap_adjacent_no_overlap():
    """09:00-10:00 and 10:00-11:00 do NOT overlap under half-open semantics."""
    a = make_iv(9, 10)
    b = make_iv(10, 11)
    assert intervals_overlap(a, b) is False
    assert intervals_overlap(b, a) is False


def test_intervals_overlap_nested():
    """09:00-12:00 and 10:00-11:00 overlap."""
    a = make_iv(9, 12)
    b = make_iv(10, 11)
    assert intervals_overlap(a, b) is True
    assert intervals_overlap(b, a) is True


def test_intervals_overlap_identical():
    """Identical intervals overlap."""
    a = make_iv(9, 10)
    b = make_iv(9, 10)
    assert intervals_overlap(a, b) is True


# ==============================================================================
# 3. Conflict Detection Tests
# ==============================================================================

def test_find_conflicts_single_conflict():
    """Detect single conflict pair."""
    a = make_iv(9, 10, "A")
    b = make_iv(9.5, 11, "B")
    c = make_iv(12, 13, "C")
    conflicts = find_conflicts([a, b, c])
    assert len(conflicts) == 1
    assert conflicts[0] == (a, b)


def test_find_conflicts_none():
    """Disjoint and adjacent intervals produce zero conflicts."""
    a = make_iv(9, 10, "A")
    b = make_iv(10, 11, "B")
    c = make_iv(11.5, 12.5, "C")
    assert find_conflicts([a, b, c]) == []


def test_find_conflicts_multiple_overlapping():
    """Multiple overlaps are identified without duplicate reverse pairs."""
    a = make_iv(9, 11, "A")
    b = make_iv(10, 12, "B")
    c = make_iv(10.5, 13, "C")
    conflicts = find_conflicts([a, b, c])
    # Expect (A, B), (A, C), (B, C)
    assert len(conflicts) == 3
    assert (a, b) in conflicts
    assert (a, c) in conflicts
    assert (b, c) in conflicts


def test_find_conflicts_empty_or_single():
    """Zero or single interval returns empty list."""
    assert find_conflicts([]) == []
    assert find_conflicts([make_iv(9, 10)]) == []


# ==============================================================================
# 4. Merging Intervals Tests
# ==============================================================================

def test_merge_intervals_overlapping():
    """09:00-10:00, 09:30-11:00, 10:45-12:00 merge into 09:00-12:00."""
    ivs = [make_iv(9, 10), make_iv(9.5, 11), make_iv(10.75, 12)]
    merged = merge_intervals(ivs)
    assert len(merged) == 1
    assert merged[0].start == ivs[0].start
    assert merged[0].end == ivs[2].end


def test_merge_intervals_adjacent():
    """Adjacent intervals [09:00, 10:00) and [10:00, 11:00) merge into [09:00, 11:00)."""
    a = make_iv(9, 10)
    b = make_iv(10, 11)
    merged = merge_intervals([a, b])
    assert len(merged) == 1
    assert merged[0].start == a.start
    assert merged[0].end == b.end


def test_merge_intervals_disjoint_remain_separate():
    """Disjoint intervals remain separate."""
    a = make_iv(9, 10)
    b = make_iv(11, 12)
    merged = merge_intervals([a, b])
    assert len(merged) == 2
    assert merged[0].start == a.start
    assert merged[1].start == b.start


def test_merge_intervals_empty():
    assert merge_intervals([]) == []


# ==============================================================================
# 5. Total Duration & Available Duration Tests
# ==============================================================================

def test_total_duration_no_double_count():
    """09:00-10:00 and 09:30-11:00 have total duration 2h, NOT 2.5h."""
    ivs = [make_iv(9, 10), make_iv(9.5, 11)]
    dur = total_duration(ivs)
    assert dur == timedelta(hours=2)


def test_available_duration_window():
    """Window: 08:00-20:00 (12h). Occupied: 09:00-10:00 (1h), 13:00-14:00 (1h), 16:00-17:30 (1.5h).
    Available: 8.5h.
    """
    base = datetime(2026, 10, 8, 0, 0, 0, tzinfo=timezone.utc)
    win_start = base + timedelta(hours=8)
    win_end = base + timedelta(hours=20)
    occupied = [
        make_iv(9, 10),
        make_iv(13, 14),
        make_iv(16, 17.5),
    ]
    avail = available_duration(occupied, win_start, win_end)
    assert avail == timedelta(hours=8.5)


# ==============================================================================
# 6. Free Slot Discovery Tests
# ==============================================================================

def test_find_available_slots_standard_scenario():
    """Availability 08:00-22:00 with 3 occupied slots."""
    base = datetime(2026, 10, 8, 0, 0, 0, tzinfo=timezone.utc)
    day_start = base + timedelta(hours=8)
    day_end = base + timedelta(hours=22)

    occupied = [
        make_iv(9, 10),
        make_iv(12, 13.5),
        make_iv(17, 18),
    ]

    slots = find_available_slots(occupied, day_start, day_end, min_duration_mins=30)
    assert len(slots) == 4
    # 08:00-09:00 (60m)
    assert slots[0].start == base + timedelta(hours=8)
    assert slots[0].end == base + timedelta(hours=9)
    # 10:00-12:00 (120m)
    assert slots[1].start == base + timedelta(hours=10)
    assert slots[1].end == base + timedelta(hours=12)
    # 13:30-17:00 (210m)
    assert slots[2].start == base + timedelta(hours=13.5)
    assert slots[2].end == base + timedelta(hours=17)
    # 18:00-22:00 (240m)
    assert slots[3].start == base + timedelta(hours=18)
    assert slots[3].end == base + timedelta(hours=22)


def test_find_available_slots_min_duration_filter():
    """min_duration_mins = 90 filters out 60m slot (08:00-09:00)."""
    base = datetime(2026, 10, 8, 0, 0, 0, tzinfo=timezone.utc)
    day_start = base + timedelta(hours=8)
    day_end = base + timedelta(hours=22)

    occupied = [
        make_iv(9, 10),
        make_iv(12, 13.5),
        make_iv(17, 18),
    ]

    slots = find_available_slots(occupied, day_start, day_end, min_duration_mins=90)
    assert len(slots) == 3
    assert slots[0].start == base + timedelta(hours=10)
    assert slots[1].start == base + timedelta(hours=13.5)
    assert slots[2].start == base + timedelta(hours=18)


def test_find_available_slots_clipped_event():
    """Event 06:00-10:00 against 08:00-22:00 availability clips to 08:00-10:00."""
    base = datetime(2026, 10, 8, 0, 0, 0, tzinfo=timezone.utc)
    day_start = base + timedelta(hours=8)
    day_end = base + timedelta(hours=22)

    occupied = [make_iv(6, 10)]
    slots = find_available_slots(occupied, day_start, day_end)
    assert len(slots) == 1
    assert slots[0].start == base + timedelta(hours=10)
    assert slots[0].end == day_end


def test_find_available_slots_empty_calendar():
    """Empty calendar returns the full availability window."""
    base = datetime(2026, 10, 8, 0, 0, 0, tzinfo=timezone.utc)
    day_start = base + timedelta(hours=8)
    day_end = base + timedelta(hours=18)
    slots = find_available_slots([], day_start, day_end)
    assert len(slots) == 1
    assert slots[0].start == day_start
    assert slots[0].end == day_end


def test_find_available_slots_fully_occupied():
    """Full day occupied returns zero free slots."""
    base = datetime(2026, 10, 8, 0, 0, 0, tzinfo=timezone.utc)
    day_start = base + timedelta(hours=8)
    day_end = base + timedelta(hours=18)
    occupied = [make_iv(8, 18)]
    slots = find_available_slots(occupied, day_start, day_end)
    assert slots == []


def test_find_available_slots_event_outside_window():
    """Events entirely before or after window are discarded."""
    base = datetime(2026, 10, 8, 0, 0, 0, tzinfo=timezone.utc)
    day_start = base + timedelta(hours=8)
    day_end = base + timedelta(hours=12)

    occupied = [make_iv(1, 4), make_iv(14, 18)]
    slots = find_available_slots(occupied, day_start, day_end)
    assert len(slots) == 1
    assert slots[0].start == day_start
    assert slots[0].end == day_end


def test_find_available_slots_invalid_window_raises():
    """day_end <= day_start raises ValueError."""
    base = datetime(2026, 10, 8, 10, 0, tzinfo=timezone.utc)
    with pytest.raises(ValueError):
        find_available_slots([], base, base)
    with pytest.raises(ValueError):
        find_available_slots([], base, base - timedelta(hours=1))
