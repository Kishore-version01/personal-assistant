"""Unit tests for planning domain schemas and contracts (Phase 2.1)."""

from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import json
import pytest
from pydantic import ValidationError

from shared.schemas.planning import (
    ApprovalStatus,
    ConstraintType,
    PriorityLevel,
    ProposedSession,
    ScheduleConstraint,
    ScheduleGoal,
    ScheduleProposal,
    TimeOfDayPreference,
)


# =============================================================================
# 1. ScheduleGoal Tests
# =============================================================================

def test_schedule_goal_valid():
    """Valid ScheduleGoal constructs with exact fields."""
    goal = ScheduleGoal(
        task_name="Maths Study",
        target_duration_mins=480,
        priority=PriorityLevel.HIGH,
        preferred_time_of_day=TimeOfDayPreference.EVENING,
    )
    assert goal.task_name == "Maths Study"
    assert goal.target_duration_mins == 480
    assert goal.priority == PriorityLevel.HIGH
    assert goal.preferred_time_of_day == TimeOfDayPreference.EVENING


def test_schedule_goal_trimmed_task_name():
    """Whitespace around task_name is automatically trimmed."""
    goal = ScheduleGoal(
        task_name="  Physics Revision  ",
        target_duration_mins=120,
        priority=PriorityLevel.MEDIUM,
        preferred_time_of_day=TimeOfDayPreference.MORNING,
    )
    assert goal.task_name == "Physics Revision"


def test_schedule_goal_empty_task_name():
    """Empty task_name is rejected with ValidationError."""
    with pytest.raises(ValidationError, match="task_name must not be empty"):
        ScheduleGoal(
            task_name="",
            target_duration_mins=60,
            priority=PriorityLevel.LOW,
            preferred_time_of_day=TimeOfDayPreference.ANY,
        )


def test_schedule_goal_whitespace_task_name():
    """Whitespace-only task_name is rejected."""
    with pytest.raises(ValidationError, match="task_name must not be empty"):
        ScheduleGoal(
            task_name="    \t \n ",
            target_duration_mins=60,
            priority=PriorityLevel.LOW,
            preferred_time_of_day=TimeOfDayPreference.ANY,
        )


def test_schedule_goal_non_string_task_name():
    """Non-string task_name is rejected."""
    with pytest.raises(ValidationError):
        ScheduleGoal(
            task_name=123,  # type: ignore
            target_duration_mins=60,
            priority=PriorityLevel.LOW,
            preferred_time_of_day=TimeOfDayPreference.ANY,
        )


def test_schedule_goal_zero_duration():
    """Zero target_duration_mins is rejected."""
    with pytest.raises(ValidationError, match="greater than 0"):
        ScheduleGoal(
            task_name="Maths",
            target_duration_mins=0,
            priority=PriorityLevel.HIGH,
            preferred_time_of_day=TimeOfDayPreference.EVENING,
        )


def test_schedule_goal_negative_duration():
    """Negative target_duration_mins is rejected."""
    with pytest.raises(ValidationError, match="greater than 0"):
        ScheduleGoal(
            task_name="Maths",
            target_duration_mins=-60,
            priority=PriorityLevel.HIGH,
            preferred_time_of_day=TimeOfDayPreference.EVENING,
        )


def test_schedule_goal_non_int_duration():
    """Float target_duration_mins is rejected (no silent float coercion)."""
    with pytest.raises(ValidationError, match="strict integer"):
        ScheduleGoal(
            task_name="Maths",
            target_duration_mins=45.5,  # type: ignore
            priority=PriorityLevel.HIGH,
            preferred_time_of_day=TimeOfDayPreference.EVENING,
        )


def test_schedule_goal_boolean_duration():
    """Boolean duration is rejected (not treated as 1/0)."""
    with pytest.raises(ValidationError, match="strict integer"):
        ScheduleGoal(
            task_name="Maths",
            target_duration_mins=True,  # type: ignore
            priority=PriorityLevel.HIGH,
            preferred_time_of_day=TimeOfDayPreference.EVENING,
        )


