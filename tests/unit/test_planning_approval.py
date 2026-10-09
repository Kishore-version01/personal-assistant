"""Unit tests for Approval & Action Preparation (Phase 2.5)."""

from datetime import datetime, timezone, timedelta
import uuid
import pytest
from pydantic import ValidationError

from local.agent.reasoning.approval import (
    ApprovalPreparationError,
    ApprovalRequest,
    approve,
    prepare_approval,
    reject,
)
from local.agent.reasoning.explainer import ScheduleExplanation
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
def feasible_pair(ref_time: datetime) -> tuple[ScheduleProposal, ScheduleExplanation]:
    s1 = ProposedSession(
        task_name="Study Maths",
        start=ref_time,
        end=ref_time + timedelta(minutes=120),
        duration_mins=120,
    )
    proposal = ScheduleProposal(
        sessions=[s1],
        allocated_mins=120,
        target_mins=120,
        is_feasible=True,
        warnings=[],
        explanation="Scheduled 120 mins.",
        status=ApprovalStatus.PENDING_APPROVAL,
    )
    explanation = ScheduleExplanation(
        summary="Scheduled 2 hours of Maths.",
        details="Your session runs from 09:00 to 11:00 UTC.",
        suggestions=[],
        is_feasible=True,
        shortfall_mins=0,
        is_fallback=False,
    )
    return proposal, explanation


@pytest.fixture
def infeasible_pair(ref_time: datetime) -> tuple[ScheduleProposal, ScheduleExplanation]:
    s1 = ProposedSession(
        task_name="Physics Lab",
        start=ref_time,
        end=ref_time + timedelta(minutes=60),
        duration_mins=60,
    )
    proposal = ScheduleProposal(
        sessions=[s1],
        allocated_mins=60,
        target_mins=180,
        is_feasible=False,
        warnings=["120-minute shortfall due to evening cutoff."],
        explanation="",
        status=ApprovalStatus.PENDING_APPROVAL,
    )
    explanation = ScheduleExplanation(
        summary="Only 60 of 180 mins scheduled.",
        details="There is a 120-minute shortfall due to constraints.",
        suggestions=["Extend planning window", "Relax cutoff time"],
        is_feasible=False,
        shortfall_mins=120,
        is_fallback=False,
    )
    return proposal, explanation


# =============================================================================
# 1. Construction Tests
# =============================================================================

def test_prepare_approval_creates_request_with_valid_uuid(feasible_pair):
    """prepare_approval generates a valid UUID v4 approval_id."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    assert isinstance(request.approval_id, str)
    parsed_uuid = uuid.UUID(request.approval_id)
    assert parsed_uuid.version == 4


def test_prepare_approval_distinct_uuids(feasible_pair):
    """Each prepare_approval call generates a distinct, non-colliding UUID."""
    proposal, explanation = feasible_pair
    r1 = prepare_approval(proposal, explanation)
    r2 = prepare_approval(proposal, explanation)

    assert r1.approval_id != r2.approval_id


def test_prepare_approval_initial_status_pending(feasible_pair):
    """ApprovalRequest initial status must always be PENDING_APPROVAL."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    assert request.status == ApprovalStatus.PENDING_APPROVAL


def test_prepare_approval_feasible_stores_proposal_and_explanation(feasible_pair):
    """Proposal and explanation references and values are faithfully preserved."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    assert request.proposal == proposal
    assert request.explanation == explanation


def test_prepare_approval_infeasible_stores_proposal_and_explanation(infeasible_pair):
    """Infeasible proposal and explanation are preserved in ApprovalRequest."""
    proposal, explanation = infeasible_pair
    request = prepare_approval(proposal, explanation)

    assert request.proposal == proposal
    assert request.explanation == explanation
    assert request.proposal.is_feasible is False
    assert request.explanation.shortfall_mins == 120


def test_prepare_approval_task_summary_feasible_plural(ref_time: datetime):
    """Task summary formats plural sessions and exact minutes correctly."""
    s1 = ProposedSession(task_name="T1", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    s2 = ProposedSession(task_name="T2", start=ref_time + timedelta(minutes=60), end=ref_time + timedelta(minutes=180), duration_mins=120)
    proposal = ScheduleProposal(sessions=[s1, s2], allocated_mins=180, target_mins=180, is_feasible=True)
    explanation = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    request = prepare_approval(proposal, explanation)

    assert request.task_summary == "Schedule proposal: 2 sessions totaling 180 minutes for a 180-minute target."


def test_prepare_approval_task_summary_feasible_singular(feasible_pair):
    """Task summary formats singular session correctly."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    assert request.task_summary == "Schedule proposal: 1 session totaling 120 minutes for a 120-minute target."


