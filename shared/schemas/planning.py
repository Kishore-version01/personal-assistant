"""Planning domain schemas and contract models.

Pure domain contracts shared across AI extraction, planning validation,
deterministic solvers, and approval gating.
Contains zero AI logic, zero execution logic, and zero solver algorithms.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import Any
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


# =============================================================================
# 1. Enums
# =============================================================================

class PriorityLevel(str, Enum):
    """Priority level for scheduled tasks and goals."""
    HIGH = "HIGH"
    MEDIUM = "MEDIUM"
    LOW = "LOW"

    @classmethod
    def _missing_(cls, value: object) -> PriorityLevel | None:
        if isinstance(value, str):
            val_upper = value.strip().upper()
            for member in cls:
                if member.value == val_upper:
                    return member
        return None


class TimeOfDayPreference(str, Enum):
    """Preferred time window for scheduling."""
    MORNING = "MORNING"
    AFTERNOON = "AFTERNOON"
    EVENING = "EVENING"
    ANY = "ANY"

    @classmethod
    def _missing_(cls, value: object) -> TimeOfDayPreference | None:
        if isinstance(value, str):
            val_upper = value.strip().upper()
            for member in cls:
                if member.value == val_upper:
                    return member
        return None


class ConstraintType(str, Enum):
    """Types of constraints applied during schedule generation."""
    UNAVAILABLE_WINDOW = "UNAVAILABLE_WINDOW"
    HARD_DEADLINE = "HARD_DEADLINE"
    MAX_DAILY_MINS = "MAX_DAILY_MINS"
    MIN_BREAK_MINS = "MIN_BREAK_MINS"
    CUTOFF_TIME = "CUTOFF_TIME"

    @classmethod
    def _missing_(cls, value: object) -> ConstraintType | None:
        if isinstance(value, str):
            val_upper = value.strip().upper()
            for member in cls:
                if member.value == val_upper:
                    return member
        return None


class ApprovalStatus(str, Enum):
    """Review and approval states for schedule proposals."""
    PENDING_APPROVAL = "PENDING_APPROVAL"
    APPROVED = "APPROVED"
    REJECTED = "REJECTED"

    @classmethod
    def _missing_(cls, value: object) -> ApprovalStatus | None:
        if isinstance(value, str):
            val_upper = value.strip().upper()
            for member in cls:
                if member.value == val_upper:
                    return member
        return None


# =============================================================================
# 2. Helpers
# =============================================================================

def _validate_tz_aware(dt: datetime, field_name: str) -> None:
    """Ensure datetime is timezone-aware without altering or coercing it."""
    if dt.tzinfo is None or dt.tzinfo.utcoffset(dt) is None:
        raise ValueError(f"'{field_name}' must be a timezone-aware datetime.")


# =============================================================================
# 3. Domain Models
# =============================================================================

class ScheduleGoal(BaseModel):
    """High-level user goal extracted from input for scheduling."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    task_name: str = Field(..., description="Actionable task or subject name")
    target_duration_mins: int = Field(..., description="Target allocation in minutes (> 0)")
    priority: PriorityLevel = Field(..., description="Task scheduling priority")
    preferred_time_of_day: TimeOfDayPreference = Field(..., description="Preferred scheduling time of day")

    @field_validator("task_name")
    @classmethod
    def validate_task_name(cls, v: Any) -> str:
        if not isinstance(v, str):
            raise ValueError("task_name must be a string.")
        stripped = v.strip()
        if not stripped:
            raise ValueError("task_name must not be empty or whitespace-only.")
        return stripped

    @field_validator("target_duration_mins", mode="before")
    @classmethod
    def validate_target_duration(cls, v: Any) -> int:
        if isinstance(v, bool) or not isinstance(v, int):
            raise ValueError("target_duration_mins must be a strict integer.")
        if v <= 0:
            raise ValueError("target_duration_mins must be greater than 0.")
        return v