def test_schedule_goal_invalid_priority():
    """Invalid priority enum value is rejected."""
    with pytest.raises(ValidationError):
        ScheduleGoal(
            task_name="Maths",
            target_duration_mins=60,
            priority="URGENT",  # type: ignore
            preferred_time_of_day=TimeOfDayPreference.EVENING,
        )


def test_schedule_goal_invalid_time_of_day():
    """Invalid time of day enum value is rejected."""
    with pytest.raises(ValidationError):
        ScheduleGoal(
            task_name="Maths",
            target_duration_mins=60,
            priority=PriorityLevel.HIGH,
            preferred_time_of_day="MIDNIGHT",  # type: ignore
        )


def test_schedule_goal_frozen_mutation():
    """ScheduleGoal is frozen against accidental field mutations."""
    goal = ScheduleGoal(
        task_name="Maths",
        target_duration_mins=60,
        priority=PriorityLevel.HIGH,
        preferred_time_of_day=TimeOfDayPreference.EVENING,
    )
    with pytest.raises(ValidationError, match="Instance is frozen"):
        goal.task_name = "Chemistry"  # type: ignore


# =============================================================================
# 2. ScheduleConstraint Tests
# =============================================================================

def test_schedule_constraint_valid():
    """Valid ScheduleConstraint instances construct cleanly."""
    c1 = ScheduleConstraint(
        constraint_type=ConstraintType.CUTOFF_TIME,
        parameters={"cutoff": "22:00"},
    )
    assert c1.constraint_type == ConstraintType.CUTOFF_TIME
    assert c1.parameters == {"cutoff": "22:00"}

    c2 = ScheduleConstraint(
        constraint_type=ConstraintType.MIN_BREAK_MINS,
        parameters={"minutes": 15},
    )
    assert c2.constraint_type == ConstraintType.MIN_BREAK_MINS
    assert c2.parameters["minutes"] == 15


def test_schedule_constraint_all_enum_types():
    """All ConstraintType enum members are accepted."""
    for c_type in ConstraintType:
        sc = ScheduleConstraint(constraint_type=c_type, parameters={"val": 1})
        assert sc.constraint_type == c_type


def test_schedule_constraint_missing_type():
    """Missing constraint_type raises ValidationError."""
    with pytest.raises(ValidationError):
        ScheduleConstraint(parameters={"cutoff": "22:00"})  # type: ignore


def test_schedule_constraint_invalid_type():
    """Invalid constraint_type string raises ValidationError."""
    with pytest.raises(ValidationError):
        ScheduleConstraint(constraint_type="NOT_A_CONSTRAINT", parameters={"val": 1})  # type: ignore


def test_schedule_constraint_empty_parameters():
    """Empty parameters dict is rejected."""
    with pytest.raises(ValidationError, match="must not be empty"):
        ScheduleConstraint(
            constraint_type=ConstraintType.MAX_DAILY_MINS,
            parameters={},
        )


def test_schedule_constraint_non_dict_parameters():
    """Non-dictionary parameters are rejected."""
    with pytest.raises(ValidationError, match="must be a dictionary"):
        ScheduleConstraint(
            constraint_type=ConstraintType.MAX_DAILY_MINS,
            parameters="minutes=60",  # type: ignore
        )


def test_schedule_constraint_none_parameters():
    """None parameters are rejected."""
    with pytest.raises(ValidationError):
        ScheduleConstraint(
            constraint_type=ConstraintType.MAX_DAILY_MINS,
            parameters=None,  # type: ignore
        )


def test_schedule_constraint_frozen():
    """ScheduleConstraint cannot be mutated."""
    c = ScheduleConstraint(
        constraint_type=ConstraintType.CUTOFF_TIME,
        parameters={"cutoff": "22:00"},
    )
    with pytest.raises(ValidationError, match="Instance is frozen"):
        c.constraint_type = ConstraintType.HARD_DEADLINE  # type: ignore


# =============================================================================
# 3. ProposedSession Tests
# =============================================================================

def test_proposed_session_valid():
    """Valid ProposedSession constructs with accurate duration."""
    start = datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)
    end = datetime(2026, 10, 9, 11, 30, 0, tzinfo=timezone.utc)
    session = ProposedSession(
        task_name="Study algorithms",
        start=start,
        end=end,
        duration_mins=90,
    )
    assert session.task_name == "Study algorithms"
    assert session.start == start
    assert session.end == end
    assert session.duration_mins == 90