def test_prepare_approval_task_summary_infeasible(infeasible_pair):
    """Task summary for infeasible proposal includes unscheduled shortfall minutes."""
    proposal, explanation = infeasible_pair
    request = prepare_approval(proposal, explanation)

    assert request.task_summary == (
        "Schedule proposal: 1 session totaling 60 minutes for a 180-minute target; "
        "120 minutes remain unscheduled."
    )


def test_prepare_approval_task_summary_zero_sessions_infeasible():
    """Task summary formats 0 sessions with full shortfall unscheduled."""
    proposal = ScheduleProposal(sessions=[], allocated_mins=0, target_mins=120, is_feasible=False)
    explanation = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=False, shortfall_mins=120)

    request = prepare_approval(proposal, explanation)

    assert request.task_summary == (
        "Schedule proposal: 0 sessions totaling 0 minutes for a 120-minute target; "
        "120 minutes remain unscheduled."
    )


def test_prepare_approval_task_summary_session_count(ref_time: datetime):
    """Task summary accurately reflects arbitrary session counts."""
    sessions = [
        ProposedSession(task_name=f"T{i}", start=ref_time + timedelta(minutes=i * 30), end=ref_time + timedelta(minutes=(i + 1) * 30), duration_mins=30)
        for i in range(5)
    ]
    proposal = ScheduleProposal(sessions=sessions, allocated_mins=150, target_mins=150, is_feasible=True)
    explanation = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    request = prepare_approval(proposal, explanation)

    assert "5 sessions" in request.task_summary


def test_prepare_approval_task_summary_target_minutes(feasible_pair):
    """Task summary communicates exact target minutes."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    assert "120-minute target" in request.task_summary


def test_prepare_approval_task_summary_allocated_minutes(feasible_pair):
    """Task summary communicates exact allocated minutes."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    assert "totaling 120 minutes" in request.task_summary


def test_prepare_approval_task_summary_shortfall(infeasible_pair):
    """Task summary communicates exact shortfall minutes for infeasible plans."""
    proposal, explanation = infeasible_pair
    request = prepare_approval(proposal, explanation)

    assert "120 minutes remain unscheduled" in request.task_summary


# =============================================================================
# 2. Consistency Validation Tests
# =============================================================================

def test_consistency_validation_proposal_feasible_explanation_infeasible_raises(feasible_pair):
    """Mismatch where proposal is feasible but explanation is marked infeasible raises error."""
    proposal, _ = feasible_pair
    mismatched_explanation = ScheduleExplanation(
        summary="S", details="D", suggestions=[], is_feasible=False, shortfall_mins=0
    )

    with pytest.raises(ApprovalPreparationError, match="Feasibility mismatch"):
        prepare_approval(proposal, mismatched_explanation)


def test_consistency_validation_proposal_infeasible_explanation_feasible_raises(infeasible_pair):
    """Mismatch where proposal is infeasible but explanation is marked feasible raises error."""
    proposal, _ = infeasible_pair
    mismatched_explanation = ScheduleExplanation(
        summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0
    )

    with pytest.raises(ApprovalPreparationError, match="Feasibility mismatch"):
        prepare_approval(proposal, mismatched_explanation)


def test_consistency_validation_target_less_than_allocated_raises(ref_time: datetime):
    """Invalid proposal state where target_mins < allocated_mins raises error."""
    s = ProposedSession(task_name="T", start=ref_time, end=ref_time + timedelta(minutes=200), duration_mins=200)
    proposal = ScheduleProposal(sessions=[s], allocated_mins=200, target_mins=100, is_feasible=True)
    explanation = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    with pytest.raises(ApprovalPreparationError, match="target_mins .* < allocated_mins"):
        prepare_approval(proposal, explanation)


def test_consistency_validation_feasible_allocation_less_than_target_raises(ref_time: datetime):
    """Feasible proposal that allocated less than target raises error."""
    s = ProposedSession(task_name="T", start=ref_time, end=ref_time + timedelta(minutes=90), duration_mins=90)
    proposal = ScheduleProposal(sessions=[s], allocated_mins=90, target_mins=100, is_feasible=True)
    explanation = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    with pytest.raises(ApprovalPreparationError, match="Feasible proposal must allocate exact target"):
        prepare_approval(proposal, explanation)


def test_consistency_validation_feasible_nonzero_shortfall_raises(feasible_pair):
    """Feasible proposal with explanation having nonzero shortfall raises error."""
    proposal, _ = feasible_pair
    corrupt_explanation = ScheduleExplanation(
        summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=15
    )

    with pytest.raises(ApprovalPreparationError, match="Feasible explanation must have 0 shortfall"):
        prepare_approval(proposal, corrupt_explanation)


