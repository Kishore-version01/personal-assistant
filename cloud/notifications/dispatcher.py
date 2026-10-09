"""Notification dispatcher and retry policy coordination (Phase 3.5)."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta, timezone
import logging
from typing import Any

from cloud.db.base import RepositoryError, SessionRepository, StaleClaimError
from cloud.notifications.provider import (
    DeliveryStatus,
    NotificationDeliveryRequest,
    NotificationDeliveryResult,
    NotificationProvider,
)
from shared.schemas.commit import ClaimedSession

logger = logging.getLogger("cloud.notifications.dispatcher")


class RetryPolicy:
    """Configurable, deterministic exponential backoff retry policy for notification delivery."""

    def __init__(
        self,
        max_attempts: int = 3,
        initial_backoff_seconds: float = 10.0,
        backoff_multiplier: float = 2.0,
        max_backoff_seconds: float = 300.0,
    ) -> None:
        if max_attempts < 1:
            raise ValueError(f"max_attempts must be at least 1, got {max_attempts}")
        if initial_backoff_seconds <= 0:
            raise ValueError(
                f"initial_backoff_seconds must be positive, got {initial_backoff_seconds}"
            )
        if backoff_multiplier < 1.0:
            raise ValueError(
                f"backoff_multiplier must be >= 1.0, got {backoff_multiplier}"
            )
        if max_backoff_seconds < initial_backoff_seconds:
            raise ValueError(
                f"max_backoff_seconds ({max_backoff_seconds}) cannot be less than initial_backoff_seconds ({initial_backoff_seconds})"
            )

        self.max_attempts = max_attempts
        self.initial_backoff_seconds = initial_backoff_seconds
        self.backoff_multiplier = backoff_multiplier
        self.max_backoff_seconds = max_backoff_seconds

    def calculate_backoff_seconds(self, attempt: int) -> float:
        """Calculate exponential backoff delay for the given 1-indexed attempt number.

        Args:
            attempt: Attempt count (e.g. 1 after first failure).

        Returns:
            Delay in seconds bounded by max_backoff_seconds.
        """
        if attempt <= 1:
            return self.initial_backoff_seconds

        delay = self.initial_backoff_seconds * (self.backoff_multiplier ** (attempt - 1))
        return min(delay, self.max_backoff_seconds)


class NotificationDispatcher:
    """Coordinates notification delivery through provider and updates repository delivery state.

    Guarantees:
    - Never calls LLMs or external services directly outside the injected provider.
    - Validates claim ownership on every persistent state change via repository RPCs.
    - Respects retry policy and idempotency contracts for ambiguous delivery results.
    - Isolates batch session processing so one failure does not halt unrelated sessions.
    - Sanitizes operational logs (no claim tokens, secrets, or raw user message text).
    """

    def __init__(
        self,
        repository: SessionRepository,
        provider: NotificationProvider,
        retry_policy: RetryPolicy | None = None,
        default_recipient: str | None = None,
        clock: Callable[[], datetime] | None = None,
        require_recipient: bool = False,
    ) -> None:
        self.repository = repository
        self.provider = provider
        self.retry_policy = retry_policy or RetryPolicy()
        self.default_recipient = default_recipient
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.require_recipient = require_recipient

    def build_idempotency_key(self, session: ClaimedSession) -> str:
        """Derive a stable, deterministic idempotency key for the logical notification.

        Retries of the same session reuse this identical key to guarantee
        safe provider-level de-duplication.
        """
        return f"session-notify-{session.session_id}"

    def build_delivery_request(self, session: ClaimedSession) -> NotificationDeliveryRequest:
        """Construct structured notification request from claimed session data."""
        recipient = session.recipient
        if recipient is None and not self.require_recipient:
            recipient = self.default_recipient

        return NotificationDeliveryRequest(
            session_id=session.session_id,
            approval_id=session.approval_id,
            task_name=session.task_name,
            start_time=session.start_time,
            end_time=session.end_time,
            duration_mins=session.duration_mins,
            idempotency_key=self.build_idempotency_key(session),
            recipient=recipient,
            title="Upcoming Scheduled Session",
            body=f"Session '{session.task_name}' is scheduled from {session.start_time.isoformat()} to {session.end_time.isoformat()}.",
            metadata={
                "delivery_attempts": session.delivery_attempts,
            },
        )

    async def dispatch_claimed_session(
        self,
        session: ClaimedSession,
    ) -> NotificationDeliveryResult:
        """Deliver a notification for a claimed session and persist the resulting lifecycle state.

        Args:
            session: ClaimedSession owned by current worker under active lease.

        Returns:
            NotificationDeliveryResult from the provider.
        """
        now = self.clock()

        # Check if recipient is missing on a path where recipient is required
        effective_recipient = session.recipient or (
            self.default_recipient if not self.require_recipient else None
        )
        if self.require_recipient and (not effective_recipient or not effective_recipient.strip()):
            logger.warning(
                "Session %s missing required recipient on notification delivery path",
                session.session_id,
            )
            self.repository.record_delivery_failure(
                session_id=session.session_id,
                claim_token=session.claim_token,
                reason="PERMANENT_FAILURE: missing_or_invalid_recipient",
                failed_at=now,
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.PERMANENT_FAILURE,
                error_message="Missing required recipient",
                supports_idempotency=True,
            )

        request = self.build_delivery_request(session)

        try:
            result = await self.provider.deliver(request)
        except Exception as exc:
            logger.warning(
                "Notification provider raised unexpected exception for session %s: %s",
                session.session_id,
                type(exc).__name__,
            )
            # Treat unhandled provider exceptions as ambiguous failure
            result = NotificationDeliveryResult(
                status=DeliveryStatus.AMBIGUOUS,
                error_message=f"Provider raised {type(exc).__name__}",
                supports_idempotency=True,
            )

        # Interpret delivery outcome and persist state atomically
        try:
            if result.status == DeliveryStatus.SUCCESS:
                logger.info("Delivery confirmed for session %s", session.session_id)
                self.repository.record_delivery_success(
                    session_id=session.session_id,
                    claim_token=session.claim_token,
                    delivered_at=now,
                )

            elif result.status == DeliveryStatus.RETRYABLE_FAILURE or (
                result.status == DeliveryStatus.AMBIGUOUS and result.supports_idempotency
            ):
                next_attempt_number = session.delivery_attempts + 1
                if next_attempt_number < self.retry_policy.max_attempts:
                    backoff = self.retry_policy.calculate_backoff_seconds(next_attempt_number)
                    next_retry_at = now + timedelta(seconds=backoff)
                    reason = result.error_message or (
                        "ambiguous_timeout"
                        if result.status == DeliveryStatus.AMBIGUOUS
                        else "retryable_failure"
                    )
                    logger.info(
                        "Delivery retry scheduled for session %s (attempt %d/%d, delay %.1fs)",
                        session.session_id,
                        next_attempt_number,
                        self.retry_policy.max_attempts,
                        backoff,
                    )
                    self.repository.record_delivery_retry(
                        session_id=session.session_id,
                        claim_token=session.claim_token,
                        reason=reason[:255],
                        next_retry_at=next_retry_at,
                        attempt_at=now,
                    )
                else:
                    reason = f"MAX_ATTEMPTS_EXCEEDED: {result.error_message or result.status.value}"
                    logger.warning(
                        "Delivery failed permanently for session %s: max attempts reached (%d)",
                        session.session_id,
                        self.retry_policy.max_attempts,
                    )
                    self.repository.record_delivery_failure(
                        session_id=session.session_id,
                        claim_token=session.claim_token,
                        reason=reason[:255],
                        failed_at=now,
                    )

            elif result.status == DeliveryStatus.PERMANENT_FAILURE:
                reason = f"PERMANENT_FAILURE: {result.error_message or 'unrecoverable_error'}"
                logger.warning(
                    "Permanent delivery failure for session %s",
                    session.session_id,
                )
                self.repository.record_delivery_failure(
                    session_id=session.session_id,
                    claim_token=session.claim_token,
                    reason=reason[:255],
                    failed_at=now,
                )

            elif result.status == DeliveryStatus.AMBIGUOUS and not result.supports_idempotency:
                # Without provider idempotency, retrying risks duplicate delivery. Mark failed.
                reason = "AMBIGUOUS_NON_IDEMPOTENT: delivery unconfirmed and provider does not support idempotency"
                logger.warning(
                    "Ambiguous unconfirmed delivery for session %s without idempotency support",
                    session.session_id,
                )
                self.repository.record_delivery_failure(
                    session_id=session.session_id,
                    claim_token=session.claim_token,
                    reason=reason[:255],
                    failed_at=now,
                )

        except StaleClaimError:
            logger.warning(
                "Stale claim token rejected when updating delivery state for session %s",
                session.session_id,
            )
        except RepositoryError as exc:
            logger.error(
                "Repository error when updating delivery state for session %s: %s",
                session.session_id,
                str(exc),
            )

        return result

    async def dispatch_batch(
        self,
        sessions: list[ClaimedSession],
    ) -> list[NotificationDeliveryResult]:
        """Dispatch a bounded batch of claimed sessions independently.

        Ensures that a failure on one session does not halt or affect processing of others.
        """
        results: list[NotificationDeliveryResult] = []
        for session in sessions:
            try:
                res = await self.dispatch_claimed_session(session)
                results.append(res)
            except Exception as exc:
                logger.error(
                    "Unexpected error during delivery dispatch for session %s: %s",
                    session.session_id,
                    type(exc).__name__,
                )
                results.append(
                    NotificationDeliveryResult(
                        status=DeliveryStatus.PERMANENT_FAILURE,
                        error_message=f"Dispatch error: {type(exc).__name__}",
                        supports_idempotency=True,
                    )
                )
        return results


def get_notification_provider() -> NotificationProvider:
    """Resolve configured notification provider with fail-closed production protection."""
    from cloud.config.settings import cloud_settings
    from cloud.notifications.provider import FakeNotificationProvider

    if not cloud_settings.is_production_provider_valid:
        raise RuntimeError(
            "Production environment requires a real configured notification provider; "
            f"'{cloud_settings.NOTIFICATION_PROVIDER}' is not permitted in production."
        )

    provider_name = (cloud_settings.NOTIFICATION_PROVIDER or "fake").lower()
    if provider_name == "fake":
        return FakeNotificationProvider()
    else:
        raise ValueError(f"Unsupported notification provider: {cloud_settings.NOTIFICATION_PROVIDER}")


def get_notification_dispatcher(
    repository: SessionRepository | None = None,
    provider: NotificationProvider | None = None,
) -> NotificationDispatcher:
    """Create a NotificationDispatcher with settings-driven retry policy and provider."""
    from cloud.api.dependencies import get_session_repository
    from cloud.config.settings import cloud_settings

    repo = repository or get_session_repository()
    prov = provider or get_notification_provider()
    retry_policy = RetryPolicy(
        max_attempts=cloud_settings.NOTIFICATION_MAX_ATTEMPTS,
        initial_backoff_seconds=cloud_settings.NOTIFICATION_INITIAL_BACKOFF_SECONDS,
        backoff_multiplier=cloud_settings.NOTIFICATION_BACKOFF_MULTIPLIER,
        max_backoff_seconds=cloud_settings.NOTIFICATION_MAX_BACKOFF_SECONDS,
    )
    return NotificationDispatcher(
        repository=repo,
        provider=prov,
        retry_policy=retry_policy,
        default_recipient=cloud_settings.DEFAULT_NOTIFICATION_RECIPIENT or None,
        require_recipient=getattr(cloud_settings, "REQUIRE_NOTIFICATION_RECIPIENT", False),
    )