def test_proposed_session_end_before_start():
    """End datetime before start datetime is rejected."""
    start = datetime(2026, 10, 9, 11, 0, 0, tzinfo=timezone.utc)
    end = datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)
    with pytest.raises(ValidationError, match="strictly after start"):
        ProposedSession(
            task_name="Study",
            start=start,
            end=end,
            duration_mins=60,
        )


def test_proposed_session_equal_start_end():
    """Zero-length session (start == end) is rejected with end not strictly after start."""
    now = datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)
    with pytest.raises(ValidationError, match="strictly after start"):
        ProposedSession(
            task_name="Study",
            start=now,
            end=now,
            duration_mins=60,
        )


def test_proposed_session_zero_or_negative_duration():
    """Zero or negative duration_mins is rejected."""
    start = datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)
    end = datetime(2026, 10, 9, 11, 0, 0, tzinfo=timezone.utc)
    with pytest.raises(ValidationError, match="greater than 0"):
        ProposedSession(
            task_name="Study",
            start=start,
            end=end,
            duration_mins=0,
        )
    with pytest.raises(ValidationError, match="greater than 0"):
        ProposedSession(
            task_name="Study",
            start=start,
            end=end,
            duration_mins=-60,
        )


def test_proposed_session_duration_mismatch():
    """Mismatched duration_mins vs actual time difference is rejected."""
    start = datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)
    end = datetime(2026, 10, 9, 11, 0, 0, tzinfo=timezone.utc)
    with pytest.raises(ValidationError, match="does not match actual duration"):
        ProposedSession(
            task_name="Study",
            start=start,
            end=end,
            duration_mins=30,  # actual is 60 mins
        )


def test_proposed_session_empty_task_name():
    """Empty or whitespace task name is rejected."""
    start = datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)
    end = datetime(2026, 10, 9, 11, 0, 0, tzinfo=timezone.utc)
    with pytest.raises(ValidationError, match="task_name must not be empty"):
        ProposedSession(
            task_name="",
            start=start,
            end=end,
            duration_mins=60,
        )
    with pytest.raises(ValidationError, match="task_name must not be empty"):
        ProposedSession(
            task_name="   ",
            start=start,
            end=end,
            duration_mins=60,
        )


def test_proposed_session_naive_start_rejected():
    """Naive start datetime is rejected (timezone awareness required)."""
    start_naive = datetime(2026, 10, 9, 10, 0, 0)
    end_aware = datetime(2026, 10, 9, 11, 0, 0, tzinfo=timezone.utc)
    with pytest.raises(ValidationError, match="timezone-aware"):
        ProposedSession(
            task_name="Study",
            start=start_naive,
            end=end_aware,
            duration_mins=60,
        )


def test_proposed_session_naive_end_rejected():
    """Naive end datetime is rejected."""
    start_aware = datetime(2026, 10, 9, 10, 0, 0, tzinfo=timezone.utc)
    end_naive = datetime(2026, 10, 9, 11, 0, 0)
    with pytest.raises(ValidationError, match="timezone-aware"):
        ProposedSession(
            task_name="Study",
            start=start_aware,
            end=end_naive,
            duration_mins=60,
        )


def test_proposed_session_timezone_preservation():
    """Original timezone offset is preserved on session."""
    ist = ZoneInfo("Asia/Kolkata")
    start = datetime(2026, 10, 9, 14, 0, 0, tzinfo=ist)
    end = datetime(2026, 10, 9, 15, 30, 0, tzinfo=ist)
    session = ProposedSession(
        task_name="Gym",
        start=start,
        end=end,
        duration_mins=90,
    )
    assert session.start.tzinfo == ist
    assert session.end.tzinfo == ist
    assert session.start.hour == 14
    assert session.end.hour == 15


# =============================================================================
# 4. ScheduleProposal Tests
# =============================================================================

