"""Reasoning models for extracted planning intents."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field
from shared.schemas.planning import (
    ConstraintType,
    PriorityLevel,
    ScheduleConstraint,
    ScheduleGoal,
    TimeOfDayPreference,
)


class ExtractedPlanningIntent(BaseModel):
    """Extracted planning goals and constraints from natural language.

    This represents the validated result of the LLM extraction stage.
    Contains no schedule proposals, allocated sessions, or solver decisions.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    goals: list[ScheduleGoal] = Field(
        default_factory=list,
        description="List of extracted schedule goals",
    )
    constraints: list[ScheduleConstraint] = Field(
        default_factory=list,
        description="List of extracted schedule constraints",
    )
    source_text: str = Field(
        default="",
        description="Original user prompt from which intent was extracted",
    )
