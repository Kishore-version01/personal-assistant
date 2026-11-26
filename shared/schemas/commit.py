"""Persistence & Commit Contracts (Phase 3.1).

Defines the cloud transport and persistence contracts connecting Phase 2 local reasoning
with the Phase 3 cloud execution layer.

Architectural Principles:
1. Idempotency Key:
   The `approval_id` generated during Phase 2 reasoning serves as the authoritative
   idempotency key. Re-submitting the same approval_id must result in an idempotent replay
   without duplicating sessions.
2. Domain vs Transport:
   `ActionPlan` is the Phase 2 domain output.
   `CommitPlanRequest` is the cloud transport representation of that approved plan.
3. Transactional Atomicity:
   Persisting a plan and its constituent sessions must succeed as a single atomic unit
   (handled in Phase 3.2/3.3 repositories).
4. Deferred Durable Failure:
   Durable failure-state persistence is intentionally deferred to future execution/recovery
   phases; failed transactions roll back cleanly without partial rows.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from pydantic import BaseModel, ConfigDict, Field, model_validator


class StagedActionType(str, Enum):
    """Supported staged action types for future execution."""
    CREATE_SCHEDULED_SESSION = "create_scheduled_session"

    def __str__(self) -> str:
        return self.value


class StagedAction(BaseModel):
    """Immutable representation of a concrete action staged for future execution."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    action_id: str
    action_type: StagedActionType
    approval_id: str
    task_name: str
    start: datetime
    end: datetime
    duration_mins: int
    recipient: str | None = None

    @model_validator(mode="after")
    def validate_action_fields(self) -> StagedAction:
        if self.start.tzinfo is None or self.start.tzinfo.utcoffset(self.start) is None:
            raise ValueError("start datetime must be timezone-aware.")
        if self.end.tzinfo is None or self.end.tzinfo.utcoffset(self.end) is None:
            raise ValueError("end datetime must be timezone-aware.")
        if self.end <= self.start:
            raise ValueError("end datetime must be strictly after start datetime.")
        if self.duration_mins <= 0:
            raise ValueError("duration_mins must be positive.")
        calc_duration = (self.end - self.start).total_seconds() / 60
        if calc_duration != self.duration_mins:
            raise ValueError(
                f"duration_mins ({self.duration_mins}) must match difference between start and end ({calc_duration})."
            )
        if self.recipient is not None:
            if not isinstance(self.recipient, str):
                raise ValueError("recipient must be a string.")
            if not self.recipient.strip():
                raise ValueError("recipient must not be empty or whitespace-only.")
            if len(self.recipient) > 2048:
                raise ValueError("recipient exceeds maximum length of 2048 characters.")
        return self


class ActionPlan(BaseModel):
    """Immutable collection of staged actions corresponding to an approved schedule."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    approval_id: str
    actions: list[StagedAction]

    @model_validator(mode="after")
    def validate_plan_invariants(self) -> ActionPlan:
        for action in self.actions:
            if action.approval_id != self.approval_id:
                raise ValueError(
                    f"Action approval_id ({action.approval_id}) does not match ActionPlan approval_id ({self.approval_id})."
                )
        return self



class CommitPlanRequest(BaseModel):
    """Cloud transport contract for committing an approved ActionPlan.

    Binds the approved plan's actions to its approval_id for atomic,
    idempotent persistence in the cloud database.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    approval_id: str
    actions: list[StagedAction]
    recipient: str | None = None
    delivery_channel: str | None = None

    @model_validator(mode="after")
    def validate_request_invariants(self) -> CommitPlanRequest:
        if not self.approval_id or not self.approval_id.strip():
            raise ValueError("approval_id must be a non-empty string.")

        if not self.actions:
            raise ValueError("actions list must contain at least one StagedAction.")

        if self.recipient is not None:
            if not isinstance(self.recipient, str):
                raise ValueError("recipient must be a string.")
            if not self.recipient.strip():
                raise ValueError("recipient must not be empty or whitespace-only.")
            if len(self.recipient) > 2048:
                raise ValueError("recipient exceeds maximum length of 2048 characters.")

        if self.delivery_channel == "mobile":
            has_action_recipient = any(a.recipient and a.recipient.strip() for a in self.actions)
            if not (self.recipient and self.recipient.strip()) and not has_action_recipient:
                raise ValueError("recipient is required on the mobile-delivery path.")

        for idx, action in enumerate(self.actions):
            if action.approval_id != self.approval_id:
                raise ValueError(
                    f"Action at index {idx} has mismatched approval_id "
                    f"('{action.approval_id}' != '{self.approval_id}')."
                )
            if action.action_type != StagedActionType.CREATE_SCHEDULED_SESSION:
                raise ValueError(
                    f"Action at index {idx} has unsupported action_type '{action.action_type}'."
                )
            if self.recipient is not None and action.recipient is not None:
                if action.recipient != self.recipient:
                    raise ValueError(
                        f"Action recipient at index {idx} does not match request recipient."
                    )

        return self

    @classmethod
    def from_action_plan(
        cls,
        plan: ActionPlan,
        recipient: str | None = None,
        delivery_channel: str | None = None,
    ) -> CommitPlanRequest:
        """Explicit deterministic constructor converting an ActionPlan to a CommitPlanRequest."""
        actions = list(plan.actions)
        if recipient is not None:
            new_actions = []
            for action in actions:
                if action.recipient is None:
                    new_actions.append(action.model_copy(update={"recipient": recipient}))
                else:
                    new_actions.append(action)
            actions = new_actions

        return cls(
            approval_id=plan.approval_id,
            actions=actions,
            recipient=recipient,
            delivery_channel=delivery_channel,
        )


