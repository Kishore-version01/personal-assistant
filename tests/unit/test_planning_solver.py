"""Unit tests for the Deterministic Hybrid Scheduling Solver (Phase 2.3)."""

from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo
import pytest

from local.agent.reasoning.models import ExtractedPlanningIntent
from local.agent.reasoning.solver import (
    DEFAULT_MAX_SESSION_MINS,
    DEFAULT_MIN_SESSION_MINS,
    solve_schedule,
)
from local.math.conflicts import TimeInterval
from shared.schemas.planning import (
    ApprovalStatus,
    ConstraintType,
    PriorityLevel,
    ScheduleConstraint,
    ScheduleGoal,
    TimeOfDayPreference,
)


@pytest.fixture
def base_day() -> date:
    return date(2026, 10, 9)  # Friday


@pytest.fixture
def ref_start(base_day: date) -> datetime:
    # 08:00:00 UTC
    return datetime(base_day.year, base_day.month, base_day.day, 8, 0, 0, tzinfo=timezone.utc)


@pytest.fixture
def ref_end(base_day: date) -> datetime:
    # 20:00:00 UTC (12 hour window)
    return datetime(base_day.year, base_day.month, base_day.day, 20, 0, 0, tzinfo=timezone.utc)


# =============================================================================
# 1. Basic Allocation Tests
# =============================================================================

def test_solve_single_goal_exact_fit(ref_start: datetime, ref_end: datetime):
    """Single goal fits completely into available window."""
    goal = ScheduleGoal(
        task_name="Maths",
        target_duration_mins=120,
        priority=PriorityLevel.MEDIUM,
        preferred_time_of_day=TimeOfDayPreference.ANY,
    )
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])
    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    assert proposal.is_feasible is True
    assert proposal.allocated_mins == 120
    assert proposal.target_mins == 120
    assert len(proposal.sessions) == 1
    assert proposal.sessions[0].task_name == "Maths"
    assert proposal.sessions[0].duration_mins == 120
    assert proposal.sessions[0].start == ref_start
    assert proposal.sessions[0].end == ref_start + timedelta(minutes=120)


def test_solve_single_goal_partial_fit_shortfall(ref_start: datetime):
    """When available time is less than target, allocates available with is_feasible=False."""
    short_end = ref_start + timedelta(minutes=60)
    goal = ScheduleGoal(
        task_name="Maths",
        target_duration_mins=120,
        priority=PriorityLevel.MEDIUM,
        preferred_time_of_day=TimeOfDayPreference.ANY,
    )
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])
    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=short_end)

    assert proposal.is_feasible is False
    assert proposal.allocated_mins == 60
    assert proposal.target_mins == 120
    assert len(proposal.sessions) == 1
    assert any("shortfall" in w.lower() for w in proposal.warnings)


def test_solve_single_goal_no_available_time(ref_start: datetime, ref_end: datetime):
    """When entire window is occupied, allocates 0 mins with is_feasible=False."""
    occupied = [TimeInterval(start=ref_start, end=ref_end, label="Full day conference")]
    goal = ScheduleGoal(
        task_name="Maths",
        target_duration_mins=120,
        priority=PriorityLevel.HIGH,
        preferred_time_of_day=TimeOfDayPreference.ANY,
    )
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])
    proposal = solve_schedule(intent, occupied_intervals=occupied, planning_start=ref_start, planning_end=ref_end)

    assert proposal.is_feasible is False
    assert proposal.allocated_mins == 0
    assert proposal.target_mins == 120
    assert proposal.sessions == []


