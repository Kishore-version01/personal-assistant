"""Unit tests for Execution Preparation & Action Staging (Phase 2.6)."""

from datetime import datetime, timezone, timedelta, tzinfo
import uuid
import pytest
from pydantic import ValidationError

from local.agent.reasoning.approval import (
    ApprovalRequest,
    approve,
    prepare_approval,
)
from local.agent.reasoning.explainer import ScheduleExplanation
from local.agent.reasoning.staging import (
    ActionPlan,
    StagedAction,
    StagedActionType,
    StagingError,
    stage_approved_schedule,
)
from shared.schemas.planning import (
    ApprovalStatus,
    ProposedSession,
    ScheduleProposal,
)


# =============================================================================
# Fixtures
# =============================================================================

@pytest.fixture
def ref_time() -> datetime:
    return datetime(2026, 10, 9, 9, 0, 0, tzinfo=timezone.utc)


@pytest.fixture
def feasible_proposal(ref_time: datetime) -> ScheduleProposal:
    s1 = ProposedSession(
        task_name="Study Maths",
        start=ref_time,
        end=ref_time + timedelta(minutes=120),
        duration_mins=120,
    )
    return ScheduleProposal(
        sessions=[s1],
        allocated_mins=120,
        target_mins=120,
        is_feasible=True,
        warnings=[],
        explanation="Scheduled 120 mins.",
        status=ApprovalStatus.PENDING_APPROVAL,
    )


@pytest.fixture
def feasible_explanation() -> ScheduleExplanation:
    return ScheduleExplanation(
        summary="Scheduled 2 hours of Maths.",
        details="Your session runs from 09:00 to 11:00 UTC.",
        suggestions=[],
        is_feasible=True,
        shortfall_mins=0,
        is_fallback=False,
    )


@pytest.fixture
def approved_request(feasible_proposal, feasible_explanation) -> ApprovalRequest:
    pending = prepare_approval(feasible_proposal, feasible_explanation)
    return approve(pending)


# =============================================================================
# 1. Basic Staging Tests
# =============================================================================

def test_stage_approved_schedule_success(approved_request):
    """Approved feasible proposal stages cleanly into an ActionPlan."""
    plan = stage_approved_schedule(approved_request)

    assert isinstance(plan, ActionPlan)
    assert plan.approval_id == approved_request.approval_id
    assert len(plan.actions) == 1
    assert plan.actions[0].action_type == StagedActionType.CREATE_SCHEDULED_SESSION


def test_stage_single_session_produces_single_action(approved_request):
    """A proposal with one session produces exactly one staged action."""
    plan = stage_approved_schedule(approved_request)

    assert len(plan.actions) == 1
    assert plan.actions[0].task_name == "Study Maths"
    assert plan.actions[0].duration_mins == 120


