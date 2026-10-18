"""Thread-safe In-Memory Session Repository (Phase 3.2)."""

from __future__ import annotations

import copy
from datetime import datetime, timedelta, timezone
import threading
from typing import Any
import uuid

from cloud.db.base import (
    ClaimError,
    IdempotencyConflictError,
    RepositoryError,
    SessionRepository,
    StaleClaimError,
    compute_plan_fingerprint,
)
from local.agent.reasoning.staging import ActionPlan
from shared.schemas.commit import ClaimedSession, CommitResult



class InMemorySessionRepository(SessionRepository):
    """Thread-safe in-memory session repository for local execution, mocking, and tests."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        # approval_id -> plan record dict
        self._plans: dict[str, dict[str, Any]] = {}
        # list of session record dicts
        self._sessions: list[dict[str, Any]] = []
        # device_id -> device record dict
        self._devices: dict[str, dict[str, Any]] = {}

    def atomic_commit_plan(self, plan: ActionPlan) -> CommitResult:
        """Atomically persist an ActionPlan in memory with idempotency and conflict checking."""
        if not plan or not isinstance(plan, ActionPlan):
            raise RepositoryError("A valid ActionPlan instance is required.")

        if not plan.approval_id or not plan.approval_id.strip():
            raise RepositoryError("approval_id must be a non-empty string.")

        if not plan.actions:
            raise RepositoryError("ActionPlan must contain at least one staged action.")

        with self._lock:
            fingerprint = compute_plan_fingerprint(plan)

            # Check if approval_id was already committed
            if plan.approval_id in self._plans:
                existing = self._plans[plan.approval_id]
                if existing["fingerprint"] == fingerprint:
                    return CommitResult(
                        approval_id=plan.approval_id,
                        sessions_created=existing["total_sessions"],
                        is_idempotent_replay=True,
                    )
                raise IdempotencyConflictError(
                    f"approval_id '{plan.approval_id}' was already committed with different logical actions."
                )

            # Stage records in temporary buffer for atomic commit
            new_sessions: list[dict[str, Any]] = []
            now_utc = datetime.now(timezone.utc)

            for action in plan.actions:
                # Basic invariant verification
                if action.duration_mins <= 0:
                    raise RepositoryError(
                        f"Action '{action.task_name}' has non-positive duration ({action.duration_mins})."
                    )
                if action.end <= action.start:
                    raise RepositoryError(
                        f"Action '{action.task_name}' end time must be strictly after start time."
                    )

                session_record = {
                    "id": str(uuid.uuid4()),
                    "approval_id": plan.approval_id,
                    "task_name": str(action.task_name),
                    "start_time": action.start.astimezone(timezone.utc),
                    "end_time": action.end.astimezone(timezone.utc),
                    "duration_mins": int(action.duration_mins),
                    "notification_status": "pending",
                    "claimed_at": None,
                    "claim_expires_at": None,
                    "claim_token": None,
                    "claim_owner": None,
                    "delivery_attempts": 0,
                    "last_attempt_at": None,
                    "next_retry_at": None,
                    "last_failure_reason": None,
                    "last_failure_at": None,
                    "delivered_at": None,
                    "recipient": action.recipient,
                    "created_at": now_utc,
                }
                new_sessions.append(session_record)

            # Commit both plan and session records atomically into repository state
            self._plans[plan.approval_id] = {
                "approval_id": plan.approval_id,
                "fingerprint": fingerprint,
                "total_sessions": len(new_sessions),
                "status": "EXECUTED",
                "created_at": now_utc,
            }
            self._sessions.extend(new_sessions)

            return CommitResult(
                approval_id=plan.approval_id,
                sessions_created=len(new_sessions),
                is_idempotent_replay=False,
            )

    def get_by_approval_id(self, approval_id: str) -> CommitResult | None:
        """Retrieve existing commit result for an approval_id if present."""
        if not approval_id or not approval_id.strip():
            raise RepositoryError("approval_id must be a non-empty string.")

        with self._lock:
            existing = self._plans.get(approval_id)
            if existing is None:
                return None

            return CommitResult(
                approval_id=existing["approval_id"],
                sessions_created=existing["total_sessions"],
                is_idempotent_replay=True,
            )

    def claim_due_sessions(
        self,
        now_utc: datetime | None = None,
        batch_size: int = 10,
        lease_seconds: int = 300,
        worker_id: str | None = None,
    ) -> list[ClaimedSession]:
        """Atomically claim due sessions whose start_time <= now_utc or whose lease expired."""
        if batch_size <= 0:
            raise RepositoryError("batch_size must be a positive integer.")
        if lease_seconds <= 0:
            raise RepositoryError("lease_seconds must be a positive integer.")

        now = now_utc or datetime.now(timezone.utc)
        if now.tzinfo is None:
            raise RepositoryError("now_utc must be timezone-aware.")
        now = now.astimezone(timezone.utc)

        actual_worker_id = worker_id or f"in-mem-worker-{uuid.uuid4()}"

        with self._lock:
            eligible: list[dict[str, Any]] = []
            for s in self._sessions:
                status = s.get("notification_status")
                start_time = s.get("start_time")
                claim_expires_at = s.get("claim_expires_at")
                next_retry_at = s.get("next_retry_at")

                # Pending sessions are eligible if due and past any scheduled retry backoff
                if status == "pending" and start_time <= now and (next_retry_at is None or next_retry_at <= now):
                    eligible.append(s)
                elif status == "claimed" and claim_expires_at is not None and claim_expires_at <= now:
                    eligible.append(s)

            # Sort deterministically by (start_time, created_at)
            eligible.sort(key=lambda s: (s["start_time"], s["created_at"]))

            to_claim = eligible[:batch_size]
            claimed_results: list[ClaimedSession] = []

            for s in to_claim:
                token = str(uuid.uuid4())
                expires = now + timedelta(seconds=lease_seconds)

                s["notification_status"] = "claimed"
                s["claimed_at"] = now
                s["claim_expires_at"] = expires
                s["claim_token"] = token
                s["claim_owner"] = actual_worker_id

                claimed_results.append(
                    ClaimedSession(
                        session_id=s["id"],
                        approval_id=s["approval_id"],
                        task_name=s["task_name"],
                        start_time=s["start_time"],
                        end_time=s["end_time"],
                        duration_mins=s["duration_mins"],
                        notification_status=s["notification_status"],
                        claimed_at=s["claimed_at"],
                        claim_expires_at=s["claim_expires_at"],
                        claim_token=s["claim_token"],
                        claim_owner=s["claim_owner"],
                        delivery_attempts=s.get("delivery_attempts", 0),
                        last_attempt_at=s.get("last_attempt_at"),
                        next_retry_at=s.get("next_retry_at"),
                        last_failure_reason=s.get("last_failure_reason"),
                        last_failure_at=s.get("last_failure_at"),
                        delivered_at=s.get("delivered_at"),
                        recipient=s.get("recipient"),
                    )
                )

            return claimed_results

    def release_session_claim(self, session_id: str, claim_token: str) -> bool:
        """Atomically release a claimed session back to pending if claim token matches."""
        if not session_id or not session_id.strip():
            raise RepositoryError("session_id must be a non-empty string.")
        if not claim_token or not claim_token.strip():
            raise RepositoryError("claim_token must be a non-empty string.")

        with self._lock:
            target = next((s for s in self._sessions if s["id"] == session_id), None)
            if target is None:
                return False

            if target.get("notification_status") != "claimed":
                return False

            if target.get("claim_token") != claim_token:
                raise StaleClaimError(
                    f"Stale claim token for session '{session_id}'. Current claim token does not match."
                )

            target["notification_status"] = "pending"
            target["claimed_at"] = None
            target["claim_expires_at"] = None
            target["claim_token"] = None
            target["claim_owner"] = None
            return True

    def record_delivery_success(
        self,
        session_id: str,
        claim_token: str,
        delivered_at: datetime | None = None,
    ) -> bool:
        """Atomically record confirmed delivery and transition session to delivered."""
        if not session_id or not session_id.strip():
            raise RepositoryError("session_id must be a non-empty string.")
        if not claim_token or not claim_token.strip():
            raise RepositoryError("claim_token must be a non-empty string.")

        deliv_time = delivered_at or datetime.now(timezone.utc)
        if deliv_time.tzinfo is None:
            raise RepositoryError("delivered_at must be timezone-aware.")
        deliv_time = deliv_time.astimezone(timezone.utc)

        with self._lock:
            target = next((s for s in self._sessions if s["id"] == session_id), None)
            if target is None:
                return False

            if target.get("notification_status") != "claimed":
                return False

            if target.get("claim_token") != claim_token:
                raise StaleClaimError(
                    f"Stale claim token for session '{session_id}'. Current claim token does not match."
                )

            target["notification_status"] = "delivered"
            target["delivered_at"] = deliv_time
            target["delivery_attempts"] = target.get("delivery_attempts", 0) + 1
            target["last_attempt_at"] = deliv_time
            target["claimed_at"] = None
            target["claim_expires_at"] = None
            target["claim_token"] = None
            target["claim_owner"] = None
            return True

    def record_delivery_retry(
        self,
        session_id: str,
        claim_token: str,
        reason: str,
        next_retry_at: datetime,
        attempt_at: datetime | None = None,
    ) -> bool:
        """Atomically record retryable delivery failure, schedule retry, and transition back to pending."""
        if not session_id or not session_id.strip():
            raise RepositoryError("session_id must be a non-empty string.")
        if not claim_token or not claim_token.strip():
            raise RepositoryError("claim_token must be a non-empty string.")
        if next_retry_at.tzinfo is None:
            raise RepositoryError("next_retry_at must be timezone-aware.")

        att_time = attempt_at or datetime.now(timezone.utc)
        if att_time.tzinfo is None:
            raise RepositoryError("attempt_at must be timezone-aware.")
        att_time = att_time.astimezone(timezone.utc)
        retry_time = next_retry_at.astimezone(timezone.utc)

        with self._lock:
            target = next((s for s in self._sessions if s["id"] == session_id), None)
            if target is None:
                return False

            if target.get("notification_status") != "claimed":
                return False

            if target.get("claim_token") != claim_token:
                raise StaleClaimError(
                    f"Stale claim token for session '{session_id}'. Current claim token does not match."
                )

            target["notification_status"] = "pending"
            target["delivery_attempts"] = target.get("delivery_attempts", 0) + 1
            target["last_attempt_at"] = att_time
            target["last_failure_reason"] = reason
            target["last_failure_at"] = att_time
            target["next_retry_at"] = retry_time
            target["claimed_at"] = None
            target["claim_expires_at"] = None
            target["claim_token"] = None
            target["claim_owner"] = None
            return True

    def record_delivery_failure(
        self,
        session_id: str,
        claim_token: str,
        reason: str,
        failed_at: datetime | None = None,
    ) -> bool:
        """Atomically record terminal delivery failure and transition session to failed."""
        if not session_id or not session_id.strip():
            raise RepositoryError("session_id must be a non-empty string.")
        if not claim_token or not claim_token.strip():
            raise RepositoryError("claim_token must be a non-empty string.")

        fail_time = failed_at or datetime.now(timezone.utc)
        if fail_time.tzinfo is None:
            raise RepositoryError("failed_at must be timezone-aware.")
        fail_time = fail_time.astimezone(timezone.utc)

        with self._lock:
            target = next((s for s in self._sessions if s["id"] == session_id), None)
            if target is None:
                return False

            if target.get("notification_status") != "claimed":
                return False

            if target.get("claim_token") != claim_token:
                raise StaleClaimError(
                    f"Stale claim token for session '{session_id}'. Current claim token does not match."
                )

            target["notification_status"] = "failed"
            target["delivery_attempts"] = target.get("delivery_attempts", 0) + 1
            target["last_attempt_at"] = fail_time
            target["last_failure_reason"] = reason
            target["last_failure_at"] = fail_time
            target["claimed_at"] = None
            target["claim_expires_at"] = None
            target["claim_token"] = None
            target["claim_owner"] = None
            return True


    def get_stored_sessions(self, approval_id: str) -> list[dict[str, Any]]:
        """Return a copy of stored sessions for an approval_id (inspection / test utility)."""
        with self._lock:
            matching = [s for s in self._sessions if s["approval_id"] == approval_id]
            return copy.deepcopy(matching)

    def upsert_device(
        self,
        device_id: str,
        push_token: str,
        platform: str = "unknown",
    ) -> dict[str, Any]:
        """Atomically upsert a device registration in memory."""
        if not device_id or not isinstance(device_id, str) or not device_id.strip():
            raise RepositoryError("device_id must be a non-empty string.")
        if not push_token or not isinstance(push_token, str) or not push_token.strip():
            raise RepositoryError("push_token must be a non-empty string.")

        clean_device_id = device_id.strip()
        clean_push_token = push_token.strip()
        clean_platform = (platform or "unknown").strip().lower()

        now_utc = datetime.now(timezone.utc)

        with self._lock:
            existing = self._devices.get(clean_device_id)
            if existing is not None:
                existing["push_token"] = clean_push_token
                existing["platform"] = clean_platform
                existing["updated_at"] = now_utc
            else:
                self._devices[clean_device_id] = {
                    "device_id": clean_device_id,
                    "push_token": clean_push_token,
                    "platform": clean_platform,
                    "created_at": now_utc,
                    "updated_at": now_utc,
                }

            return {
                "status": "registered",
                "device_id": clean_device_id,
                "push_token": clean_push_token,
                "platform": clean_platform,
                "registered_at": now_utc,
            }

    def get_device(self, device_id: str) -> dict[str, Any] | None:
        """Retrieve a device record by device_id if present."""
        if not device_id or not isinstance(device_id, str) or not device_id.strip():
            raise RepositoryError("device_id must be a non-empty string.")

        with self._lock:
            record = self._devices.get(device_id.strip())
            if record is None:
                return None
            return copy.deepcopy(record)

    def clear(self) -> None:
        """Clear all in-memory repository state."""
        with self._lock:
            self._plans.clear()
            self._sessions.clear()
            self._devices.clear()

