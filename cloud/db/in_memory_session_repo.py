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
from shared.schemas.commit import ActionPlan, ClaimedSession, CommitResult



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
        # pairing_token -> pairing session dict
        self._pairing_sessions: dict[str, dict[str, Any]] = {}
        # primary_device_id -> list of linked secondary device dicts
        self._linked_devices: dict[str, list[dict[str, Any]]] = {}
        # E2EE sync envelopes and monotonic sequence counter (Phase 5.2)
        self._sync_envelopes: list[dict[str, Any]] = []
        self._sync_seq_counter: int = 0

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
        device_name: str | None = None,
        public_key: str | None = None,
    ) -> dict[str, Any]:
        """Atomically upsert a device registration in memory."""
        if not device_id or not isinstance(device_id, str) or not device_id.strip():
            raise RepositoryError("device_id must be a non-empty string.")
        if not push_token or not isinstance(push_token, str) or not push_token.strip():
            raise RepositoryError("push_token must be a non-empty string.")

        clean_device_id = device_id.strip()
        clean_push_token = push_token.strip()
        clean_platform = (platform or "unknown").strip().lower()
        clean_device_name = device_name.strip() if isinstance(device_name, str) and device_name.strip() else None
        clean_public_key = public_key.strip() if isinstance(public_key, str) and public_key.strip() else None

        now_utc = datetime.now(timezone.utc)

        with self._lock:
            existing = self._devices.get(clean_device_id)
            if existing is not None:
                existing["push_token"] = clean_push_token
                existing["platform"] = clean_platform
                existing["device_name"] = clean_device_name
                existing["public_key"] = clean_public_key
                existing["updated_at"] = now_utc
                reg_at = existing.get("registered_at", existing.get("created_at", now_utc))
            else:
                self._devices[clean_device_id] = {
                    "device_id": clean_device_id,
                    "push_token": clean_push_token,
                    "platform": clean_platform,
                    "device_name": clean_device_name,
                    "public_key": clean_public_key,
                    "registered_at": now_utc,
                    "created_at": now_utc,
                    "updated_at": now_utc,
                }
                reg_at = now_utc

            return {
                "status": "registered",
                "device_id": clean_device_id,
                "push_token": clean_push_token,
                "platform": clean_platform,
                "device_name": clean_device_name,
                "public_key": clean_public_key,
                "registered_at": reg_at,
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
        now_utc = datetime.now(timezone.utc)
        record = {
            "pairing_token": pairing_token.strip(),
            "pairing_code": pairing_code.strip().upper(),
            "secondary_device_id": secondary_device_id.strip(),
            "secondary_device_name": secondary_device_name.strip() if secondary_device_name else None,
            "platform": platform.strip().lower(),
            "public_key": public_key.strip() if public_key else None,
            "status": "pending",
            "primary_device_id": None,
            "signature": None,
            "sync_payload": None,
            "expires_at": expires_at,
            "created_at": now_utc,
        }
        with self._lock:
            self._pairing_sessions[pairing_token.strip()] = record
            return copy.deepcopy(record)

    def get_pairing_session(self, pairing_token: str) -> dict[str, Any] | None:
        """Retrieve an ephemeral pairing session by its secret pairing_token."""
        now_utc = datetime.now(timezone.utc)
        with self._lock:
            session = self._pairing_sessions.get(pairing_token.strip())
            if not session:
                return None
            # Auto-expire if past deadline and still pending
            if session["status"] == "pending" and now_utc > session["expires_at"]:
                session["status"] = "expired"
            return copy.deepcopy(session)

    def get_pairing_session_by_code(self, pairing_code: str) -> dict[str, Any] | None:
        """Retrieve an active pairing session by its human-readable code (e.g. PA-XXXX)."""
        clean_code = pairing_code.strip().upper()
        now_utc = datetime.now(timezone.utc)
        with self._lock:
            for session in self._pairing_sessions.values():
                if session["pairing_code"] == clean_code:
                    if session["status"] == "pending" and now_utc > session["expires_at"]:
                        session["status"] = "expired"
                    return copy.deepcopy(session)
            return None

    def approve_pairing_session(
        self,
        pairing_token: str,
        primary_device_id: str,
        signature: str,
        sync_payload: str,
    ) -> dict[str, Any] | None:
        """Approve a pairing session with the primary device's cryptographic signature and sync payload."""
        now_utc = datetime.now(timezone.utc)
        with self._lock:
            session = self._pairing_sessions.get(pairing_token.strip())
            if not session:
                return None

            if session["status"] != "pending":
                return copy.deepcopy(session)

            if now_utc > session["expires_at"]:
                session["status"] = "expired"
                return copy.deepcopy(session)

            session["status"] = "approved"
            session["primary_device_id"] = primary_device_id.strip()
            session["signature"] = signature.strip()
            session["sync_payload"] = sync_payload.strip()

            # Record in linked devices table
            prim_id = primary_device_id.strip()
            if prim_id not in self._linked_devices:
                self._linked_devices[prim_id] = []

            # Deduplicate by secondary_device_id
            sec_id = session["secondary_device_id"]
            self._linked_devices[prim_id] = [
                d for d in self._linked_devices[prim_id] if d["secondary_device_id"] != sec_id
            ]

            linked_record = {
                "primary_device_id": prim_id,
                "secondary_device_id": sec_id,
                "secondary_device_name": session["secondary_device_name"],
                "platform": session["platform"],
                "public_key": session["public_key"],
                "linked_at": now_utc,
                "last_active_at": now_utc,
            }
            self._linked_devices[prim_id].append(linked_record)

            return copy.deepcopy(session)

    def list_linked_devices(self, primary_device_id: str) -> list[dict[str, Any]]:
        """List all active companion devices linked to this primary controller device."""
        prim_id = primary_device_id.strip()
        with self._lock:
            records = self._linked_devices.get(prim_id, [])
            return copy.deepcopy(records)

    def revoke_linked_device(self, primary_device_id: str, secondary_device_id: str) -> bool:
        """Revoke a linked companion device and purge any pending sync envelopes for it."""
        prim_id = primary_device_id.strip()
        sec_id = secondary_device_id.strip()
        with self._lock:
            records = self._linked_devices.get(prim_id, [])
            initial_len = len(records)
            self._linked_devices[prim_id] = [
                d for d in records if d["secondary_device_id"] != sec_id
            ]
            self.purge_sync_envelopes_for_device(sec_id)
            return len(self._linked_devices[prim_id]) < initial_len

    def is_device_pair_linked(self, primary_device_id: str, secondary_device_id: str) -> bool:
        """Return True iff an active link exists for (primary_device_id, secondary_device_id)."""
        prim_id = primary_device_id.strip()
        sec_id = secondary_device_id.strip()
        with self._lock:
            records = self._linked_devices.get(prim_id, [])
            return any(d["secondary_device_id"] == sec_id for d in records)

    def enqueue_sync_envelopes(self, envelopes: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Persist opaque E2EE sync envelopes with monotonic server_seq and envelope_id idempotency."""
        now_utc = datetime.now(timezone.utc)
        results: list[dict[str, Any]] = []
        with self._lock:
            by_id = {e["envelope_id"]: e for e in self._sync_envelopes}
            for env in envelopes:
                env_id = env["envelope_id"]
                existing = by_id.get(env_id)
                if existing is not None:
                    results.append(copy.deepcopy(existing))
                    continue

                self._sync_seq_counter += 1
                record = {
                    "server_seq": self._sync_seq_counter,
                    "envelope_id": env_id,
                    "primary_device_id": env["primary_device_id"],
                    "sender_device_id": env["sender_device_id"],
                    "recipient_device_id": env["recipient_device_id"],
                    "nonce": env["nonce"],
                    "ciphertext": env["ciphertext"],
                    "signature": env["signature"],
                    "sender_created_at": env["sender_created_at"],
                    "expires_at": env["expires_at"],
                    "created_at": now_utc,
                }
                self._sync_envelopes.append(record)
                by_id[env_id] = record
                results.append(copy.deepcopy(record))
        return results

    def pull_sync_envelopes(
        self,
        recipient_device_id: str,
        after_seq: int = 0,
        limit: int = 50,
        now_utc: datetime | None = None,
    ) -> list[dict[str, Any]]:
        """Return non-expired sync envelopes for recipient_device_id with server_seq > after_seq."""
        cutoff = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
        clean_recipient = recipient_device_id.strip()
        with self._lock:
            matching = [
                copy.deepcopy(e)
                for e in self._sync_envelopes
                if e["recipient_device_id"] == clean_recipient
                and e["server_seq"] > after_seq
                and e["expires_at"].astimezone(timezone.utc) > cutoff
            ]
            matching.sort(key=lambda e: e["server_seq"])
            return matching[:limit]

    def ack_sync_envelopes(self, recipient_device_id: str, envelope_ids: list[str]) -> int:
        """Delete acknowledged sync envelopes scoped to recipient_device_id and return count."""
        if not envelope_ids:
            return 0
        clean_recipient = recipient_device_id.strip()
        target_ids = set(envelope_ids)
        with self._lock:
            before = len(self._sync_envelopes)
            self._sync_envelopes = [
                e
                for e in self._sync_envelopes
                if not (
                    e["recipient_device_id"] == clean_recipient
                    and e["envelope_id"] in target_ids
                )
            ]
            return before - len(self._sync_envelopes)

    def purge_sync_envelopes_for_device(self, device_id: str) -> int:
        """Delete all sync envelopes where sender_device_id or recipient_device_id matches device_id."""
        clean_id = device_id.strip()
        with self._lock:
            before = len(self._sync_envelopes)
            self._sync_envelopes = [
                e
                for e in self._sync_envelopes
                if e["sender_device_id"] != clean_id
                and e["recipient_device_id"] != clean_id
            ]
            return before - len(self._sync_envelopes)

    def clear(self) -> None:
        """Clear all in-memory repository state."""
        with self._lock:
            self._plans.clear()
            self._sessions.clear()
            self._devices.clear()
            self._pairing_sessions.clear()
            self._linked_devices.clear()
            self._sync_envelopes.clear()
            self._sync_seq_counter = 0

