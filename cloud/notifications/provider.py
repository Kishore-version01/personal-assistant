"""Notification Provider abstraction, contracts, and deterministic fake provider (Phase 3.5)."""

from __future__ import annotations

from abc import ABC, abstractmethod
import asyncio
from datetime import datetime
from enum import Enum
from typing import Any
from pydantic import BaseModel, ConfigDict, Field


class DeliveryStatus(str, Enum):
    """Normalized outcomes for notification delivery attempts."""
    SUCCESS = "success"
    RETRYABLE_FAILURE = "retryable_failure"
    PERMANENT_FAILURE = "permanent_failure"
    AMBIGUOUS = "ambiguous"


class NotificationDeliveryRequest(BaseModel):
    """Structured request sent to a notification delivery provider."""
    model_config = ConfigDict(frozen=True, extra="forbid")

    session_id: str
    approval_id: str
    task_name: str
    start_time: datetime
    end_time: datetime
    duration_mins: int
    idempotency_key: str
    recipient: str | None = None
    title: str = "Upcoming Scheduled Session"
    body: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)


class NotificationDeliveryResult(BaseModel):
    """Structured result returned by a notification delivery provider."""
    model_config = ConfigDict(frozen=True, extra="forbid")

    status: DeliveryStatus
    provider_message_id: str | None = None
    error_message: str | None = None
    supports_idempotency: bool = True


class NotificationProvider(ABC):
    """Abstract interface for external notification delivery providers."""

    @abstractmethod
    async def deliver(self, request: NotificationDeliveryRequest) -> NotificationDeliveryResult:
        """Attempt notification delivery according to provider contract."""
        ...


class FakeNotificationProvider(NotificationProvider):
    """Deterministic fake notification provider for offline development and testing.

    Configurable to simulate successful delivery, transient failure, permanent failure,
    timeouts, and ambiguous delivery outcomes without sending external network traffic.
    """

    def __init__(
        self,
        default_status: DeliveryStatus = DeliveryStatus.SUCCESS,
        supports_idempotency: bool = True,
        simulate_latency_seconds: float = 0.0,
    ):
        self.default_status = default_status
        self.supports_idempotency = supports_idempotency
        self.simulate_latency_seconds = simulate_latency_seconds
        self.history: list[NotificationDeliveryRequest] = []
        self._overrides: dict[str, list[DeliveryStatus]] = {}

    def set_override(self, idempotency_key: str, statuses: list[DeliveryStatus]) -> None:
        """Set a sequence of statuses to return for a specific idempotency key."""
        self._overrides[idempotency_key] = list(statuses)

    async def deliver(self, request: NotificationDeliveryRequest) -> NotificationDeliveryResult:
        if self.simulate_latency_seconds > 0:
            await asyncio.sleep(self.simulate_latency_seconds)

        self.history.append(request)

        if request.idempotency_key in self._overrides and self._overrides[request.idempotency_key]:
            status = self._overrides[request.idempotency_key].pop(0)
        else:
            status = self.default_status

        if status == DeliveryStatus.SUCCESS:
            return NotificationDeliveryResult(
                status=DeliveryStatus.SUCCESS,
                provider_message_id=f"fake-msg-{request.session_id}",
                supports_idempotency=self.supports_idempotency,
            )
        elif status == DeliveryStatus.RETRYABLE_FAILURE:
            return NotificationDeliveryResult(
                status=DeliveryStatus.RETRYABLE_FAILURE,
                error_message="Simulated temporary network/provider failure",
                supports_idempotency=self.supports_idempotency,
            )
        elif status == DeliveryStatus.PERMANENT_FAILURE:
            return NotificationDeliveryResult(
                status=DeliveryStatus.PERMANENT_FAILURE,
                error_message="Simulated invalid recipient or unrecoverable error",
                supports_idempotency=self.supports_idempotency,
            )
        elif status == DeliveryStatus.AMBIGUOUS:
            return NotificationDeliveryResult(
                status=DeliveryStatus.AMBIGUOUS,
                error_message="Simulated timeout: request sent but response unconfirmed",
                supports_idempotency=self.supports_idempotency,
            )
        else:
            return NotificationDeliveryResult(
                status=DeliveryStatus.PERMANENT_FAILURE,
                error_message=f"Unknown status: {status}",
                supports_idempotency=self.supports_idempotency,
            )