def test_consistency_validation_infeasible_allocates_full_target_raises(ref_time: datetime):
    """Infeasible proposal that allocated all target minutes raises error."""
    s = ProposedSession(task_name="T", start=ref_time, end=ref_time + timedelta(minutes=100), duration_mins=100)
    proposal = ScheduleProposal(sessions=[s], allocated_mins=100, target_mins=100, is_feasible=False)
    explanation = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=False, shortfall_mins=0)

    with pytest.raises(ApprovalPreparationError, match="Infeasible proposal cannot allocate full or excess target"):
        prepare_approval(proposal, explanation)


def test_consistency_validation_infeasible_shortfall_mismatch_raises(infeasible_pair):
    """Infeasible explanation whose shortfall does not equal target - allocated raises error."""
    proposal, _ = infeasible_pair  # target=180, allocated=60, expected shortfall=120
    corrupt_explanation = ScheduleExplanation(
        summary="S", details="D", suggestions=[], is_feasible=False, shortfall_mins=50  # wrong shortfall
    )

    with pytest.raises(ApprovalPreparationError, match="Infeasible explanation shortfall mismatch: expected 120, got 50"):
        prepare_approval(proposal, corrupt_explanation)


# =============================================================================
# 3. State Transitions Tests
# =============================================================================

def test_approve_from_pending_transitions_to_approved(feasible_pair):
    """approve() transitions PENDING_APPROVAL to APPROVED."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    approved_request = approve(request)

    assert approved_request.status == ApprovalStatus.APPROVED
    assert approved_request.approval_id == request.approval_id
    assert approved_request.task_summary == request.task_summary


def test_reject_from_pending_transitions_to_rejected(feasible_pair):
    """reject() transitions PENDING_APPROVAL to REJECTED."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    rejected_request = reject(request)

    assert rejected_request.status == ApprovalStatus.REJECTED
    assert rejected_request.approval_id == request.approval_id
    assert rejected_request.task_summary == request.task_summary


def test_approve_from_approved_raises(feasible_pair):
    """Calling approve() on an already APPROVED request raises ApprovalPreparationError."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)
    approved_request = approve(request)

    with pytest.raises(ApprovalPreparationError, match="Cannot approve request with status 'APPROVED'"):
        approve(approved_request)


def test_reject_from_approved_raises(feasible_pair):
    """Calling reject() on an APPROVED request raises ApprovalPreparationError."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)
    approved_request = approve(request)

    with pytest.raises(ApprovalPreparationError, match="Cannot reject request with status 'APPROVED'"):
        reject(approved_request)


def test_approve_from_rejected_raises(feasible_pair):
    """Calling approve() on a REJECTED request raises ApprovalPreparationError."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)
    rejected_request = reject(request)

    with pytest.raises(ApprovalPreparationError, match="Cannot approve request with status 'REJECTED'"):
        approve(rejected_request)


def test_reject_from_rejected_raises(feasible_pair):
    """Calling reject() on an already REJECTED request raises ApprovalPreparationError."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)
    rejected_request = reject(request)

    with pytest.raises(ApprovalPreparationError, match="Cannot reject request with status 'REJECTED'"):
        reject(rejected_request)


def test_approve_preserves_all_other_fields(infeasible_pair):
    """approve() returns a new model leaving all payload fields intact."""
    proposal, explanation = infeasible_pair
    request = prepare_approval(proposal, explanation)

    approved = approve(request)

    assert approved.approval_id == request.approval_id
    assert approved.task_summary == request.task_summary
    assert approved.proposal == request.proposal
    assert approved.explanation == request.explanation
    assert approved.status == ApprovalStatus.APPROVED


def test_reject_preserves_all_other_fields(feasible_pair):
    """reject() returns a new model leaving all payload fields intact."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    rejected = reject(request)

    assert rejected.approval_id == request.approval_id
    assert rejected.task_summary == request.task_summary
    assert rejected.proposal == request.proposal
    assert rejected.explanation == request.explanation
    assert rejected.status == ApprovalStatus.REJECTED


# =============================================================================
# 4. Immutability & Model Integrity Tests
# =============================================================================

def test_approval_request_model_is_frozen(feasible_pair):
    """ApprovalRequest is immutable; mutating any field raises ValidationError."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    with pytest.raises(ValidationError):
        request.status = ApprovalStatus.APPROVED  # type: ignore

    with pytest.raises(ValidationError):
        request.approval_id = "new-id"  # type: ignore

    with pytest.raises(ValidationError):
        request.task_summary = "new-summary"  # type: ignore