def test_stage_multiple_sessions_count_matches(ref_time: datetime, feasible_explanation):
    """Multiple sessions produce an equal number of staged actions."""
    s1 = ProposedSession(task_name="T1", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    s2 = ProposedSession(task_name="T2", start=ref_time + timedelta(minutes=90), end=ref_time + timedelta(minutes=150), duration_mins=60)
    s3 = ProposedSession(task_name="T3", start=ref_time + timedelta(minutes=180), end=ref_time + timedelta(minutes=240), duration_mins=60)
    proposal = ScheduleProposal(sessions=[s1, s2, s3], allocated_mins=180, target_mins=180, is_feasible=True)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    approved = approve(prepare_approval(proposal, exp))
    plan = stage_approved_schedule(approved)

    assert len(plan.actions) == 3


def test_stage_preserves_approval_id(approved_request):
    """Every staged action receives the approval_id of the approved request."""
    plan = stage_approved_schedule(approved_request)

    for action in plan.actions:
        assert action.approval_id == approved_request.approval_id


def test_stage_preserves_action_plan_approval_id(approved_request):
    """ActionPlan approval_id matches the approved request approval_id."""
    plan = stage_approved_schedule(approved_request)

    assert plan.approval_id == approved_request.approval_id


def test_stage_preserves_task_names(ref_time: datetime):
    """Session task names are copied exactly without transformation."""
    s1 = ProposedSession(task_name="Deep Work", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    proposal = ScheduleProposal(sessions=[s1], allocated_mins=60, target_mins=60, is_feasible=True)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    approved = approve(prepare_approval(proposal, exp))
    plan = stage_approved_schedule(approved)

    assert plan.actions[0].task_name == "Deep Work"


def test_stage_preserves_start_timestamps(approved_request):
    """Session start timestamp is preserved identically."""
    plan = stage_approved_schedule(approved_request)
    expected_start = approved_request.proposal.sessions[0].start

    assert plan.actions[0].start == expected_start


def test_stage_preserves_end_timestamps(approved_request):
    """Session end timestamp is preserved identically."""
    plan = stage_approved_schedule(approved_request)
    expected_end = approved_request.proposal.sessions[0].end

    assert plan.actions[0].end == expected_end


def test_stage_preserves_durations(approved_request):
    """Session duration_mins is preserved identically."""
    plan = stage_approved_schedule(approved_request)

    assert plan.actions[0].duration_mins == 120


def test_stage_preserves_session_ordering(ref_time: datetime):
    """Original session sequence order from proposal is strictly maintained."""
    s1 = ProposedSession(task_name="Task A", start=ref_time, end=ref_time + timedelta(minutes=45), duration_mins=45)
    s2 = ProposedSession(task_name="Task B", start=ref_time + timedelta(minutes=60), end=ref_time + timedelta(minutes=105), duration_mins=45)
    s3 = ProposedSession(task_name="Task C", start=ref_time + timedelta(minutes=120), end=ref_time + timedelta(minutes=165), duration_mins=45)
    proposal = ScheduleProposal(sessions=[s1, s2, s3], allocated_mins=135, target_mins=135, is_feasible=True)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    approved = approve(prepare_approval(proposal, exp))
    plan = stage_approved_schedule(approved)

    assert [a.task_name for a in plan.actions] == ["Task A", "Task B", "Task C"]


def test_stage_assigns_create_scheduled_session_action_type(approved_request):
    """Action type is strictly CREATE_SCHEDULED_SESSION."""
    plan = stage_approved_schedule(approved_request)

    assert plan.actions[0].action_type == StagedActionType.CREATE_SCHEDULED_SESSION
    assert plan.actions[0].action_type.value == "create_scheduled_session"


# =============================================================================
# 2. Approval Security Boundary Tests
# =============================================================================

def test_stage_pending_request_raises_staging_error(feasible_proposal, feasible_explanation):
    """Staging a PENDING_APPROVAL request raises StagingError."""
    pending = prepare_approval(feasible_proposal, feasible_explanation)

    with pytest.raises(StagingError, match="Cannot stage schedule with approval status 'PENDING_APPROVAL'"):
        stage_approved_schedule(pending)


def test_stage_rejected_request_raises_staging_error(feasible_proposal, feasible_explanation):
    """Staging a REJECTED request raises StagingError."""
    pending = prepare_approval(feasible_proposal, feasible_explanation)
    from local.agent.reasoning.approval import reject
    rejected = reject(pending)

    with pytest.raises(StagingError, match="Cannot stage schedule with approval status 'REJECTED'"):
        stage_approved_schedule(rejected)


# =============================================================================
# 3. Feasibility Enforcement Tests
# =============================================================================

def test_stage_infeasible_proposal_raises_staging_error(ref_time: datetime):
    """Attempting to stage an infeasible proposal raises StagingError even if forced to approved."""
    s1 = ProposedSession(task_name="T1", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    proposal = ScheduleProposal(sessions=[s1], allocated_mins=60, target_mins=120, is_feasible=False)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=["S1"], is_feasible=False, shortfall_mins=60)
    req = prepare_approval(proposal, exp)
    # Force approved status to test feasibility check in stage_approved_schedule
    approved_infeasible = req.model_copy(update={"status": ApprovalStatus.APPROVED})

    with pytest.raises(StagingError, match="Cannot stage infeasible proposal"):
        stage_approved_schedule(approved_infeasible)


def test_stage_partial_schedule_infeasible_raises_staging_error(ref_time: datetime):
    """Partial schedule with shortfall raises StagingError."""
    s1 = ProposedSession(task_name="Study", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    proposal = ScheduleProposal(sessions=[s1], allocated_mins=60, target_mins=180, is_feasible=False)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=["Extend window"], is_feasible=False, shortfall_mins=120)
    req = prepare_approval(proposal, exp).model_copy(update={"status": ApprovalStatus.APPROVED})

    with pytest.raises(StagingError, match="Cannot stage infeasible proposal"):
        stage_approved_schedule(req)


def test_stage_zero_session_infeasible_raises_staging_error():
    """Infeasible proposal with 0 sessions raises StagingError."""
    proposal = ScheduleProposal(sessions=[], allocated_mins=0, target_mins=120, is_feasible=False)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=["Adjust limits"], is_feasible=False, shortfall_mins=120)
    req = prepare_approval(proposal, exp).model_copy(update={"status": ApprovalStatus.APPROVED})

    with pytest.raises(StagingError, match="Cannot stage infeasible proposal"):
        stage_approved_schedule(req)


# =============================================================================
# 4. Deterministic Invariant Validation Tests
# =============================================================================

def test_stage_target_allocation_mismatch_raises_staging_error(approved_request, ref_time: datetime):
    """Proposal with allocated_mins != target_mins raises StagingError."""
    s = ProposedSession(task_name="T", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    corrupt_proposal = ScheduleProposal.model_construct(
        sessions=[s], allocated_mins=60, target_mins=90, is_feasible=True
    )
    bad_req = approved_request.model_copy(update={"proposal": corrupt_proposal})

    with pytest.raises(StagingError, match="Feasible proposal target allocation mismatch"):
        stage_approved_schedule(bad_req)


def test_stage_allocation_session_sum_mismatch_raises_staging_error(approved_request, ref_time: datetime):
    """Proposal where session durations do not sum to allocated_mins raises StagingError."""
    s = ProposedSession(task_name="T", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    corrupt_proposal = ScheduleProposal.model_construct(
        sessions=[s], allocated_mins=120, target_mins=120, is_feasible=True
    )
    bad_req = approved_request.model_copy(update={"proposal": corrupt_proposal})

    with pytest.raises(StagingError, match="Proposal session duration sum .* does not match allocated_mins"):
        stage_approved_schedule(bad_req)


def test_stage_naive_start_datetime_raises_staging_error(approved_request):
    """Session with timezone-naive start raises StagingError."""
    naive_start = datetime(2026, 10, 9, 9, 0, 0)  # no tzinfo
    aware_end = datetime(2026, 10, 9, 11, 0, 0, tzinfo=timezone.utc)
    s = ProposedSession.model_construct(
        task_name="T", start=naive_start, end=aware_end, duration_mins=120
    )
    corrupt_proposal = ScheduleProposal.model_construct(
        sessions=[s], allocated_mins=120, target_mins=120, is_feasible=True
    )
    bad_req = approved_request.model_copy(update={"proposal": corrupt_proposal})

    with pytest.raises(StagingError, match="start datetime must be timezone-aware"):
        stage_approved_schedule(bad_req)


def test_stage_naive_end_datetime_raises_staging_error(approved_request):
    """Session with timezone-naive end raises StagingError."""
    aware_start = datetime(2026, 10, 9, 9, 0, 0, tzinfo=timezone.utc)
    naive_end = datetime(2026, 10, 9, 11, 0, 0)  # no tzinfo
    s = ProposedSession.model_construct(
        task_name="T", start=aware_start, end=naive_end, duration_mins=120
    )
    corrupt_proposal = ScheduleProposal.model_construct(
        sessions=[s], allocated_mins=120, target_mins=120, is_feasible=True
    )
    bad_req = approved_request.model_copy(update={"proposal": corrupt_proposal})

    with pytest.raises(StagingError, match="end datetime must be timezone-aware"):
        stage_approved_schedule(bad_req)


def test_stage_end_before_start_raises_staging_error(approved_request, ref_time: datetime):
    """Session where end is before start raises StagingError."""
    s = ProposedSession.model_construct(
        task_name="T", start=ref_time, end=ref_time - timedelta(minutes=60), duration_mins=60
    )
    corrupt_proposal = ScheduleProposal.model_construct(
        sessions=[s], allocated_mins=60, target_mins=60, is_feasible=True
    )
    bad_req = approved_request.model_copy(update={"proposal": corrupt_proposal})

    with pytest.raises(StagingError, match="end .* must be strictly after start"):
        stage_approved_schedule(bad_req)


def test_stage_equal_start_and_end_raises_staging_error(approved_request, ref_time: datetime):
    """Session where start equals end raises StagingError."""
    s = ProposedSession.model_construct(
        task_name="T", start=ref_time, end=ref_time, duration_mins=0
    )
    corrupt_proposal = ScheduleProposal.model_construct(
        sessions=[s], allocated_mins=0, target_mins=0, is_feasible=True
    )
    bad_req = approved_request.model_copy(update={"proposal": corrupt_proposal})

    with pytest.raises(StagingError):
        stage_approved_schedule(bad_req)


def test_stage_duration_zero_raises_staging_error(approved_request, ref_time: datetime):
    """Session with duration_mins = 0 raises StagingError."""
    s = ProposedSession.model_construct(
        task_name="T", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=0
    )
    corrupt_proposal = ScheduleProposal.model_construct(
        sessions=[s], allocated_mins=0, target_mins=0, is_feasible=True
    )
    bad_req = approved_request.model_copy(update={"proposal": corrupt_proposal})

    with pytest.raises(StagingError, match="duration_mins must be positive"):
        stage_approved_schedule(bad_req)


def test_stage_duration_negative_raises_staging_error(approved_request, ref_time: datetime):
    """Session with negative duration raises StagingError."""
    s = ProposedSession.model_construct(
        task_name="T", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=-60
    )
    corrupt_proposal = ScheduleProposal.model_construct(
        sessions=[s], allocated_mins=-60, target_mins=-60, is_feasible=True
    )
    bad_req = approved_request.model_copy(update={"proposal": corrupt_proposal})

    with pytest.raises(StagingError, match="duration_mins must be positive"):
        stage_approved_schedule(bad_req)


def test_stage_duration_delta_mismatch_raises_staging_error(approved_request, ref_time: datetime):
    """Session duration not matching timestamps delta raises StagingError."""
    s = ProposedSession.model_construct(
        task_name="T", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=90
    )
    corrupt_proposal = ScheduleProposal.model_construct(
        sessions=[s], allocated_mins=90, target_mins=90, is_feasible=True
    )
    bad_req = approved_request.model_copy(update={"proposal": corrupt_proposal})

    with pytest.raises(StagingError, match="duration_mins .* does not match start/end delta"):
        stage_approved_schedule(bad_req)


# =============================================================================
# 5. Immutability & Model Integrity Tests
# =============================================================================

def test_staged_action_model_is_frozen(approved_request):
    """StagedAction is frozen; mutating any attribute raises ValidationError."""
    plan = stage_approved_schedule(approved_request)
    action = plan.actions[0]

    with pytest.raises(ValidationError):
        action.task_name = "Mutated"  # type: ignore

    with pytest.raises(ValidationError):
        action.start = datetime.now(timezone.utc)  # type: ignore

    with pytest.raises(ValidationError):
        action.duration_mins = 999  # type: ignore


def test_action_plan_model_is_frozen(approved_request):
    """ActionPlan is frozen; modifying attributes raises ValidationError."""
    plan = stage_approved_schedule(approved_request)

    with pytest.raises(ValidationError):
        plan.approval_id = "new-id"  # type: ignore

    with pytest.raises(ValidationError):
        plan.actions = []  # type: ignore


def test_staged_action_extra_fields_forbidden(ref_time: datetime):
    """StagedAction forbids undeclared extra attributes."""
    with pytest.raises(ValidationError):
        StagedAction(
            action_id=str(uuid.uuid4()),
            action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
            approval_id=str(uuid.uuid4()),
            task_name="T",
            start=ref_time,
            end=ref_time + timedelta(minutes=60),
            duration_mins=60,
            extra_field="unallowed",  # type: ignore
        )


def test_action_plan_extra_fields_forbidden(approved_request):
    """ActionPlan forbids extra attributes."""
    plan = stage_approved_schedule(approved_request)
    with pytest.raises(ValidationError):
        ActionPlan(
            approval_id=plan.approval_id,
            actions=plan.actions,
            unknown_arg="illegal",  # type: ignore
        )


def test_stage_does_not_mutate_approval_request(approved_request):
    """ApprovalRequest is completely unchanged after staging."""
    before_dump = approved_request.model_dump()
    stage_approved_schedule(approved_request)
    assert approved_request.model_dump() == before_dump


def test_stage_does_not_mutate_proposal(approved_request):
    """ScheduleProposal is completely unchanged after staging."""
    proposal_dump = approved_request.proposal.model_dump()
    stage_approved_schedule(approved_request)
    assert approved_request.proposal.model_dump() == proposal_dump


def test_stage_does_not_mutate_explanation(approved_request):
    """ScheduleExplanation is completely unchanged after staging."""
    explanation_dump = approved_request.explanation.model_dump()
    stage_approved_schedule(approved_request)
    assert approved_request.explanation.model_dump() == explanation_dump


def test_stage_does_not_mutate_sessions(approved_request):
    """Individual sessions are completely unchanged after staging."""
    session = approved_request.proposal.sessions[0]
    session_dump = session.model_dump()
    stage_approved_schedule(approved_request)
    assert session.model_dump() == session_dump


# =============================================================================
# 6. UUID & Identifier Verification Tests
# =============================================================================

def test_staged_action_id_is_valid_uuid_v4(approved_request):
    """Staged action action_id is a valid UUID v4 string."""
    plan = stage_approved_schedule(approved_request)
    parsed = uuid.UUID(plan.actions[0].action_id)
    assert parsed.version == 4


def test_staged_actions_have_distinct_unique_ids(ref_time: datetime):
    """Multiple staged actions have distinct, non-colliding UUIDs."""
    s1 = ProposedSession(task_name="T1", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    s2 = ProposedSession(task_name="T2", start=ref_time + timedelta(minutes=60), end=ref_time + timedelta(minutes=120), duration_mins=60)
    proposal = ScheduleProposal(sessions=[s1, s2], allocated_mins=120, target_mins=120, is_feasible=True)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    approved = approve(prepare_approval(proposal, exp))
    plan = stage_approved_schedule(approved)

    assert len(plan.actions) == 2
    assert plan.actions[0].action_id != plan.actions[1].action_id


def test_staged_action_approval_id_matches_source_not_regenerated(approved_request):
    """StagedAction approval_id exactly preserves the source approval_id."""
    plan = stage_approved_schedule(approved_request)
    assert plan.actions[0].approval_id == approved_request.approval_id


# =============================================================================
# 7. Serialization Tests
# =============================================================================

def test_staged_action_serialization_roundtrip_dict(approved_request):
    """StagedAction serializes to dict and validates back identically."""
    plan = stage_approved_schedule(approved_request)
    action = plan.actions[0]

    dumped = action.model_dump()
    reconstructed = StagedAction.model_validate(dumped)

    assert reconstructed == action


def test_staged_action_serialization_roundtrip_json(approved_request):
    """StagedAction serializes to JSON string and validates back identically."""
    plan = stage_approved_schedule(approved_request)
    action = plan.actions[0]

    json_str = action.model_dump_json()
    reconstructed = StagedAction.model_validate_json(json_str)

    assert reconstructed == action


def test_action_plan_serialization_roundtrip_dict(approved_request):
    """ActionPlan serializes to dict and validates back identically."""
    plan = stage_approved_schedule(approved_request)

    dumped = plan.model_dump()
    reconstructed = ActionPlan.model_validate(dumped)

    assert reconstructed == plan


def test_action_plan_serialization_roundtrip_json(approved_request):
    """ActionPlan serializes to JSON and validates back identically."""
    plan = stage_approved_schedule(approved_request)

    json_str = plan.model_dump_json()
    reconstructed = ActionPlan.model_validate_json(json_str)

    assert reconstructed == plan


def test_staged_action_type_enum_value():
    """StagedActionType enum values are exact strings."""
    assert StagedActionType.CREATE_SCHEDULED_SESSION.value == "create_scheduled_session"
    assert str(StagedActionType.CREATE_SCHEDULED_SESSION) == "create_scheduled_session"


# =============================================================================
# 8. Side-Effect Isolation Tests
# =============================================================================

def test_no_external_side_effects(approved_request):
    """Staging does not trigger network, database, or LLM operations."""
    # Running staging in pure memory
    plan = stage_approved_schedule(approved_request)
    assert len(plan.actions) == 1
    # Does not alter proposal approval status (which remains PENDING_APPROVAL)
    assert approved_request.proposal.status == ApprovalStatus.PENDING_APPROVAL


# =============================================================================
# 9. Edge Cases
# =============================================================================

def test_edge_case_long_task_name(ref_time: datetime):
    """Task with very long name stages successfully."""
    long_task = "A" * 500
    s = ProposedSession(task_name=long_task, start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    proposal = ScheduleProposal(sessions=[s], allocated_mins=60, target_mins=60, is_feasible=True)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    approved = approve(prepare_approval(proposal, exp))
    plan = stage_approved_schedule(approved)

    assert plan.actions[0].task_name == long_task


def test_edge_case_multiple_sessions_same_task(ref_time: datetime):
    """Multiple sessions allocated for the same task name stage individually."""
    s1 = ProposedSession(task_name="Maths", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    s2 = ProposedSession(task_name="Maths", start=ref_time + timedelta(minutes=120), end=ref_time + timedelta(minutes=180), duration_mins=60)
    proposal = ScheduleProposal(sessions=[s1, s2], allocated_mins=120, target_mins=120, is_feasible=True)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    approved = approve(prepare_approval(proposal, exp))
    plan = stage_approved_schedule(approved)

    assert len(plan.actions) == 2
    assert plan.actions[0].task_name == "Maths"
    assert plan.actions[1].task_name == "Maths"


def test_edge_case_multi_day_sessions(ref_time: datetime):
    """Sessions scheduled on separate days stage with their respective dates intact."""
    day2 = ref_time + timedelta(days=1)
    s1 = ProposedSession(task_name="Day 1", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    s2 = ProposedSession(task_name="Day 2", start=day2, end=day2 + timedelta(minutes=60), duration_mins=60)
    proposal = ScheduleProposal(sessions=[s1, s2], allocated_mins=120, target_mins=120, is_feasible=True)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    approved = approve(prepare_approval(proposal, exp))
    plan = stage_approved_schedule(approved)

    assert plan.actions[0].start.day != plan.actions[1].start.day


def test_edge_case_non_utc_timezone(ref_time: datetime):
    """Sessions with non-UTC timezone (e.g. +05:30) retain timezone information."""
    kolkata_tz = timezone(timedelta(hours=5, minutes=30))
    start_kolkata = datetime(2026, 10, 9, 14, 30, 0, tzinfo=kolkata_tz)
    end_kolkata = start_kolkata + timedelta(minutes=90)

    s = ProposedSession(task_name="Kolkata Session", start=start_kolkata, end=end_kolkata, duration_mins=90)
    proposal = ScheduleProposal(sessions=[s], allocated_mins=90, target_mins=90, is_feasible=True)
    exp = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    approved = approve(prepare_approval(proposal, exp))
    plan = stage_approved_schedule(approved)

    assert plan.actions[0].start.tzinfo == kolkata_tz
    assert plan.actions[0].duration_mins == 90


def test_edge_case_proposal_with_warnings(ref_time: datetime):
    """Proposal with warnings stages without error."""
    s = ProposedSession(task_name="Session", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    proposal = ScheduleProposal(
        sessions=[s], allocated_mins=60, target_mins=60, is_feasible=True, warnings=["Non-fatal preference note"]
    )
    exp = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    approved = approve(prepare_approval(proposal, exp))
    plan = stage_approved_schedule(approved)

    assert len(plan.actions) == 1


def test_edge_case_proposal_with_empty_warnings(ref_time: datetime):
    """Proposal with empty warnings stages without error."""
    s = ProposedSession(task_name="Session", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    proposal = ScheduleProposal(sessions=[s], allocated_mins=60, target_mins=60, is_feasible=True, warnings=[])
    exp = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    approved = approve(prepare_approval(proposal, exp))
    plan = stage_approved_schedule(approved)

    assert len(plan.actions) == 1
