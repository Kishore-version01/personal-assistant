"""Data models and action types for deterministic intent parsing and routing."""

from __future__ import annotations

from enum import Enum
from typing import Any
from pydantic import BaseModel, Field


class ActionType(str, Enum):
    """Supported deterministic action types."""

    CREATE_REMINDER = "create_reminder"
    DELETE_REMINDER = "delete_reminder"
    LIST_REMINDERS = "list_reminders"
    SNOOZE_REMINDER = "snooze_reminder"
    CREATE_TASK = "create_task"
    COMPLETE_TASK = "complete_task"
    DELETE_TASK = "delete_task"
    LIST_TASKS = "list_tasks"
    CHECK_AVAILABILITY = "check_availability"
    LIST_CALENDAR = "list_calendar"
    CHECK_CONFLICTS = "check_conflicts"
    FIND_FREE_TIME = "find_free_time"


class ParsedIntent(BaseModel):
    """Structured representation of a parsed deterministic user intent."""

    action: ActionType
    parameters: dict[str, Any] = Field(default_factory=dict)
    confidence: float = Field(
        default=1.0,
        description="Deterministic confidence score: 1.0 for exact rule match.",
    )
    raw_query: str = Field(default="", description="Original user text.")


class RouteType(str, Enum):
    """Classification of how a user request should be handled."""

    DETERMINISTIC = "deterministic"
    ESCALATE_TO_AI = "escalate_to_ai"
    ASK_CLARIFICATION = "ask_clarification"


class RouteDecision(BaseModel):
    """Outcome produced by the global request router."""

    route: RouteType
    intent: ParsedIntent | None = None
    raw_query: str
    confidence: float

