"""Base repository interfaces, exceptions, and fingerprint computation (Phase 3.2)."""

from __future__ import annotations

from abc import ABC, abstractmethod
from datetime import datetime, timezone
import hashlib
import json
import logging
from typing import Any

from shared.schemas.commit import ActionPlan, ClaimedSession, CommitResult


logger = logging.getLogger(__name__)


class RepositoryError(Exception):
    """Base exception for repository operations."""
    pass


class IdempotencyConflictError(RepositoryError):
    """Raised when an approval_id is submitted with differing logical action payloads."""
    pass


class ClaimError(RepositoryError):
    """Base exception for session claiming operations (Phase 3.4)."""
    pass


class StaleClaimError(ClaimError):
    """Raised when an operation is attempted with an expired or mismatched claim token."""
    pass



def compute_plan_fingerprint(plan: ActionPlan) -> str:
    """Compute a deterministic SHA-256 fingerprint of the logical plan payload.

    Excludes locally generated action_ids and normalizes datetimes to UTC ISO 8601 strings.
    Guarantees that equivalent timezone representations of the same instants produce
    identical fingerprints, while any change in action type, task name, start, end,
    duration, count, or order alters the fingerprint.
    """
    items: list[dict[str, Any]] = []
    for action in plan.actions:
        start_utc = action.start.astimezone(timezone.utc).isoformat()
        end_utc = action.end.astimezone(timezone.utc).isoformat()
        items.append({
            "action_type": action.action_type.value,
            "duration_mins": action.duration_mins,
            "end": end_utc,
            "recipient": action.recipient,
            "start": start_utc,
            "task_name": action.task_name,
        })

    canonical_json = json.dumps(items, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical_json.encode("utf-8")).hexdigest()


