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
from local.agent.reasoning.staging import ActionPlan
from shared.schemas.commit import ClaimedSession, CommitResult



class SupabaseSessionRepository(SessionRepository):
    """Supabase-backed PostgreSQL session repository utilizing atomic RPC transactions."""

    def __init__(
        self,
        client: Any = None,
        supabase_url: str | None = None,
        supabase_key: str | None = None,
    ) -> None:
        if client is not None:
            self.client = client
            return

        url = supabase_url or os.getenv("SUPABASE_URL")
        key = supabase_key or os.getenv("SUPABASE_KEY")

        if not url or not key:
            raise RepositoryError(
                "Supabase configuration missing: SUPABASE_URL and SUPABASE_KEY must be provided or set in environment."
            )

        try:
            import supabase
            self.client = supabase.create_client(url, key)
        except Exception as e:
            raise RepositoryError(
                f"Failed to initialize Supabase client: {self._sanitize_error(e)}"
            ) from e

    def _sanitize_error(self, error: Exception | str) -> str:
        """Strip potential credentials or sensitive tokens from exception messages."""
        msg = str(error)
        # Redact potential JWT or secret tokens
        msg = re.sub(r"ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "[REDACTED_JWT]", msg)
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