def test_solve_multiple_goals_fully_feasible(ref_start: datetime, ref_end: datetime):
    """Multiple goals allocated across available window without conflicts."""
    g1 = ScheduleGoal(task_name="Maths", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    g2 = ScheduleGoal(task_name="Physics", target_duration_mins=90, priority=PriorityLevel.MEDIUM, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[g1, g2], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    assert proposal.is_feasible is True
    assert proposal.allocated_mins == 210
    assert proposal.target_mins == 210
    assert len(proposal.sessions) == 2


def test_solve_multiple_goals_partial_allocation(ref_start: datetime):
    """When available time is limited, higher priority is satisfied before lower."""
    window_end = ref_start + timedelta(minutes=180)  # 3 hours total
    g1 = ScheduleGoal(task_name="Maths", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    g2 = ScheduleGoal(task_name="Physics", target_duration_mins=120, priority=PriorityLevel.LOW, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[g1, g2], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=window_end)

    assert proposal.is_feasible is False
    assert proposal.allocated_mins == 180
    assert proposal.target_mins == 240
    # Maths gets 120, Physics gets remaining 60
    maths_sessions = [s for s in proposal.sessions if s.task_name == "Maths"]
    physics_sessions = [s for s in proposal.sessions if s.task_name == "Physics"]
    assert sum(s.duration_mins for s in maths_sessions) == 120
    assert sum(s.duration_mins for s in physics_sessions) == 60


# =============================================================================
# 2. Priority Ordering Tests
# =============================================================================

def test_solve_priority_high_before_medium(ref_start: datetime):
    """HIGH priority goal claims earliest available slot over MEDIUM."""
    window_end = ref_start + timedelta(minutes=120)
    # Passed in reverse order: MEDIUM then HIGH
    g_med = ScheduleGoal(task_name="MediumTask", target_duration_mins=120, priority=PriorityLevel.MEDIUM, preferred_time_of_day=TimeOfDayPreference.ANY)
    g_high = ScheduleGoal(task_name="HighTask", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[g_med, g_high], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=window_end)

    assert proposal.allocated_mins == 120
    assert len(proposal.sessions) == 1
    assert proposal.sessions[0].task_name == "HighTask"


def test_solve_priority_medium_before_low(ref_start: datetime):
    """MEDIUM priority goal claims slot over LOW."""
    window_end = ref_start + timedelta(minutes=60)
    g_low = ScheduleGoal(task_name="LowTask", target_duration_mins=60, priority=PriorityLevel.LOW, preferred_time_of_day=TimeOfDayPreference.ANY)
    g_med = ScheduleGoal(task_name="MedTask", target_duration_mins=60, priority=PriorityLevel.MEDIUM, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[g_low, g_med], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=window_end)

    assert proposal.allocated_mins == 60
    assert proposal.sessions[0].task_name == "MedTask"


def test_solve_priority_same_priority_preserves_input_order(ref_start: datetime):
    """Goals with equal priority preserve input order."""
    window_end = ref_start + timedelta(minutes=120)
    g1 = ScheduleGoal(task_name="FirstTask", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    g2 = ScheduleGoal(task_name="SecondTask", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[g1, g2], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=window_end)

    assert proposal.sessions[0].task_name == "FirstTask"
    assert proposal.sessions[1].task_name == "SecondTask"


# =============================================================================
# 3. Session Sizing & Remainder Tests
# =============================================================================

def test_solve_session_sizing_max_session_mins(ref_start: datetime, ref_end: datetime):
    """Goals exceeding max_session_mins are broken into multiple sessions <= max_session_mins."""
    # 240 mins target with default max 120
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=240, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end, max_session_mins=120)

    assert len(proposal.sessions) == 2
    assert proposal.sessions[0].duration_mins == 120
    assert proposal.sessions[1].duration_mins == 120


def test_solve_session_sizing_remainder_handling(ref_start: datetime, ref_end: datetime):
    """Target with non-exact multiple creates standard blocks plus remainder."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=150, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end, max_session_mins=120)

    assert len(proposal.sessions) == 2
    assert proposal.sessions[0].duration_mins == 120
    assert proposal.sessions[1].duration_mins == 30


def test_solve_session_sizing_minimum_session_size(ref_start: datetime):
    """Fragmented slot smaller than min_session_mins is not fragmented further."""
    # Free slot of 10 minutes between occupied intervals
    occ1 = TimeInterval(start=ref_start, end=ref_start + timedelta(minutes=60))
    occ2 = TimeInterval(start=ref_start + timedelta(minutes=70), end=ref_start + timedelta(minutes=180))
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    # Gap [60, 70) is 10 mins < min_session_mins (15). Cannot allocate partial 10 mins from 60 mins goal.
    proposal = solve_schedule(intent, occupied_intervals=[occ1, occ2], planning_start=ref_start, planning_end=ref_start + timedelta(minutes=180), min_session_mins=15)

    assert proposal.allocated_mins == 0


def test_solve_session_sizing_target_smaller_than_min_session_size(ref_start: datetime, ref_end: datetime):
    """Target requested as 10 mins is allocated as exact remainder even if < min_session_mins."""
    goal = ScheduleGoal(task_name="QuickReview", target_duration_mins=10, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end, min_session_mins=15)

    assert proposal.allocated_mins == 10
    assert len(proposal.sessions) == 1
    assert proposal.sessions[0].duration_mins == 10


def test_solve_session_sizing_target_exactly_equals_max_session(ref_start: datetime, ref_end: datetime):
    """Target exactly matching max_session_mins creates exactly 1 session."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=90, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end, max_session_mins=90)

    assert len(proposal.sessions) == 1
    assert proposal.sessions[0].duration_mins == 90


# =============================================================================
# 4. Occupied Intervals & Zero Overlap
# =============================================================================

def test_solve_occupied_intervals_zero_overlap(ref_start: datetime, ref_end: datetime):
    """Generated sessions strictly avoid occupied intervals."""
    # Occupied 10:00 to 12:00
    occ = TimeInterval(
        start=ref_start + timedelta(hours=2),
        end=ref_start + timedelta(hours=4),
        label="Busy block",
    )
    goal = ScheduleGoal(task_name="Study", target_duration_mins=240, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[occ], planning_start=ref_start, planning_end=ref_end)

    assert proposal.allocated_mins == 240
    for s in proposal.sessions:
        assert not (s.start < occ.end and s.end > occ.start)


def test_solve_occupied_interval_exactly_touches_session(ref_start: datetime, ref_end: datetime):
    """Session ends exactly where occupied interval begins without conflict."""
    # Occupied starts at 10:00
    occ = TimeInterval(start=ref_start + timedelta(hours=2), end=ref_end)
    goal = ScheduleGoal(task_name="Study", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[occ], planning_start=ref_start, planning_end=ref_end)

    assert proposal.allocated_mins == 120
    assert proposal.sessions[0].end == occ.start


def test_solve_generated_sessions_exactly_touch_when_no_break(ref_start: datetime, ref_end: datetime):
    """Adjacent sessions touch [08:00, 10:00) and [10:00, 12:00) when min_break is 0."""
    g1 = ScheduleGoal(task_name="A", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    g2 = ScheduleGoal(task_name="B", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[g1, g2], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    assert proposal.sessions[0].end == proposal.sessions[1].start


# =============================================================================
# 5. Time-of-Day Preferences (Soft Preferences)
# =============================================================================

def test_solve_time_of_day_morning_preference(base_day: date):
    """Morning preference (06:00-12:00) schedules in morning window."""
    w_start = datetime(base_day.year, base_day.month, base_day.day, 6, 0, 0, tzinfo=timezone.utc)
    w_end = datetime(base_day.year, base_day.month, base_day.day, 22, 0, 0, tzinfo=timezone.utc)
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.MORNING)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=w_start, planning_end=w_end)

    assert proposal.sessions[0].start.hour >= 6
    assert proposal.sessions[0].end.hour <= 12


def test_solve_time_of_day_afternoon_preference(base_day: date):
    """Afternoon preference (12:00-17:00) schedules in afternoon window."""
    w_start = datetime(base_day.year, base_day.month, base_day.day, 8, 0, 0, tzinfo=timezone.utc)
    w_end = datetime(base_day.year, base_day.month, base_day.day, 22, 0, 0, tzinfo=timezone.utc)
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.AFTERNOON)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=w_start, planning_end=w_end)

    assert proposal.sessions[0].start.hour >= 12
    assert proposal.sessions[0].end.hour <= 17


def test_solve_time_of_day_evening_preference(base_day: date):
    """Evening preference (17:00-22:00) schedules in evening window."""
    w_start = datetime(base_day.year, base_day.month, base_day.day, 8, 0, 0, tzinfo=timezone.utc)
    w_end = datetime(base_day.year, base_day.month, base_day.day, 22, 0, 0, tzinfo=timezone.utc)
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.EVENING)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=w_start, planning_end=w_end)

    assert proposal.sessions[0].start.hour >= 17
    assert proposal.sessions[0].end.hour <= 22