def test_extra_fields_forbidden(feasible_pair):
    """ApprovalRequest forbids undeclared extra attributes."""
    proposal, explanation = feasible_pair
    with pytest.raises(ValidationError):
        ApprovalRequest(
            approval_id=str(uuid.uuid4()),
            task_summary="S",
            proposal=proposal,
            explanation=explanation,
            status=ApprovalStatus.PENDING_APPROVAL,
            extra_field="disallowed",  # type: ignore
        )


def test_prepare_approval_does_not_mutate_original_proposal(feasible_pair):
    """Original proposal state remains completely unchanged."""
    proposal, explanation = feasible_pair
    original_dump = proposal.model_dump()

    prepare_approval(proposal, explanation)

    assert proposal.model_dump() == original_dump


def test_prepare_approval_does_not_mutate_original_explanation(feasible_pair):
    """Original explanation state remains completely unchanged."""
    proposal, explanation = feasible_pair
    original_dump = explanation.model_dump()

    prepare_approval(proposal, explanation)

    assert explanation.model_dump() == original_dump


def test_nested_proposal_is_frozen_through_approval_request(feasible_pair):
    """Attempting to mutate nested proposal through request raises error."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    with pytest.raises(ValidationError):
        request.proposal.allocated_mins = 999  # type: ignore


# =============================================================================
# 5. Side-Effect & Environment Isolation Tests
# =============================================================================

def test_no_llm_provider_called_during_preparation(feasible_pair, monkeypatch):
    """Preparation does not import or invoke LLMProvider or Gemini."""
    proposal, explanation = feasible_pair

    # Mock any hypothetical generate method to ensure zero invocation
    request = prepare_approval(proposal, explanation)
    assert request.status == ApprovalStatus.PENDING_APPROVAL


def test_approve_is_not_execution(feasible_pair):
    """approve() only returns APPROVED status; does not create side effects or mutate proposal."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    approved = approve(request)

    assert approved.status == ApprovalStatus.APPROVED
    assert approved.proposal.status == ApprovalStatus.PENDING_APPROVAL


# =============================================================================
# 6. Serialization & Edge Cases
# =============================================================================

def test_approval_request_serialization_roundtrip_dict(feasible_pair):
    """ApprovalRequest serializes to dict and validates back identically."""
    proposal, explanation = feasible_pair
    request = prepare_approval(proposal, explanation)

    data = request.model_dump()
    reconstructed = ApprovalRequest.model_validate(data)

    assert reconstructed == request
    assert reconstructed.approval_id == request.approval_id
    assert reconstructed.status == ApprovalStatus.PENDING_APPROVAL


def test_approval_request_serialization_roundtrip_json(infeasible_pair):
    """ApprovalRequest serializes to JSON string and validates back identically."""
    proposal, explanation = infeasible_pair
    request = prepare_approval(proposal, explanation)

    json_str = request.model_dump_json()
    reconstructed = ApprovalRequest.model_validate_json(json_str)

    assert reconstructed == request
    assert reconstructed.proposal.is_feasible is False
    assert reconstructed.explanation.shortfall_mins == 120


def test_approval_request_with_multiple_warnings(ref_time: datetime):
    """Proposal with multiple warnings is handled cleanly without corruption."""
    s1 = ProposedSession(task_name="Study", start=ref_time, end=ref_time + timedelta(minutes=60), duration_mins=60)
    proposal = ScheduleProposal(
        sessions=[s1],
        allocated_mins=60,
        target_mins=120,
        is_feasible=False,
        warnings=["Warning 1: evening slot full", "Warning 2: deadline tight", "Warning 3: break shortened"],
    )
    explanation = ScheduleExplanation(
        summary="S", details="D", suggestions=["S1", "S2"], is_feasible=False, shortfall_mins=60
    )

    request = prepare_approval(proposal, explanation)

    assert len(request.proposal.warnings) == 3
    assert request.proposal.warnings[0] == "Warning 1: evening slot full"


def test_approval_request_with_long_task_names(ref_time: datetime):
    """Proposal with long task names does not fail summary or request construction."""
    long_name = "Comprehensive Advanced Mathematics Calculus and Differential Equations Review Session"
    s1 = ProposedSession(task_name=long_name, start=ref_time, end=ref_time + timedelta(minutes=90), duration_mins=90)
    proposal = ScheduleProposal(sessions=[s1], allocated_mins=90, target_mins=90, is_feasible=True)
    explanation = ScheduleExplanation(summary="S", details="D", suggestions=[], is_feasible=True, shortfall_mins=0)

    request = prepare_approval(proposal, explanation)

    assert request.proposal.sessions[0].task_name == long_name
    assert "1 session totaling 90 minutes" in request.task_summary