def test_schedule_proposal_valid():
    """Valid proposal with consistent sessions and allocated minutes."""
    tz = timezone.utc
    s1 = ProposedSession(
        task_name="Maths",
        start=datetime(2026, 10, 9, 9, 0, 0, tzinfo=tz),
        end=datetime(2026, 10, 9, 10, 0, 0, tzinfo=tz),
        duration_mins=60,
    )
    s2 = ProposedSession(
        task_name="Physics",
        start=datetime(2026, 10, 9, 11, 0, 0, tzinfo=tz),
        end=datetime(2026, 10, 9, 12, 30, 0, tzinfo=tz),
        duration_mins=90,
    )

    proposal = ScheduleProposal(
        sessions=[s1, s2],
        allocated_mins=150,
        target_mins=150,
        is_feasible=True,
        warnings=["Packed schedule with short breaks."],
        explanation="Scheduled Maths and Physics in available morning slots.",
        status=ApprovalStatus.PENDING_APPROVAL,
    )

    assert len(proposal.sessions) == 2
    assert proposal.allocated_mins == 150
    assert proposal.target_mins == 150
    assert proposal.is_feasible is True
    assert proposal.status == ApprovalStatus.PENDING_APPROVAL
    assert len(proposal.warnings) == 1
    assert proposal.explanation.startswith("Scheduled Maths")


def test_schedule_proposal_empty_sessions_infeasible():
    """Empty sessions list is valid (e.g. for infeasible proposal)."""
    proposal = ScheduleProposal(
        sessions=[],
        allocated_mins=0,
        target_mins=120,
        is_feasible=False,
        warnings=["No available free slots meeting break constraints."],
    )
    assert proposal.sessions == []
    assert proposal.allocated_mins == 0
    assert proposal.is_feasible is False
    assert proposal.warnings == ["No available free slots meeting break constraints."]
    assert proposal.explanation == ""
    assert proposal.status == ApprovalStatus.PENDING_APPROVAL


def test_schedule_proposal_invalid_target_zero():
    """Zero target_mins is rejected."""
    with pytest.raises(ValidationError, match="greater than 0"):
        ScheduleProposal(
            sessions=[],
            allocated_mins=0,
            target_mins=0,
            is_feasible=False,
        )


def test_schedule_proposal_invalid_target_negative():
    """Negative target_mins is rejected."""
    with pytest.raises(ValidationError, match="greater than 0"):
        ScheduleProposal(
            sessions=[],
            allocated_mins=0,
            target_mins=-60,
            is_feasible=False,
        )


def test_schedule_proposal_negative_allocated():
    """Negative allocated_mins is rejected."""
    with pytest.raises(ValidationError, match=">= 0"):
        ScheduleProposal(
            sessions=[],
            allocated_mins=-10,
            target_mins=60,
            is_feasible=False,
        )


def test_schedule_proposal_allocated_mismatch():
    """allocated_mins must equal sum of session durations."""
    tz = timezone.utc
    s = ProposedSession(
        task_name="Maths",
        start=datetime(2026, 10, 9, 9, 0, 0, tzinfo=tz),
        end=datetime(2026, 10, 9, 10, 0, 0, tzinfo=tz),
        duration_mins=60,
    )
    with pytest.raises(ValidationError, match="allocated_mins .* must equal sum of session durations"):
        ScheduleProposal(
            sessions=[s],
            allocated_mins=120,  # mismatch!
            target_mins=120,
            is_feasible=True,
        )


def test_schedule_proposal_defaults():
    """Defaults for warnings, explanation, and status apply correctly."""
    proposal = ScheduleProposal(
        sessions=[],
        allocated_mins=0,
        target_mins=60,
        is_feasible=False,
    )
    assert proposal.warnings == []
    assert proposal.explanation == ""
    assert proposal.status == ApprovalStatus.PENDING_APPROVAL


def test_schedule_proposal_approved_status():
    """ApprovalStatus.APPROVED is accepted."""
    proposal = ScheduleProposal(
        sessions=[],
        allocated_mins=0,
        target_mins=60,
        is_feasible=False,
        status=ApprovalStatus.APPROVED,
    )
    assert proposal.status == ApprovalStatus.APPROVED


def test_schedule_proposal_rejected_status():
    """ApprovalStatus.REJECTED is accepted."""
    proposal = ScheduleProposal(
        sessions=[],
        allocated_mins=0,
        target_mins=60,
        is_feasible=False,
        status=ApprovalStatus.REJECTED,
    )
    assert proposal.status == ApprovalStatus.REJECTED