def test_solve_time_of_day_insufficient_preferred_allocates_outside_with_warning(base_day: date):
    """When preferred evening time has only 60 mins free, remaining 60 mins is placed outside with warning."""
    w_start = datetime(base_day.year, base_day.month, base_day.day, 8, 0, 0, tzinfo=timezone.utc)
    w_end = datetime(base_day.year, base_day.month, base_day.day, 22, 0, 0, tzinfo=timezone.utc)
    # Block 18:00 to 22:00 in evening, leaving only 17:00-18:00 (60 mins)
    occ = TimeInterval(
        start=datetime(base_day.year, base_day.month, base_day.day, 18, 0, 0, tzinfo=timezone.utc),
        end=w_end,
    )
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.EVENING)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[occ], planning_start=w_start, planning_end=w_end)

    assert proposal.allocated_mins == 120
    assert any("preferred evening availability was insufficient" in w.lower() for w in proposal.warnings)


# =============================================================================
# 6. Constraint Tests
# =============================================================================

def test_solve_constraint_min_break_between_sessions(ref_start: datetime, ref_end: datetime):
    """15 min break required between generated sessions."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=240, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    constraint = ScheduleConstraint(constraint_type=ConstraintType.MIN_BREAK_MINS, parameters={"minutes": 15})
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[constraint])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end, max_session_mins=120)

    assert len(proposal.sessions) == 2
    # Gap between session 1 end and session 2 start must be >= 15 mins
    gap = proposal.sessions[1].start - proposal.sessions[0].end
    assert gap >= timedelta(minutes=15)


def test_solve_constraint_min_break_no_trailing_break(ref_start: datetime):
    """Final session has no artificial trailing break buffer added to session duration."""
    w_end = ref_start + timedelta(minutes=60)
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    constraint = ScheduleConstraint(constraint_type=ConstraintType.MIN_BREAK_MINS, parameters={"minutes": 15})
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[constraint])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=w_end)

    assert proposal.allocated_mins == 60
    assert proposal.sessions[0].end == w_end  # Ends exactly at window end, no trailing break required


def test_solve_constraint_cutoff_time_enforced(ref_start: datetime, ref_end: datetime):
    """Cutoff at 10:00 prevents sessions extending past 10:00."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=180, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    constraint = ScheduleConstraint(constraint_type=ConstraintType.CUTOFF_TIME, parameters={"cutoff": "10:00"})
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[constraint])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    # Window starts at 08:00, cutoff at 10:00 -> max 120 mins
    assert proposal.allocated_mins == 120
    assert proposal.sessions[0].end.hour == 10
    assert proposal.sessions[0].end.minute == 0


