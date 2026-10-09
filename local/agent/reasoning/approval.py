"""Approval & Action Preparation module (Phase 2.5).

Transforms validated ScheduleProposal and ScheduleExplanation objects into a structured,
immutable ApprovalRequest awaiting human confirmation.
Does NOT execute schedules, create calendar events, write to databases, or call any LLMs.
"""

from __future__ import annotations

import uuid
from pydantic import BaseModel, ConfigDict

from local.agent.reasoning.explainer import ScheduleExplanation
from shared.schemas.planning import ApprovalStatus, ScheduleProposal


class ApprovalPreparationError(Exception):
    """Raised when approval request preparation or state transition fails validation."""
    pass


class ApprovalRequest(BaseModel):
    """Immutable representation of a schedule proposal ready for human approval."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    approval_id: str
    task_summary: str
    proposal: ScheduleProposal
    explanation: ScheduleExplanation
    status: ApprovalStatus


def _generate_task_summary(proposal: ScheduleProposal) -> str:
    """Generate deterministic, concise task summary for the approval request."""
    session_count = len(proposal.sessions)
    session_word = "session" if session_count == 1 else "sessions"

    if proposal.is_feasible:
        return (
            f"Schedule proposal: {session_count} {session_word} totaling "
            f"{proposal.allocated_mins} minutes for a {proposal.target_mins}-minute target."
        )

    shortfall = proposal.target_mins - proposal.allocated_mins
    return (
        f"Schedule proposal: {session_count} {session_word} totaling "
        f"{proposal.allocated_mins} minutes for a {proposal.target_mins}-minute target; "
        f"{shortfall} minutes remain unscheduled."
    )


def _validate_consistency(
    proposal: ScheduleProposal,
    explanation: ScheduleExplanation,
) -> None:
    """Validate deterministic consistency between proposal and explanation."""
    if proposal.is_feasible != explanation.is_feasible:
        raise ApprovalPreparationError(
            f"Feasibility mismatch: proposal is_feasible={proposal.is_feasible}, "
            f"explanation is_feasible={explanation.is_feasible}."
        )

    if proposal.target_mins < proposal.allocated_mins:
        raise ApprovalPreparationError(
            f"Invalid proposal state: target_mins ({proposal.target_mins}) "
            f"< allocated_mins ({proposal.allocated_mins})."
        )

    if proposal.is_feasible:
        if proposal.allocated_mins != proposal.target_mins:
            raise ApprovalPreparationError(
                f"Feasible proposal must allocate exact target: "
                f"allocated={proposal.allocated_mins}, target={proposal.target_mins}."
            )
        if explanation.shortfall_mins != 0:
            raise ApprovalPreparationError(
                f"Feasible explanation must have 0 shortfall: got {explanation.shortfall_mins}."
            )
    else:
        if proposal.allocated_mins >= proposal.target_mins:
            raise ApprovalPreparationError(
                f"Infeasible proposal cannot allocate full or excess target: "
                f"allocated={proposal.allocated_mins}, target={proposal.target_mins}."
            )
        expected_shortfall = proposal.target_mins - proposal.allocated_mins
        if explanation.shortfall_mins != expected_shortfall:
            raise ApprovalPreparationError(
                f"Infeasible explanation shortfall mismatch: expected {expected_shortfall}, "
                f"got {explanation.shortfall_mins}."
            )


def prepare_approval(
    proposal: ScheduleProposal,
    explanation: ScheduleExplanation,
) -> ApprovalRequest:
    """Prepare an immutable ApprovalRequest from a validated proposal and explanation.

    Args:
        proposal: The authoritative ScheduleProposal from the solver.
        explanation: The human-readable ScheduleExplanation from the explainer.

    Returns:
        An ApprovalRequest with status PENDING_APPROVAL.

    Raises:
        ApprovalPreparationError: If proposal and explanation fail consistency validation.
    """
    _validate_consistency(proposal, explanation)

    approval_id = str(uuid.uuid4())
    task_summary = _generate_task_summary(proposal)

    return ApprovalRequest(
        approval_id=approval_id,
        task_summary=task_summary,
        proposal=proposal,
        explanation=explanation,
        status=ApprovalStatus.PENDING_APPROVAL,
    )


def approve(request: ApprovalRequest) -> ApprovalRequest:
    """Transition a PENDING_APPROVAL request to APPROVED.

    Args:
        request: The current ApprovalRequest.

    Returns:
        A new ApprovalRequest with status APPROVED.

    Raises:
        ApprovalPreparationError: If current status is not PENDING_APPROVAL.
    """
    if request.status != ApprovalStatus.PENDING_APPROVAL:
        raise ApprovalPreparationError(
            f"Cannot approve request with status '{request.status.value}'. "
            f"Only '{ApprovalStatus.PENDING_APPROVAL.value}' requests can be approved."
        )

    return request.model_copy(update={"status": ApprovalStatus.APPROVED})


def reject(request: ApprovalRequest) -> ApprovalRequest:
    """Transition a PENDING_APPROVAL request to REJECTED.

    Args:
        request: The current ApprovalRequest.

    Returns:
        A new ApprovalRequest with status REJECTED.

    Raises:
        ApprovalPreparationError: If current status is not PENDING_APPROVAL.
    """
    if request.status != ApprovalStatus.PENDING_APPROVAL:
        raise ApprovalPreparationError(
            f"Cannot reject request with status '{request.status.value}'. "
            f"Only '{ApprovalStatus.PENDING_APPROVAL.value}' requests can be rejected."
        )

    return request.model_copy(update={"status": ApprovalStatus.REJECTED})