def test_schedule_proposal_execute_status_rejected():
    """'EXECUTE' status is rejected as an invalid approval status."""
    with pytest.raises(ValidationError):
        ScheduleProposal(
            sessions=[],
            allocated_mins=0,
            target_mins=60,
            is_feasible=False,
            status="EXECUTE",  # type: ignore
        )


# =============================================================================
# 5. Serialization Tests
# =============================================================================

def test_round_trip_schedule_goal():
    """ScheduleGoal serializes to dict/JSON and reconstructs losslessly."""
    original = ScheduleGoal(
        task_name="Operating Systems",
        target_duration_mins=360,
        priority=PriorityLevel.HIGH,
        preferred_time_of_day=TimeOfDayPreference.AFTERNOON,
    )
    dumped_json = original.model_dump_json()
    loaded = ScheduleGoal.model_validate_json(dumped_json)
    assert loaded == original
    assert loaded.priority == PriorityLevel.HIGH
    assert loaded.preferred_time_of_day == TimeOfDayPreference.AFTERNOON


def test_round_trip_schedule_constraint():
    """ScheduleConstraint serializes to dict/JSON and reconstructs losslessly."""
    original = ScheduleConstraint(
        constraint_type=ConstraintType.CUTOFF_TIME,
        parameters={"cutoff": "21:30"},
    )
    dumped_json = original.model_dump_json()
    loaded = ScheduleConstraint.model_validate_json(dumped_json)
    assert loaded == original
    assert loaded.constraint_type == ConstraintType.CUTOFF_TIME
    assert loaded.parameters == {"cutoff": "21:30"}


def test_round_trip_proposed_session():
    """ProposedSession serializes to JSON and reconstructs timezone-aware."""
    start = datetime(2026, 10, 10, 14, 0, 0, tzinfo=timezone.utc)
    end = datetime(2026, 10, 10, 15, 30, 0, tzinfo=timezone.utc)
    original = ProposedSession(
        task_name="Algorithms Lab",
        start=start,
        end=end,
        duration_mins=90,
    )
    dumped_json = original.model_dump_json()
    loaded = ProposedSession.model_validate_json(dumped_json)
    assert loaded == original
    assert loaded.start == start
    assert loaded.end == end
    assert loaded.start.tzinfo is not None


def test_round_trip_schedule_proposal():
    """Complete ScheduleProposal round-trips via JSON losslessly."""
    tz = timezone.utc
    s1 = ProposedSession(
        task_name="OS",
        start=datetime(2026, 10, 10, 9, 0, 0, tzinfo=tz),
        end=datetime(2026, 10, 10, 10, 30, 0, tzinfo=tz),
        duration_mins=90,
    )
    original = ScheduleProposal(
        sessions=[s1],
        allocated_mins=90,
        target_mins=90,
        is_feasible=True,
        warnings=["Single session."],
        explanation="Scheduled in morning window.",
        status=ApprovalStatus.APPROVED,
    )

    dumped_json = original.model_dump_json()
    loaded = ScheduleProposal.model_validate_json(dumped_json)

    assert loaded == original
    assert len(loaded.sessions) == 1
    assert loaded.sessions[0].task_name == "OS"
    assert loaded.status == ApprovalStatus.APPROVED


def test_enum_serialization_values():
    """Enums serialize as clean string representations."""
    goal = ScheduleGoal(
        task_name="Gym",
        target_duration_mins=60,
        priority=PriorityLevel.LOW,
        preferred_time_of_day=TimeOfDayPreference.ANY,
    )
    dumped = goal.model_dump()
    assert dumped["priority"] == "LOW"
    assert dumped["preferred_time_of_day"] == "ANY"


def test_case_insensitive_enum_parsing():
    """Enums parse case-insensitively from input strings."""
    goal = ScheduleGoal(
        task_name="Gym",
        target_duration_mins=60,
        priority="low",  # type: ignore
        preferred_time_of_day="morning",  # type: ignore
    )
    assert goal.priority == PriorityLevel.LOW
    assert goal.preferred_time_of_day == TimeOfDayPreference.MORNING