def test_solve_constraint_cutoff_time_exactly_equals_session_end(ref_start: datetime, ref_end: datetime):
    """Session ending exactly at cutoff is valid."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    constraint = ScheduleConstraint(constraint_type=ConstraintType.CUTOFF_TIME, parameters={"cutoff": "09:00"})
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[constraint])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    assert proposal.allocated_mins == 60
    assert proposal.sessions[0].end.hour == 9


def test_solve_constraint_max_daily_minutes_single_day(ref_start: datetime, ref_end: datetime):
    """MAX_DAILY_MINS limits total allocated minutes on that day."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=240, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    constraint = ScheduleConstraint(constraint_type=ConstraintType.MAX_DAILY_MINS, parameters={"minutes": 120})
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[constraint])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    assert proposal.allocated_mins == 120
    assert proposal.is_feasible is False


def test_solve_constraint_max_daily_minutes_multi_day(base_day: date):
    """MAX_DAILY_MINS allows allocating up to daily limit on each day."""
    w_start = datetime(base_day.year, base_day.month, base_day.day, 8, 0, 0, tzinfo=timezone.utc)
    w_end = w_start + timedelta(days=2)  # 2 days window
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=240, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    constraint = ScheduleConstraint(constraint_type=ConstraintType.MAX_DAILY_MINS, parameters={"minutes": 120})
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[constraint])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=w_start, planning_end=w_end)

    assert proposal.allocated_mins == 240
    assert proposal.is_feasible is True
    # 120 on day 1, 120 on day 2
    day1_mins = sum(s.duration_mins for s in proposal.sessions if s.start.date() == base_day)
    day2_mins = sum(s.duration_mins for s in proposal.sessions if s.start.date() == base_day + timedelta(days=1))
    assert day1_mins == 120
    assert day2_mins == 120


