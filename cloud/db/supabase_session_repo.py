"""Supabase PostgreSQL Session Repository (Phase 3.2)."""

from __future__ import annotations

from datetime import datetime, timezone
import os
import re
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
from cloud.db.in_memory_session_repo import InMemorySessionRepository
from shared.schemas.commit import ActionPlan, ClaimedSession, CommitResult



class SupabaseSessionRepository(SessionRepository):
    """Supabase-backed PostgreSQL session repository utilizing atomic RPC transactions."""

    def __init__(
        self,
        client: Any = None,
        supabase_url: str | None = None,
        supabase_key: str | None = None,
    ) -> None:
        self._fallback_pairing = InMemorySessionRepository()
        if client is not None:
            self.client = client
            return

        url = supabase_url or os.getenv("SUPABASE_URL")
        key = supabase_key or os.getenv("SUPABASE_SERVICE_ROLE_KEY") or os.getenv("SUPABASE_KEY")

        if not url or not key:
            raise RepositoryError(
                "Supabase configuration missing: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_KEY) must be provided or set in environment."
            )

        try:
            from cloud.db.supabase_client import create_supabase_client
            self.client = create_supabase_client(url, key)
        except Exception as e:
            raise RepositoryError(
                f"Failed to initialize Supabase client: {self._sanitize_error(e)}"
            ) from e

    def _sanitize_error(self, error: Exception | str) -> str:
        """Strip potential credentials or sensitive tokens from exception messages."""
        msg = str(error)
        # Redact potential JWT or secret tokens
        msg = re.sub(r"ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "[REDACTED_JWT]", msg)
        msg = re.sub(r"sb_(?:secret|publishable)_[A-Za-z0-9_\s-]+", "[REDACTED_SB_KEY]", msg)
        # Redact url credentials if present
        msg = re.sub(r"://[^:]+:[^@]+@", "://[REDACTED_CREDS]@", msg)
        return msg

    def atomic_commit_plan(self, plan: ActionPlan) -> CommitResult:
        """Atomically persist an ActionPlan via Supabase RPC with advisory lock and fingerprint check."""
        if not plan or not isinstance(plan, ActionPlan):
            raise RepositoryError("A valid ActionPlan instance is required.")

        if not plan.approval_id or not plan.approval_id.strip():
            raise RepositoryError("approval_id must be a non-empty string.")

        if not plan.actions:
            raise RepositoryError("ActionPlan must contain at least one staged action.")

        fingerprint = compute_plan_fingerprint(plan)

        sessions_payload: list[dict[str, Any]] = [
            {
                "task_name": action.task_name,
                "start": action.start.astimezone(timezone.utc).isoformat(),
                "end": action.end.astimezone(timezone.utc).isoformat(),
                "duration_mins": action.duration_mins,
                "notification_status": "pending",
                "recipient": action.recipient,
            }
            for action in plan.actions
        ]

        rpc_params = {
            "p_approval_id": plan.approval_id,
            "p_fingerprint": fingerprint,
            "p_sessions": sessions_payload,
        }

        try:
            response = self.client.rpc("commit_action_plan", rpc_params).execute()
        except Exception as e:
            error_str = str(e)
            if "IDEMPOTENCY_CONFLICT" in error_str:
                raise IdempotencyConflictError(
                    f"approval_id '{plan.approval_id}' was already committed with different logical actions."
                ) from e
            raise RepositoryError(
                f"Supabase RPC commit_action_plan failed: {self._sanitize_error(e)}"
            ) from e

        data = getattr(response, "data", None)
        if not isinstance(data, dict):
            raise RepositoryError(
                f"Unexpected RPC response format from commit_action_plan: {type(data).__name__}"
            )

        return CommitResult(
            approval_id=data["approval_id"],
            sessions_created=data["sessions_created"],
            is_idempotent_replay=data["is_idempotent_replay"],
        )

    def get_by_approval_id(self, approval_id: str) -> CommitResult | None:
        """Retrieve existing commit result for an approval_id if present."""
        if not approval_id or not approval_id.strip():
            raise RepositoryError("approval_id must be a non-empty string.")

        try:
            response = (
                self.client.table("action_plans")
                .select("approval_id, total_sessions")
                .eq("approval_id", approval_id)
                .execute()
            )
        except Exception as e:
            raise RepositoryError(
                f"Supabase query for approval_id failed: {self._sanitize_error(e)}"
            ) from e

        data = getattr(response, "data", None)
        if not data or not isinstance(data, list):
            return None

        row = data[0]
        return CommitResult(
            approval_id=row["approval_id"],
            sessions_created=row["total_sessions"],
            is_idempotent_replay=True,
        )

    def claim_due_sessions(
        self,
        now_utc: datetime | None = None,
        batch_size: int = 10,
        lease_seconds: int = 300,
        worker_id: str | None = None,
    ) -> list[ClaimedSession]:
        """Atomically claim due sessions via PostgreSQL RPC claim_due_sessions."""
        if batch_size <= 0:
            raise RepositoryError("batch_size must be a positive integer.")
        if lease_seconds <= 0:
            raise RepositoryError("lease_seconds must be a positive integer.")

        now = now_utc or datetime.now(timezone.utc)
        if now.tzinfo is None:
            raise RepositoryError("now_utc must be timezone-aware.")
        now = now.astimezone(timezone.utc)

        actual_worker_id = worker_id or f"supabase-worker-{uuid.uuid4()}"

        rpc_params = {
            "p_now": now.isoformat(),
            "p_batch_size": batch_size,
            "p_lease_seconds": lease_seconds,
            "p_worker_id": actual_worker_id,
        }

        try:
            response = self.client.rpc("claim_due_sessions", rpc_params).execute()
        except Exception as e:
            raise RepositoryError(
                f"Supabase RPC claim_due_sessions failed: {self._sanitize_error(e)}"
            ) from e

        data = getattr(response, "data", None)
        if data is None:
            return []

        if not isinstance(data, list):
            raise RepositoryError(
                f"Unexpected RPC response format from claim_due_sessions: {type(data).__name__}"
            )

        results: list[ClaimedSession] = []
        for row in data:
            try:
                start = datetime.fromisoformat(row["start_time"])
                if start.tzinfo is None:
                    start = start.replace(tzinfo=timezone.utc)
                end = datetime.fromisoformat(row["end_time"])
                if end.tzinfo is None:
                    end = end.replace(tzinfo=timezone.utc)
                claimed_at = datetime.fromisoformat(row["claimed_at"])
                if claimed_at.tzinfo is None:
                    claimed_at = claimed_at.replace(tzinfo=timezone.utc)
                claim_expires_at = datetime.fromisoformat(row["claim_expires_at"])
                if claim_expires_at.tzinfo is None:
                    claim_expires_at = claim_expires_at.replace(tzinfo=timezone.utc)

                last_attempt_at = None
                if row.get("last_attempt_at"):
                    last_attempt_at = datetime.fromisoformat(row["last_attempt_at"])
                    if last_attempt_at.tzinfo is None:
                        last_attempt_at = last_attempt_at.replace(tzinfo=timezone.utc)

                next_retry_at = None
                if row.get("next_retry_at"):
                    next_retry_at = datetime.fromisoformat(row["next_retry_at"])
                    if next_retry_at.tzinfo is None:
                        next_retry_at = next_retry_at.replace(tzinfo=timezone.utc)

                last_failure_at = None
                if row.get("last_failure_at"):
                    last_failure_at = datetime.fromisoformat(row["last_failure_at"])
                    if last_failure_at.tzinfo is None:
                        last_failure_at = last_failure_at.replace(tzinfo=timezone.utc)

                delivered_at = None
                if row.get("delivered_at"):
                    delivered_at = datetime.fromisoformat(row["delivered_at"])
                    if delivered_at.tzinfo is None:
                        delivered_at = delivered_at.replace(tzinfo=timezone.utc)

                results.append(
                    ClaimedSession(
                        session_id=str(row["id"]),
                        approval_id=str(row["approval_id"]),
                        task_name=str(row["task_name"]),
                        start_time=start,
                        end_time=end,
                        duration_mins=int(row["duration_mins"]),
                        notification_status=str(row["notification_status"]),
                        claimed_at=claimed_at,
                        claim_expires_at=claim_expires_at,
                        claim_token=str(row["claim_token"]),
                        claim_owner=str(row["claim_owner"]),
                        delivery_attempts=int(row.get("delivery_attempts", 0)),
                        last_attempt_at=last_attempt_at,
                        next_retry_at=next_retry_at,
                        last_failure_reason=row.get("last_failure_reason"),
                        last_failure_at=last_failure_at,
                        delivered_at=delivered_at,
                        recipient=row.get("recipient"),
                    )
                )
            except Exception as e:
                raise RepositoryError(
                    f"Failed to parse claimed session row: {self._sanitize_error(e)}"
                ) from e

        return results

    def release_session_claim(self, session_id: str, claim_token: str) -> bool:
        """Atomically release a claimed session back to pending via PostgreSQL RPC release_session_claim."""
        if not session_id or not session_id.strip():
            raise RepositoryError("session_id must be a non-empty string.")
        if not claim_token or not claim_token.strip():
            raise RepositoryError("claim_token must be a non-empty string.")

        rpc_params = {
            "p_session_id": session_id,
            "p_claim_token": claim_token,
        }

        try:
            response = self.client.rpc("release_session_claim", rpc_params).execute()
        except Exception as e:
            raise RepositoryError(
                f"Supabase RPC release_session_claim failed: {self._sanitize_error(e)}"
            ) from e

        data = getattr(response, "data", None)
        return bool(data)

    def record_delivery_success(
        self,
        session_id: str,
        claim_token: str,
        delivered_at: datetime | None = None,
    ) -> bool:
        """Atomically record confirmed delivery via PostgreSQL RPC record_delivery_success."""
        if not session_id or not session_id.strip():
            raise RepositoryError("session_id must be a non-empty string.")
        if not claim_token or not claim_token.strip():
            raise RepositoryError("claim_token must be a non-empty string.")

        deliv_time = delivered_at or datetime.now(timezone.utc)
        if deliv_time.tzinfo is None:
            raise RepositoryError("delivered_at must be timezone-aware.")

        rpc_params = {
            "p_session_id": session_id,
            "p_claim_token": claim_token,
            "p_delivered_at": deliv_time.astimezone(timezone.utc).isoformat(),
        }

        try:
            response = self.client.rpc("record_delivery_success", rpc_params).execute()
        except Exception as e:
            raise RepositoryError(
                f"Supabase RPC record_delivery_success failed: {self._sanitize_error(e)}"
            ) from e

        data = getattr(response, "data", None)
        return bool(data)

    def record_delivery_retry(
        self,
        session_id: str,
        claim_token: str,
        reason: str,
        next_retry_at: datetime,
        attempt_at: datetime | None = None,
    ) -> bool:
        """Atomically record retryable delivery failure via PostgreSQL RPC record_delivery_retry."""
        if not session_id or not session_id.strip():
            raise RepositoryError("session_id must be a non-empty string.")
        if not claim_token or not claim_token.strip():
            raise RepositoryError("claim_token must be a non-empty string.")
        if next_retry_at.tzinfo is None:
            raise RepositoryError("next_retry_at must be timezone-aware.")

        att_time = attempt_at or datetime.now(timezone.utc)
        if att_time.tzinfo is None:
            raise RepositoryError("attempt_at must be timezone-aware.")

        rpc_params = {
            "p_session_id": session_id,
            "p_claim_token": claim_token,
            "p_failure_reason": reason,
            "p_next_retry_at": next_retry_at.astimezone(timezone.utc).isoformat(),
            "p_attempt_at": att_time.astimezone(timezone.utc).isoformat(),
        }

        try:
            response = self.client.rpc("record_delivery_retry", rpc_params).execute()
        except Exception as e:
            raise RepositoryError(
                f"Supabase RPC record_delivery_retry failed: {self._sanitize_error(e)}"
            ) from e

        data = getattr(response, "data", None)
        return bool(data)

    def record_delivery_failure(
        self,
        session_id: str,
        claim_token: str,
        reason: str,
        failed_at: datetime | None = None,
    ) -> bool:
        """Atomically record terminal delivery failure via PostgreSQL RPC record_delivery_failure."""
        if not session_id or not session_id.strip():
            raise RepositoryError("session_id must be a non-empty string.")
        if not claim_token or not claim_token.strip():
            raise RepositoryError("claim_token must be a non-empty string.")

        fail_time = failed_at or datetime.now(timezone.utc)
        if fail_time.tzinfo is None:
            raise RepositoryError("failed_at must be timezone-aware.")

        rpc_params = {
            "p_session_id": session_id,
            "p_claim_token": claim_token,
            "p_failure_reason": reason,
            "p_failed_at": fail_time.astimezone(timezone.utc).isoformat(),
        }

        try:
            response = self.client.rpc("record_delivery_failure", rpc_params).execute()
        except Exception as e:
            raise RepositoryError(
                f"Supabase RPC record_delivery_failure failed: {self._sanitize_error(e)}"
            ) from e

        data = getattr(response, "data", None)
        return bool(data)

    def upsert_device(
        self,
        device_id: str,
        push_token: str,
        platform: str = "unknown",
        device_name: str | None = None,
        public_key: str | None = None,
    ) -> dict[str, Any]:
        """Upsert a device registration record with updated push token and metadata."""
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
        payload = {
            "device_id": clean_device_id,
            "push_token": clean_push_token,
            "platform": clean_platform,
            "device_name": clean_device_name,
            "public_key": clean_public_key,
            "updated_at": now_utc.isoformat(),
        }

        try:
            response = (
                self.client.table("devices")
                .upsert(payload, on_conflict="device_id")
                .execute()
            )
        except Exception as e:
            raise RepositoryError(
                f"Supabase upsert_device failed: {self._sanitize_error(e)}"
            ) from e

        data = getattr(response, "data", None)
        if isinstance(data, list) and data:
            row = data[0]
            reg_at = row.get("registered_at")
            if isinstance(reg_at, str):
                try:
                    reg_at = datetime.fromisoformat(reg_at)
                    if reg_at.tzinfo is None:
                        reg_at = reg_at.replace(tzinfo=timezone.utc)
                except Exception:
                    reg_at = now_utc
            elif not isinstance(reg_at, datetime):
                reg_at = now_utc

            return {
                "status": "registered",
                "device_id": row.get("device_id", clean_device_id),
                "push_token": row.get("push_token", clean_push_token),
                "platform": row.get("platform", clean_platform),
                "device_name": row.get("device_name", clean_device_name),
                "public_key": row.get("public_key", clean_public_key),
                "registered_at": reg_at,
            }

        return {
            "status": "registered",
            "device_id": clean_device_id,
            "push_token": clean_push_token,
            "platform": clean_platform,
            "device_name": clean_device_name,
            "public_key": clean_public_key,
            "registered_at": now_utc,
        }

    def get_device(self, device_id: str) -> dict[str, Any] | None:
        """Retrieve a device record by device_id if present."""
        if not device_id or not isinstance(device_id, str) or not device_id.strip():
            raise RepositoryError("device_id must be a non-empty string.")

        try:
            response = (
                self.client.table("devices")
                .select("*")
                .eq("device_id", device_id.strip())
                .execute()
            )
        except Exception as e:
            raise RepositoryError(
                f"Supabase query for device_id failed: {self._sanitize_error(e)}"
            ) from e

        data = getattr(response, "data", None)
        if not data or not isinstance(data, list):
            return None

        return data[0]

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
        payload = {
            "pairing_token": pairing_token.strip(),
            "pairing_code": pairing_code.strip().upper(),
            "secondary_device_id": secondary_device_id.strip(),
            "secondary_device_name": secondary_device_name.strip() if secondary_device_name else None,
            "platform": platform.strip().lower(),
            "public_key": public_key.strip() if public_key else None,
            "status": "pending",
            "expires_at": expires_at.isoformat(),
        }
        try:
            response = self.client.table("pairing_sessions").insert(payload).execute()
            data = getattr(response, "data", None)
            if data and isinstance(data, list) and len(data) > 0:
                return data[0]
        except Exception:
            # Fall back to in-memory store if pairing_sessions table is not yet migrated in Supabase
            pass

        return self._fallback_pairing.create_pairing_session(
            pairing_token=pairing_token,
            pairing_code=pairing_code,
            secondary_device_id=secondary_device_id,
            secondary_device_name=secondary_device_name,
            platform=platform,
            public_key=public_key,
            expires_at=expires_at,
        )

    def get_pairing_session(self, pairing_token: str) -> dict[str, Any] | None:
        """Retrieve an ephemeral pairing session by its secret pairing_token."""
        try:
            response = (
                self.client.table("pairing_sessions")
                .select("*")
                .eq("pairing_token", pairing_token.strip())
                .execute()
            )
            data = getattr(response, "data", None)
            if data and isinstance(data, list) and len(data) > 0:
                record = data[0]
                now_utc = datetime.now(timezone.utc)
                exp = record.get("expires_at")
                if isinstance(exp, str):
                    try:
                        exp_dt = datetime.fromisoformat(exp.replace("Z", "+00:00"))
                        if record.get("status") == "pending" and now_utc > exp_dt:
                            record["status"] = "expired"
                    except Exception:
                        pass
                return record
        except Exception:
            pass

        return self._fallback_pairing.get_pairing_session(pairing_token)

    def get_pairing_session_by_code(self, pairing_code: str) -> dict[str, Any] | None:
        """Retrieve an active pairing session by its human-readable code (e.g. PA-XXXX)."""
        clean_code = pairing_code.strip().upper()
        try:
            response = (
                self.client.table("pairing_sessions")
                .select("*")
                .eq("pairing_code", clean_code)
                .execute()
            )
            data = getattr(response, "data", None)
            if data and isinstance(data, list) and len(data) > 0:
                record = data[0]
                now_utc = datetime.now(timezone.utc)
                exp = record.get("expires_at")
                if isinstance(exp, str):
                    try:
                        exp_dt = datetime.fromisoformat(exp.replace("Z", "+00:00"))
                        if record.get("status") == "pending" and now_utc > exp_dt:
                            record["status"] = "expired"
                    except Exception:
                        pass
                return record
        except Exception:
            pass

        return self._fallback_pairing.get_pairing_session_by_code(pairing_code)

    def approve_pairing_session(
        self,
        pairing_token: str,
        primary_device_id: str,
        signature: str,
        sync_payload: str,
    ) -> dict[str, Any] | None:
        """Approve a pairing session with the primary device's cryptographic signature and sync payload."""
        update_data = {
            "status": "approved",
            "primary_device_id": primary_device_id.strip(),
            "signature": signature.strip(),
            "sync_payload": sync_payload.strip(),
        }
        try:
            response = (
                self.client.table("pairing_sessions")
                .update(update_data)
                .eq("pairing_token", pairing_token.strip())
                .execute()
            )
            data = getattr(response, "data", None)
            if data and isinstance(data, list) and len(data) > 0:
                record = data[0]
                # Also record into linked_devices
                try:
                    linked_payload = {
                        "primary_device_id": primary_device_id.strip(),
                        "secondary_device_id": record.get("secondary_device_id"),
                        "secondary_device_name": record.get("secondary_device_name"),
                        "platform": record.get("platform", "web"),
                        "public_key": record.get("public_key"),
                    }
                    self.client.table("linked_devices").upsert(linked_payload).execute()
                except Exception:
                    pass
                return record
        except Exception:
            pass

        return self._fallback_pairing.approve_pairing_session(
            pairing_token=pairing_token,
            primary_device_id=primary_device_id,
            signature=signature,
            sync_payload=sync_payload,
        )

    def list_linked_devices(self, primary_device_id: str) -> list[dict[str, Any]]:
        """List all active companion devices linked to this primary controller device."""
        try:
            response = (
                self.client.table("linked_devices")
                .select("*")
                .eq("primary_device_id", primary_device_id.strip())
                .execute()
            )
            data = getattr(response, "data", None)
            if data and isinstance(data, list):
                return data
        except Exception:
            pass

        return self._fallback_pairing.list_linked_devices(primary_device_id)

    def revoke_linked_device(self, primary_device_id: str, secondary_device_id: str) -> bool:
        """Revoke a linked companion device and purge any pending sync envelopes for it."""
        revoked = False
        try:
            response = (
                self.client.table("linked_devices")
                .delete()
                .eq("primary_device_id", primary_device_id.strip())
                .eq("secondary_device_id", secondary_device_id.strip())
                .execute()
            )
            data = getattr(response, "data", None)
            if data and isinstance(data, list):
                revoked = len(data) > 0
        except Exception:
            revoked = self._fallback_pairing.revoke_linked_device(primary_device_id, secondary_device_id)

        self.purge_sync_envelopes_for_device(secondary_device_id)
        return revoked

    def is_device_pair_linked(self, primary_device_id: str, secondary_device_id: str) -> bool:
        """Return True iff an active row exists in linked_devices for (primary_device_id, secondary_device_id)."""
        try:
            response = (
                self.client.table("linked_devices")
                .select("id")
                .eq("primary_device_id", primary_device_id.strip())
                .eq("secondary_device_id", secondary_device_id.strip())
                .limit(1)
                .execute()
            )
            data = getattr(response, "data", None)
            if isinstance(data, list):
                return len(data) > 0
        except Exception:
            pass

        return self._fallback_pairing.is_device_pair_linked(primary_device_id, secondary_device_id)

    def enqueue_sync_envelopes(self, envelopes: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Persist opaque E2EE sync envelopes with monotonic server_seq and envelope_id idempotency."""
        if not envelopes:
            return []

        rows: list[dict[str, Any]] = []
        for env in envelopes:
            sender_ts = env["sender_created_at"]
            exp_ts = env["expires_at"]
            rows.append({
                "envelope_id": env["envelope_id"],
                "primary_device_id": env["primary_device_id"],
                "sender_device_id": env["sender_device_id"],
                "recipient_device_id": env["recipient_device_id"],
                "nonce": env["nonce"],
                "ciphertext": env["ciphertext"],
                "signature": env["signature"],
                "sender_created_at": sender_ts.isoformat() if isinstance(sender_ts, datetime) else sender_ts,
                "expires_at": exp_ts.isoformat() if isinstance(exp_ts, datetime) else exp_ts,
            })

        try:
            self.client.table("sync_envelopes").upsert(
                rows, on_conflict="envelope_id", ignore_duplicates=True
            ).execute()
            env_ids = [r["envelope_id"] for r in rows]
            fetched = (
                self.client.table("sync_envelopes")
                .select("*")
                .in_("envelope_id", env_ids)
                .execute()
            )
            data = getattr(fetched, "data", None)
            if isinstance(data, list):
                return data
        except Exception:
            pass

        return self._fallback_pairing.enqueue_sync_envelopes(envelopes)

    def pull_sync_envelopes(
        self,
        recipient_device_id: str,
        after_seq: int = 0,
        limit: int = 50,
        now_utc: datetime | None = None,
    ) -> list[dict[str, Any]]:
        """Return non-expired sync envelopes for recipient_device_id with server_seq > after_seq."""
        cutoff = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
        try:
            response = (
                self.client.table("sync_envelopes")
                .select("*")
                .eq("recipient_device_id", recipient_device_id.strip())
                .gt("server_seq", after_seq)
                .gt("expires_at", cutoff.isoformat())
                .order("server_seq", desc=False)
                .limit(limit)
                .execute()
            )
            data = getattr(response, "data", None)
            if isinstance(data, list):
                return data
        except Exception:
            pass

        return self._fallback_pairing.pull_sync_envelopes(
            recipient_device_id=recipient_device_id,
            after_seq=after_seq,
            limit=limit,
            now_utc=cutoff,
        )

    def ack_sync_envelopes(self, recipient_device_id: str, envelope_ids: list[str]) -> int:
        """Delete acknowledged sync envelopes scoped to recipient_device_id and return count."""
        if not envelope_ids:
            return 0
        try:
            response = (
                self.client.table("sync_envelopes")
                .delete()
                .eq("recipient_device_id", recipient_device_id.strip())
                .in_("envelope_id", envelope_ids)
                .execute()
            )
            data = getattr(response, "data", None)
            if isinstance(data, list):
                return len(data)
        except Exception:
            pass

        return self._fallback_pairing.ack_sync_envelopes(recipient_device_id, envelope_ids)

    def purge_sync_envelopes_for_device(self, device_id: str) -> int:
        """Delete all sync envelopes where sender_device_id or recipient_device_id matches device_id."""
        clean_id = device_id.strip()
        try:
            resp_out = (
                self.client.table("sync_envelopes")
                .delete()
                .eq("sender_device_id", clean_id)
                .execute()
            )
            resp_in = (
                self.client.table("sync_envelopes")
                .delete()
                .eq("recipient_device_id", clean_id)
                .execute()
            )
            out_data = getattr(resp_out, "data", None) or []
            in_data = getattr(resp_in, "data", None) or []
            return len(out_data) + len(in_data)
        except Exception:
            pass

        return self._fallback_pairing.purge_sync_envelopes_for_device(clean_id)