class SessionRepository(ABC):
    """Abstract interface for session persistence and plan commit operations."""

    @abstractmethod
    def atomic_commit_plan(self, plan: ActionPlan) -> CommitResult:
        """Atomically persist an ActionPlan with idempotency and conflict checking.

        Args:
            plan: Validated ActionPlan from Phase 2.6.

        Returns:
            CommitResult indicating sessions created and whether it was an idempotent replay.

        Raises:
            IdempotencyConflictError: If approval_id was previously committed with different actions.
            RepositoryError: If database or validation error occurs.
        """
        ...

    @abstractmethod
    def get_by_approval_id(self, approval_id: str) -> CommitResult | None:
        """Retrieve existing commit result for an approval_id if present.

        Args:
            approval_id: The approval identifier.

        Returns:
            CommitResult if found, or None if not committed.

        Raises:
            RepositoryError: If query fails.
        """
        ...

    @abstractmethod
    def claim_due_sessions(
        self,
        now_utc: datetime | None = None,
        batch_size: int = 10,
        lease_seconds: int = 300,
        worker_id: str | None = None,
    ) -> list[ClaimedSession]:
        """Atomically claim due sessions whose start_time <= now_utc or whose lease expired.

        Args:
            now_utc: Timezone-aware cutoff instant (defaults to current UTC time).
            batch_size: Maximum number of sessions to claim in this batch (must be > 0).
            lease_seconds: Claim lease duration in seconds (must be > 0).
            worker_id: Identifier of the worker claiming the sessions.

        Returns:
            List of ClaimedSession objects representing sessions successfully claimed.

        Raises:
            RepositoryError: If database or validation error occurs.
        """
        ...

    @abstractmethod
    def release_session_claim(self, session_id: str, claim_token: str) -> bool:
        """Atomically release a claimed session back to pending if claim token matches.

        Args:
            session_id: Unique identifier of the session.
            claim_token: The claim token issued when the session was claimed.

        Returns:
            True if session claim was released; False if session was not found.

        Raises:
            StaleClaimError: If session is claimed by another worker or claim token is stale.
            RepositoryError: If database error occurs.
        """
        ...

    @abstractmethod
    def record_delivery_success(
        self,
        session_id: str,
        claim_token: str,
        delivered_at: datetime | None = None,
    ) -> bool:
        """Atomically record confirmed successful delivery and mark session delivered.

        Args:
            session_id: Unique identifier of the session.
            claim_token: The claim token issued when the session was claimed.
            delivered_at: Optional confirmed delivery timestamp (defaults to current UTC time).

        Returns:
            True if state was successfully updated; False if session was not found.

        Raises:
            StaleClaimError: If claim token does not match active claim.
            RepositoryError: If database error occurs.
        """
        ...

    @abstractmethod
    def record_delivery_retry(
        self,
        session_id: str,
        claim_token: str,
        reason: str,
        next_retry_at: datetime,
        attempt_at: datetime | None = None,
    ) -> bool:
        """Atomically record retryable delivery failure, schedule next attempt, and return to pending.

        Args:
            session_id: Unique identifier of the session.
            claim_token: The claim token issued when the session was claimed.
            reason: Sanitized failure category/reason.
            next_retry_at: Earliest timestamp when session becomes eligible for re-claiming.
            attempt_at: Optional attempt timestamp.

        Returns:
            True if state was successfully updated; False if session was not found.

        Raises:
            StaleClaimError: If claim token does not match active claim.
            RepositoryError: If database error occurs.
        """
        ...

    @abstractmethod
    def record_delivery_failure(
        self,
        session_id: str,
        claim_token: str,
        reason: str,
        failed_at: datetime | None = None,
    ) -> bool:
        """Atomically record terminal delivery failure and mark session failed.

        Args:
            session_id: Unique identifier of the session.
            claim_token: The claim token issued when the session was claimed.
            reason: Sanitized failure category/reason.
            failed_at: Optional failure timestamp.

        Returns:
            True if state was successfully updated; False if session was not found.

        Raises:
            StaleClaimError: If claim token does not match active claim.
            RepositoryError: If database error occurs.
        """
        ...

    def upsert_device(
        self,
        device_id: str,
        push_token: str,
        platform: str = "unknown",
        device_name: str | None = None,
        public_key: str | None = None,
    ) -> dict[str, Any]:
        """Upsert a device registration record with updated push token, metadata, and timestamp.

        Args:
            device_id: Unique device identifier.
            push_token: Valid Expo push token.
            platform: Client platform ('ios', 'android', 'web', 'unknown').
            device_name: Optional human-readable device name.
            public_key: Optional client public key.

        Returns:
            Dict containing registered device information.

        Raises:
            RepositoryError: If database or validation error occurs.
        """
        raise NotImplementedError("upsert_device is not implemented for this repository.")

    def get_device(self, device_id: str) -> dict[str, Any] | None:
        """Retrieve a device record by device_id if present.

        Args:
            device_id: Unique device identifier.

        Returns:
            Dict containing device record (including device_name, public_key) or None if not registered.

        Raises:
            RepositoryError: If query fails.
        """
        raise NotImplementedError("get_device is not implemented for this repository.")

    def create_pairing_session(
        self,
        pairing_token: str,
        pairing_code: str,
        secondary_device_id: str,
        secondary_device_name: str | None,
        platform: str,
        public_key: str | None,
        expires_at: datetime,
    ) -> dict[str, Any]:
        """Create an ephemeral device pairing session for Signal-style QR / Code login."""
        raise NotImplementedError("create_pairing_session is not implemented.")

    def get_pairing_session(self, pairing_token: str) -> dict[str, Any] | None:
        """Retrieve an ephemeral pairing session by its secret pairing_token."""
        raise NotImplementedError("get_pairing_session is not implemented.")

    def get_pairing_session_by_code(self, pairing_code: str) -> dict[str, Any] | None:
        """Retrieve an active pairing session by its human-readable code (e.g. PA-XXXX)."""
        raise NotImplementedError("get_pairing_session_by_code is not implemented.")

    def approve_pairing_session(
        self,
        pairing_token: str,
        primary_device_id: str,
        signature: str,
        sync_payload: str,
    ) -> dict[str, Any] | None:
        """Approve a pairing session with the primary device's cryptographic signature and sync payload."""
        raise NotImplementedError("approve_pairing_session is not implemented.")

    def list_linked_devices(self, primary_device_id: str) -> list[dict[str, Any]]:
        """List all active companion devices linked to this primary controller device."""
        raise NotImplementedError("list_linked_devices is not implemented.")

    def revoke_linked_device(self, primary_device_id: str, secondary_device_id: str) -> bool:
        """Revoke a linked companion device so it can no longer act as a secondary controller.

        Implementations must also purge pending sync envelopes for the revoked device.
        """
        raise NotImplementedError("revoke_linked_device is not implemented.")

    def is_device_pair_linked(self, primary_device_id: str, secondary_device_id: str) -> bool:
        """Return True iff an active link exists for (primary_device_id, secondary_device_id)."""
        raise NotImplementedError("is_device_pair_linked is not implemented.")

    def enqueue_sync_envelopes(self, envelopes: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Persist opaque E2EE sync envelopes with monotonic server_seq and envelope_id idempotency."""
        raise NotImplementedError("enqueue_sync_envelopes is not implemented.")

    def pull_sync_envelopes(
        self,
        recipient_device_id: str,
        after_seq: int = 0,
        limit: int = 50,
        now_utc: datetime | None = None,
    ) -> list[dict[str, Any]]:
        """Return non-expired sync envelopes for recipient_device_id with server_seq > after_seq."""
        raise NotImplementedError("pull_sync_envelopes is not implemented.")

    def ack_sync_envelopes(self, recipient_device_id: str, envelope_ids: list[str]) -> int:
        """Delete acknowledged sync envelopes scoped to recipient_device_id and return count."""
        raise NotImplementedError("ack_sync_envelopes is not implemented.")

    def purge_sync_envelopes_for_device(self, device_id: str) -> int:
        """Delete all sync envelopes where sender_device_id or recipient_device_id matches device_id."""
        raise NotImplementedError("purge_sync_envelopes_for_device is not implemented.")