def test_solve_constraint_hard_deadline_future(ref_start: datetime, ref_end: datetime):
    """HARD_DEADLINE restricts session to end before or at deadline."""
    deadline = ref_start + timedelta(hours=2)
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=240, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    constraint = ScheduleConstraint(constraint_type=ConstraintType.HARD_DEADLINE, parameters={"deadline": deadline})
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[constraint])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    assert proposal.allocated_mins == 120
    assert proposal.sessions[0].end <= deadline


def test_solve_constraint_hard_deadline_already_passed(ref_start: datetime, ref_end: datetime):
    """Deadline already passed relative to planning start yields 0 mins allocated and warning."""
    passed_deadline = ref_start - timedelta(hours=1)
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    constraint = ScheduleConstraint(constraint_type=ConstraintType.HARD_DEADLINE, parameters={"deadline": passed_deadline})
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[constraint])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    assert proposal.allocated_mins == 0
    assert proposal.is_feasible is False
    assert any("deadline" in w.lower() for w in proposal.warnings)


def test_solve_constraint_hard_deadline_task_scoped(ref_start: datetime, ref_end: datetime):
    """Deadline with target_task only restricts the specified goal."""
    deadline = ref_start + timedelta(hours=1)
    g1 = ScheduleGoal(task_name="UrgentTask", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    g2 = ScheduleGoal(task_name="OtherTask", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    c = ScheduleConstraint(constraint_type=ConstraintType.HARD_DEADLINE, parameters={"deadline": deadline, "target_task": "UrgentTask"})
    intent = ExtractedPlanningIntent(goals=[g1, g2], constraints=[c])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    urgent_alloc = sum(s.duration_mins for s in proposal.sessions if s.task_name == "UrgentTask")
    other_alloc = sum(s.duration_mins for s in proposal.sessions if s.task_name == "OtherTask")
    assert urgent_alloc == 60  # clipped by deadline
    assert other_alloc == 120  # not constrained by deadline


def test_solve_constraint_unavailable_window_datetime(ref_start: datetime, ref_end: datetime):
    """UNAVAILABLE_WINDOW with explicit datetimes acts as occupied interval."""
    unavail_start = ref_start + timedelta(hours=1)
    unavail_end = ref_start + timedelta(hours=3)
    c = ScheduleConstraint(
        constraint_type=ConstraintType.UNAVAILABLE_WINDOW,
        parameters={"start": unavail_start.isoformat(), "end": unavail_end.isoformat()},
    )
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[c])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    for s in proposal.sessions:
        assert not (s.start < unavail_end and s.end > unavail_start)


def test_solve_constraint_unavailable_window_weekday(ref_start: datetime, ref_end: datetime):
    """UNAVAILABLE_WINDOW with day='Friday' and start/end time blocks that period."""
    c = ScheduleConstraint(
        constraint_type=ConstraintType.UNAVAILABLE_WINDOW,
        parameters={"day": "Friday", "start": "09:00", "end": "12:00"},
    )
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[c])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    # Oct 9, 2026 is Friday. 09:00 to 12:00 is blocked. First session starts at 08:00 to 09:00 (60 mins), then after 12:00.
    for s in proposal.sessions:
        assert not (s.start.hour < 12 and s.end.hour > 9)


def test_solve_multiple_constraints_combined(ref_start: datetime, ref_end: datetime):
    """Simultaneous cutoff, min break, and daily limit are all respected."""
    c_break = ScheduleConstraint(constraint_type=ConstraintType.MIN_BREAK_MINS, parameters={"minutes": 15})
    c_daily = ScheduleConstraint(constraint_type=ConstraintType.MAX_DAILY_MINS, parameters={"minutes": 180})
    c_cutoff = ScheduleConstraint(constraint_type=ConstraintType.CUTOFF_TIME, parameters={"cutoff": "14:00"})

    goal = ScheduleGoal(task_name="Maths", target_duration_mins=240, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[c_break, c_daily, c_cutoff])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end, max_session_mins=60)

    # Break check
    for i in range(len(proposal.sessions) - 1):
        assert proposal.sessions[i + 1].start >= proposal.sessions[i].end + timedelta(minutes=15)
    # Cutoff check
    for s in proposal.sessions:
        assert s.end.time() <= time(14, 0)
    # Daily max check
    assert proposal.allocated_mins <= 180


