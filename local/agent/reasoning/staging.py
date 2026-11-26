"""Execution Preparation & Action Staging module (Phase 2.6).

Converts an APPROVED ApprovalRequest into an immutable ActionPlan containing
validated StagedAction objects.
Does NOT execute anything, call databases, contact cloud services, or invoke LLMs.
Purely produces validated intent-to-execute.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import TYPE_CHECKING
import uuid
from pydantic import BaseModel, ConfigDict, model_validator

from shared.schemas.commit import ActionPlan, StagedAction, StagedActionType
from shared.schemas.planning import ApprovalStatus

if TYPE_CHECKING:
    from local.agent.reasoning.approval import ApprovalRequest


class StagingError(Exception):
    """Raised when an approval request fails staging validation."""
    pass


def stage_approved_schedule(
    request: ApprovalRequest,
    recipient: str | None = None,
    recipients_by_task: dict[str, str] | None = None,
) -> ActionPlan:
    """Stage an approved schedule proposal into a validated ActionPlan.

    Args:
        request: An ApprovalRequest with status APPROVED and feasible proposal.
        recipient: Optional mobile notification push token for staged actions.
        recipients_by_task: Optional mapping of task names to specific recipients.

    Returns:
        ActionPlan containing validated StagedAction objects.

    Raises:
        StagingError: If request is not APPROVED, proposal is infeasible, or any
                     timing/allocation invariants fail validation.
    """
    # 1. Approval security boundary
    if request.status != ApprovalStatus.APPROVED:
        raise StagingError(
            f"Cannot stage schedule with approval status '{request.status.value}'. "
            f"Only '{ApprovalStatus.APPROVED.value}' requests can be staged."
        )

    # 2. Feasibility requirement
    proposal = request.proposal
    if not proposal.is_feasible:
        raise StagingError(
            "Cannot stage infeasible proposal. Only fully feasible proposals may be staged."
        )

    # 3. Target allocation check
    if proposal.allocated_mins != proposal.target_mins:
        raise StagingError(
            f"Feasible proposal target allocation mismatch: target={proposal.target_mins}, "
            f"allocated={proposal.allocated_mins}."
        )

    # 4. Session allocation consistency
    session_durations_sum = sum(session.duration_mins for session in proposal.sessions)
    if session_durations_sum != proposal.allocated_mins:
        raise StagingError(
            f"Proposal session duration sum ({session_durations_sum}) does not match "
            f"allocated_mins ({proposal.allocated_mins})."
        )

    # 5. Validate individual sessions and stage actions
    staged_actions: list[StagedAction] = []
    for session in proposal.sessions:
        # Timezone awareness
        if session.start.tzinfo is None or session.start.tzinfo.utcoffset(session.start) is None:
            raise StagingError(f"Session '{session.task_name}' start datetime must be timezone-aware.")
        if session.end.tzinfo is None or session.end.tzinfo.utcoffset(session.end) is None:
            raise StagingError(f"Session '{session.task_name}' end datetime must be timezone-aware.")

        # Time ordering
        if session.end <= session.start:
            raise StagingError(
                f"Session '{session.task_name}' end ({session.end}) must be strictly after start ({session.start})."
            )

        # Duration checks
        if session.duration_mins <= 0:
            raise StagingError(
                f"Session '{session.task_name}' duration_mins must be positive, got {session.duration_mins}."
            )

        delta_mins = (session.end - session.start).total_seconds() / 60
        if delta_mins != session.duration_mins:
            raise StagingError(
                f"Session '{session.task_name}' duration_mins ({session.duration_mins}) "
                f"does not match start/end delta ({delta_mins})."
            )

        # Determine session recipient
        session_recipient = None
        if recipients_by_task and session.task_name in recipients_by_task:
            session_recipient = recipients_by_task[session.task_name]
        elif recipient is not None:
            session_recipient = recipient

        try:
            action = StagedAction(
                action_id=str(uuid.uuid4()),
                action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
                approval_id=request.approval_id,
                task_name=session.task_name,
                start=session.start,
                end=session.end,
                duration_mins=session.duration_mins,
                recipient=session_recipient,
            )
        except Exception as e:
            raise StagingError(f"Failed to create StagedAction for session '{session.task_name}': {e}") from e

        staged_actions.append(action)

    # 6. Session count invariant
    if len(staged_actions) != len(proposal.sessions):
        raise StagingError(
            f"Staged action count ({len(staged_actions)}) does not match "
            f"proposal session count ({len(proposal.sessions)})."
        )

    try:
        return ActionPlan(
            approval_id=request.approval_id,
            actions=staged_actions,
        )
    except Exception as e:
        raise StagingError(f"Failed to construct ActionPlan: {e}") from e