class CommitPlanResponse(BaseModel):
    """Persistence domain and transport contract for commit operation results.

    Reports session creation count and whether the operation was an idempotent replay.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    approval_id: str
    sessions_created: int = Field(ge=0, description="Count of sessions created or confirmed existing.")
    is_idempotent_replay: bool = Field(
        default=False,
        description="True if this plan was already committed and no duplicate rows were inserted.",
    )

    @model_validator(mode="after")
    def validate_response_invariants(self) -> CommitPlanResponse:
        if not self.approval_id or not self.approval_id.strip():
            raise ValueError("approval_id must be a non-empty string.")

        if self.sessions_created < 0:
            raise ValueError("sessions_created must be non-negative.")

        return self


# Lightweight domain alias providing semantic clarity for future repositories
CommitResult = CommitPlanResponse


class ClaimedSession(BaseModel):
    """Model representing a scheduled session claimed for notification processing (Phase 3.4).

    Contains session metadata, schedule window, and lease ownership tokens.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    session_id: str
    approval_id: str
    task_name: str
    start_time: datetime
    end_time: datetime
    duration_mins: int = Field(gt=0)
    notification_status: str
    claimed_at: datetime
    claim_expires_at: datetime
    claim_token: str
    claim_owner: str
    delivery_attempts: int = 0
    last_attempt_at: datetime | None = None
    next_retry_at: datetime | None = None
    last_failure_reason: str | None = None
    last_failure_at: datetime | None = None
    delivered_at: datetime | None = None
    recipient: str | None = None

    @model_validator(mode="after")
    def validate_invariants(self) -> ClaimedSession:
        if not self.session_id or not self.session_id.strip():
            raise ValueError("session_id must be a non-empty string.")
        if not self.approval_id or not self.approval_id.strip():
            raise ValueError("approval_id must be a non-empty string.")
        if not self.task_name or not self.task_name.strip():
            raise ValueError("task_name must be a non-empty string.")
        if self.start_time.tzinfo is None:
            raise ValueError("start_time must be timezone-aware.")
        if self.end_time.tzinfo is None:
            raise ValueError("end_time must be timezone-aware.")
        if self.claimed_at.tzinfo is None:
            raise ValueError("claimed_at must be timezone-aware.")
        if self.claim_expires_at.tzinfo is None:
            raise ValueError("claim_expires_at must be timezone-aware.")
        if self.end_time <= self.start_time:
            raise ValueError("end_time must be strictly after start_time.")
        if self.claim_expires_at <= self.claimed_at:
            raise ValueError("claim_expires_at must be strictly after claimed_at.")
        if not self.claim_token or not self.claim_token.strip():
            raise ValueError("claim_token must be a non-empty string.")
        if not self.claim_owner or not self.claim_owner.strip():
            raise ValueError("claim_owner must be a non-empty string.")
        if self.delivery_attempts < 0:
            raise ValueError("delivery_attempts cannot be negative.")
        if self.last_attempt_at is not None and self.last_attempt_at.tzinfo is None:
            raise ValueError("last_attempt_at must be timezone-aware.")
        if self.next_retry_at is not None and self.next_retry_at.tzinfo is None:
            raise ValueError("next_retry_at must be timezone-aware.")
        if self.last_failure_at is not None and self.last_failure_at.tzinfo is None:
            raise ValueError("last_failure_at must be timezone-aware.")
        if self.delivered_at is not None and self.delivered_at.tzinfo is None:
            raise ValueError("delivered_at must be timezone-aware.")
        if self.recipient is not None:
            if not isinstance(self.recipient, str):
                raise ValueError("recipient must be a string.")
            if not self.recipient.strip():
                raise ValueError("recipient must not be empty or whitespace-only.")
            if len(self.recipient) > 2048:
                raise ValueError("recipient exceeds maximum length of 2048 characters.")
        return self