# =============================================================================
# 7. Timezone Safety & Validation
# =============================================================================

def test_solve_naive_planning_start_rejected(ref_end: datetime):
    """Naive planning_start raises ValueError."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])
    naive_start = datetime(2026, 10, 9, 8, 0, 0)

    with pytest.raises(ValueError, match="timezone-aware"):
        solve_schedule(intent, occupied_intervals=[], planning_start=naive_start, planning_end=ref_end)


def test_solve_naive_planning_end_rejected(ref_start: datetime):
    """Naive planning_end raises ValueError."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])
    naive_end = datetime(2026, 10, 9, 20, 0, 0)

    with pytest.raises(ValueError, match="timezone-aware"):
        solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=naive_end)


def test_solve_inverted_planning_window_rejected(ref_start: datetime):
    """planning_end <= planning_start raises ValueError."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    with pytest.raises(ValueError, match="strictly after"):
        solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_start)


def test_solve_incompatible_timezone_offsets_rejected(ref_start: datetime, ref_end: datetime):
    """Occupied intervals with incompatible timezone offsets are rejected."""
    ist = ZoneInfo("Asia/Kolkata")
    occ_ist = TimeInterval(
        start=datetime(2026, 10, 9, 10, 0, 0, tzinfo=ist),
        end=datetime(2026, 10, 9, 11, 0, 0, tzinfo=ist),
    )
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    with pytest.raises(ValueError, match="incompatible timezone offset"):
        solve_schedule(intent, occupied_intervals=[occ_ist], planning_start=ref_start, planning_end=ref_end)


def test_solve_empty_goals_raises_value_error(ref_start: datetime, ref_end: datetime):
    """ExtractedPlanningIntent with no goals raises ValueError."""
    intent = ExtractedPlanningIntent(goals=[], constraints=[])
    with pytest.raises(ValueError, match="must contain at least one ScheduleGoal"):
        solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)


# =============================================================================
# 8. Determinism & Invariants
# =============================================================================

def test_solve_deterministic_identical_runs(ref_start: datetime, ref_end: datetime):
    """Running solve_schedule multiple times yields strictly identical results."""
    g1 = ScheduleGoal(task_name="Maths", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.MORNING)
    g2 = ScheduleGoal(task_name="Physics", target_duration_mins=90, priority=PriorityLevel.MEDIUM, preferred_time_of_day=TimeOfDayPreference.AFTERNOON)
    c = ScheduleConstraint(constraint_type=ConstraintType.MIN_BREAK_MINS, parameters={"minutes": 15})
    intent = ExtractedPlanningIntent(goals=[g1, g2], constraints=[c])

    res1 = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)
    res2 = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    assert res1.model_dump() == res2.model_dump()


def test_solve_planning_window_exactly_equals_available_interval(ref_start: datetime):
    """Planning window exactly matching target duration produces 1 session with exact fit."""
    w_end = ref_start + timedelta(minutes=45)
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=45, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=w_end)

    assert proposal.is_feasible is True
    assert proposal.allocated_mins == 45
    assert proposal.sessions[0].start == ref_start
    assert proposal.sessions[0].end == w_end


def test_solve_multiple_occupied_intervals_spread(ref_start: datetime, ref_end: datetime):
    """Multiple occupied intervals across the day leave discrete gaps for sessions."""
    occ1 = TimeInterval(start=ref_start + timedelta(hours=1), end=ref_start + timedelta(hours=2))
    occ2 = TimeInterval(start=ref_start + timedelta(hours=4), end=ref_start + timedelta(hours=5))
    occ3 = TimeInterval(start=ref_start + timedelta(hours=7), end=ref_start + timedelta(hours=8))

    goal = ScheduleGoal(task_name="Study", target_duration_mins=180, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[occ1, occ2, occ3], planning_start=ref_start, planning_end=ref_end)

    assert proposal.allocated_mins == 180
    assert proposal.is_feasible is True
    # Verify no session intersects any occupied block
    for s in proposal.sessions:
        s_iv = TimeInterval(start=s.start, end=s.end)
        for occ in [occ1, occ2, occ3]:
            assert not (s_iv.start < occ.end and s_iv.end > occ.start)


def test_solve_three_goals_competing_for_same_window(ref_start: datetime):
    """HIGH, MEDIUM, and LOW compete for 3 hours: HIGH gets 120, MEDIUM gets 60, LOW gets 0."""
    w_end = ref_start + timedelta(hours=3)  # 180 mins total
    g_high = ScheduleGoal(task_name="High", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    g_med = ScheduleGoal(task_name="Med", target_duration_mins=120, priority=PriorityLevel.MEDIUM, preferred_time_of_day=TimeOfDayPreference.ANY)
    g_low = ScheduleGoal(task_name="Low", target_duration_mins=60, priority=PriorityLevel.LOW, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[g_low, g_med, g_high], constraints=[])  # passed in reverse

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=w_end)

    assert proposal.is_feasible is False
    assert proposal.allocated_mins == 180
    high_alloc = sum(s.duration_mins for s in proposal.sessions if s.task_name == "High")
    med_alloc = sum(s.duration_mins for s in proposal.sessions if s.task_name == "Med")
    low_alloc = sum(s.duration_mins for s in proposal.sessions if s.task_name == "Low")
    assert high_alloc == 120
    assert med_alloc == 60
    assert low_alloc == 0


def test_solve_target_spans_multiple_sessions(ref_start: datetime, ref_end: datetime):
    """300 minute target with default 120 max session produces sessions [120, 120, 60]."""
    goal = ScheduleGoal(task_name="BigProject", target_duration_mins=300, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end, max_session_mins=120)

    assert proposal.allocated_mins == 300
    assert len(proposal.sessions) == 3
    assert proposal.sessions[0].duration_mins == 120
    assert proposal.sessions[1].duration_mins == 120
    assert proposal.sessions[2].duration_mins == 60


def test_solve_timezone_aware_kolkata_timezone():
    """Planning window and occupied intervals in Asia/Kolkata timezone solve accurately."""
    ist = ZoneInfo("Asia/Kolkata")
    w_start = datetime(2026, 10, 9, 9, 0, 0, tzinfo=ist)
    w_end = datetime(2026, 10, 9, 18, 0, 0, tzinfo=ist)
    occ = TimeInterval(
        start=datetime(2026, 10, 9, 12, 0, 0, tzinfo=ist),
        end=datetime(2026, 10, 9, 13, 0, 0, tzinfo=ist),
    )
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[occ], planning_start=w_start, planning_end=w_end)

    assert proposal.is_feasible is True
    assert proposal.sessions[0].start.tzinfo == ist
    assert proposal.sessions[0].start.hour == 9
    assert proposal.sessions[0].end.hour == 11


def test_solve_break_constraint_across_three_sessions(ref_start: datetime, ref_end: datetime):
    """Break constraint is validated between all consecutive session pairs."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=180, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    c_break = ScheduleConstraint(constraint_type=ConstraintType.MIN_BREAK_MINS, parameters={"minutes": 20})
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[c_break])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end, max_session_mins=60)

    assert len(proposal.sessions) == 3
    for i in range(len(proposal.sessions) - 1):
        gap = proposal.sessions[i + 1].start - proposal.sessions[i].end
        assert gap >= timedelta(minutes=20)


def test_solve_unavailable_window_partially_outside_planning_window(ref_start: datetime, ref_end: datetime):
    """Unavailable window starting before planning_start is clipped cleanly to window."""
    early_start = ref_start - timedelta(hours=2)
    cutoff_in_window = ref_start + timedelta(hours=1)
    c = ScheduleConstraint(
        constraint_type=ConstraintType.UNAVAILABLE_WINDOW,
        parameters={"start": early_start.isoformat(), "end": cutoff_in_window.isoformat()},
    )
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[c])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    # First hour of window is blocked, session starts at cutoff_in_window
    assert proposal.allocated_mins == 60
    assert proposal.sessions[0].start == cutoff_in_window


def test_solve_proposal_status_pending_approval(ref_start: datetime, ref_end: datetime):
    """Proposal status is always PENDING_APPROVAL from solver."""
    goal = ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])

    proposal = solve_schedule(intent, occupied_intervals=[], planning_start=ref_start, planning_end=ref_end)

    assert proposal.status == ApprovalStatus.PENDING_APPROVAL