class ScheduleConstraint(BaseModel):
    """Structural constraint bounding the schedule optimization space."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    constraint_type: ConstraintType = Field(..., description="Type of constraint")
    parameters: dict[str, Any] = Field(..., description="Specific parameters for this constraint")

    @field_validator("parameters", mode="before")
    @classmethod
    def validate_parameters(cls, v: Any) -> dict[str, Any]:
        if not isinstance(v, dict):
            raise ValueError("parameters must be a dictionary.")
        if not v:
            raise ValueError("parameters must not be empty.")
        return v


class ProposedSession(BaseModel):
    """Concrete time block allocated to a goal within a schedule."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    task_name: str = Field(..., description="Actionable task name")
    start: datetime = Field(..., description="Timezone-aware start timestamp")
    end: datetime = Field(..., description="Timezone-aware end timestamp")
    duration_mins: int = Field(..., description="Session duration in minutes (> 0)")

    @field_validator("task_name")
    @classmethod
    def validate_task_name(cls, v: Any) -> str:
        if not isinstance(v, str):
            raise ValueError("task_name must be a string.")
        stripped = v.strip()
        if not stripped:
            raise ValueError("task_name must not be empty or whitespace-only.")
        return stripped

    @field_validator("start")
    @classmethod
    def validate_start_tz(cls, v: datetime) -> datetime:
        _validate_tz_aware(v, "start")
        return v

    @field_validator("end")
    @classmethod
    def validate_end_tz(cls, v: datetime) -> datetime:
        _validate_tz_aware(v, "end")
        return v

    @field_validator("duration_mins", mode="before")
    @classmethod
    def validate_duration_mins_type(cls, v: Any) -> int:
        if isinstance(v, bool) or not isinstance(v, int):
            raise ValueError("duration_mins must be a strict integer.")
        if v <= 0:
            raise ValueError("duration_mins must be greater than 0.")
        return v

    @model_validator(mode="after")
    def validate_session_integrity(self) -> ProposedSession:
        if self.end <= self.start:
            raise ValueError("end datetime must be strictly after start datetime.")

        actual_seconds = (self.end - self.start).total_seconds()
        expected_mins = actual_seconds / 60.0
        if actual_seconds % 60 != 0 or int(expected_mins) != self.duration_mins:
            raise ValueError(
                f"duration_mins ({self.duration_mins}) does not match actual duration "
                f"between start and end ({expected_mins:.1f} mins)."
            )
        return self


class ScheduleProposal(BaseModel):
    """Complete candidate schedule ready for validation and user review."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    sessions: list[ProposedSession] = Field(
        default_factory=list,
        description="Proposed sessions (may be empty if infeasible)",
    )
    allocated_mins: int = Field(..., description="Total minutes allocated across sessions (>= 0)")
    target_mins: int = Field(..., description="Total target minutes requested (> 0)")
    is_feasible: bool = Field(..., description="Whether all goals and hard constraints could be met")
    warnings: list[str] = Field(
        default_factory=list,
        description="Non-fatal warnings or trade-offs noted during scheduling",
    )
    explanation: str = Field(
        default="",
        description="Human-readable explanation of trade-offs and rationale",
    )
    status: ApprovalStatus = Field(
        default=ApprovalStatus.PENDING_APPROVAL,
        description="Approval lifecycle state",
    )

    @field_validator("allocated_mins", mode="before")
    @classmethod
    def validate_allocated_type(cls, v: Any) -> int:
        if isinstance(v, bool) or not isinstance(v, int):
            raise ValueError("allocated_mins must be a strict integer.")
        if v < 0:
            raise ValueError("allocated_mins must be >= 0.")
        return v

    @field_validator("target_mins", mode="before")
    @classmethod
    def validate_target_type(cls, v: Any) -> int:
        if isinstance(v, bool) or not isinstance(v, int):
            raise ValueError("target_mins must be a strict integer.")
        if v <= 0:
            raise ValueError("target_mins must be greater than 0.")
        return v

    @model_validator(mode="after")
    def validate_consistency(self) -> ScheduleProposal:
        session_total = sum(s.duration_mins for s in self.sessions)
        if self.allocated_mins != session_total:
            raise ValueError(
                f"allocated_mins ({self.allocated_mins}) must equal sum of session "
                f"durations ({session_total})."
            )
        return self
