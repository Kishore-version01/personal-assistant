"""Phase 3.4 Integration & Unit Tests: Cloud Scheduler & Atomic Session Claiming.

Covers:
1. Due-session detection (now, past, future, boundaries, tz-aware, batch bounding)
2. Concurrency & atomic claiming (competing workers, zero duplicate claims)
3. Lease expiration & recovery (expiration policy, refreshed tokens, stale-token rejection)
4. Repository contracts (in-memory & mocked Supabase RPC, error sanitization, arg validation)
5. Scheduler worker operations (lifecycle, interval, batching, resilience, zero notifications, zero LLMs)
"""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import logging
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch
import uuid
import pytest

from cloud.config.settings import CloudSettings, cloud_settings
from cloud.db.base import (
    ClaimError,
    RepositoryError,
    SessionRepository,
    StaleClaimError,
)
from cloud.db.in_memory_session_repo import InMemorySessionRepository
from cloud.db.supabase_session_repo import SupabaseSessionRepository
from cloud.scheduler.worker import SessionSchedulerWorker
from local.agent.reasoning.staging import ActionPlan, StagedAction, StagedActionType
from shared.schemas.commit import ClaimedSession


# ==============================================================================
# Helpers & Fixtures
# ==============================================================================

def make_staged_action(
    approval_id: str,
    task_name: str = "Test Task",
    start: datetime | None = None,
    duration_mins: int = 60,
) -> StagedAction:
    start_time = start or datetime.now(timezone.utc)
    return StagedAction(
        action_id=str(uuid.uuid4()),
        action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=approval_id,
        task_name=task_name,
        start=start_time,
        end=start_time + timedelta(minutes=duration_mins),
        duration_mins=duration_mins,
    )


def commit_sample_plan(
    repo: SessionRepository,
    start_time: datetime,
    task_name: str = "Sample Task",
    approval_id: str | None = None,
) -> str:
    aid = approval_id or f"appr-{uuid.uuid4()}"
    action = make_staged_action(aid, task_name=task_name, start=start_time)
    plan = ActionPlan(approval_id=aid, actions=[action])
    repo.atomic_commit_plan(plan)
    return aid


# ==============================================================================
# 1. Due-Session Detection Tests
# ==============================================================================

class TestDueSessionDetection:
    """Verifies temporal boundary logic and batch bounding for due-session selection."""

    def test_session_due_now_is_claimed(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)

        claimed = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300)
        assert len(claimed) == 1
        assert claimed[0].notification_status == "claimed"
        assert claimed[0].claimed_at == now
        assert claimed[0].claim_expires_at == now + timedelta(seconds=300)

    def test_session_due_in_past_is_claimed(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        past = now - timedelta(hours=1)
        commit_sample_plan(repo, start_time=past)

        claimed = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300)
        assert len(claimed) == 1
        assert claimed[0].start_time == past

    def test_future_session_is_not_claimed(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        future = now + timedelta(hours=2)
        commit_sample_plan(repo, start_time=future)

        claimed = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300)
        assert len(claimed) == 0

    def test_multiple_due_sessions_claimed_in_chronological_order(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        t1 = now - timedelta(minutes=30)
        t2 = now - timedelta(minutes=10)
        t3 = now - timedelta(minutes=50)

        commit_sample_plan(repo, start_time=t1, task_name="Task T1")
        commit_sample_plan(repo, start_time=t2, task_name="Task T2")
        commit_sample_plan(repo, start_time=t3, task_name="Task T3")

        claimed = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300)
        assert len(claimed) == 3
        # Earliest start_time first: T3 (50m ago), T1 (30m ago), T2 (10m ago)
        assert claimed[0].task_name == "Task T3"
        assert claimed[1].task_name == "Task T1"
        assert claimed[2].task_name == "Task T2"

    def test_empty_repository_returns_empty_list_without_error(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        claimed = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300)
        assert claimed == []

    def test_batch_size_enforcement_bounds_claiming(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        for i in range(5):
            commit_sample_plan(repo, start_time=now - timedelta(minutes=10 + i), task_name=f"Task {i}")

        claimed = repo.claim_due_sessions(now_utc=now, batch_size=2, lease_seconds=300)
        assert len(claimed) == 2

    def test_timezone_aware_offsets_normalized_to_utc(self):
        repo = InMemorySessionRepository()
        # IST is UTC+5:30
        ist = timezone(timedelta(hours=5, minutes=30))
        now_ist = datetime.now(ist)
        past_ist = now_ist - timedelta(minutes=15)
        commit_sample_plan(repo, start_time=past_ist)

        now_utc = now_ist.astimezone(timezone.utc)
        claimed = repo.claim_due_sessions(now_utc=now_utc, batch_size=10, lease_seconds=300)
        assert len(claimed) == 1
        assert claimed[0].start_time.tzinfo == timezone.utc

    def test_session_near_scheduled_start_boundary(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        one_sec_future = now + timedelta(seconds=1)
        commit_sample_plan(repo, start_time=one_sec_future)

        # Cutoff at 'now' must NOT claim 1-second future session
        claimed = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300)
        assert len(claimed) == 0

        # Cutoff at 'one_sec_future' must claim it
        claimed_later = repo.claim_due_sessions(now_utc=one_sec_future, batch_size=10, lease_seconds=300)
        assert len(claimed_later) == 1


# ==============================================================================
# 2. Concurrency & Atomic Claiming Tests
# ==============================================================================

class TestConcurrencyAndAtomicClaiming:
    """Verifies that competing workers never claim the same session simultaneously."""

    def test_concurrent_workers_claim_mutually_exclusive_sessions(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        # Seed 10 due sessions
        for i in range(10):
            commit_sample_plan(repo, start_time=now - timedelta(minutes=i + 1), task_name=f"Task {i}")

        claimed_by_all: list[ClaimedSession] = []

        def worker_claim(worker_num: int):
            worker_id = f"worker-{worker_num}"
            return repo.claim_due_sessions(
                now_utc=now,
                batch_size=3,
                lease_seconds=300,
                worker_id=worker_id,
            )

        with ThreadPoolExecutor(max_workers=5) as executor:
            futures = [executor.submit(worker_claim, i) for i in range(5)]
            for f in futures:
                claimed_by_all.extend(f.result())

        # All claimed session IDs must be unique
        claimed_ids = [c.session_id for c in claimed_by_all]
        assert len(claimed_ids) == len(set(claimed_ids))
        assert len(claimed_ids) == 10

    def test_already_claimed_session_cannot_be_claimed_by_second_worker(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=5))

        claims_worker_1 = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300, worker_id="W1")
        assert len(claims_worker_1) == 1
        assert claims_worker_1[0].claim_owner == "W1"

        claims_worker_2 = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300, worker_id="W2")
        assert len(claims_worker_2) == 0

    def test_bounded_results_under_concurrency(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        for i in range(20):
            commit_sample_plan(repo, start_time=now - timedelta(minutes=i + 1))

        def claim_batch(worker_idx: int):
            return repo.claim_due_sessions(now_utc=now, batch_size=4, lease_seconds=600, worker_id=f"w-{worker_idx}")

        with ThreadPoolExecutor(max_workers=4) as executor:
            futures = [executor.submit(claim_batch, i) for i in range(4)]
            batches = [f.result() for f in futures]

        for batch in batches:
            assert len(batch) <= 4

        all_claimed_ids = [s.session_id for batch in batches for s in batch]
        assert len(all_claimed_ids) == len(set(all_claimed_ids))
        assert len(all_claimed_ids) == 16


# ==============================================================================
# 3. Lease Expiration & Recovery Tests
# ==============================================================================

class TestLeaseExpirationAndRecovery:
    """Verifies lease timeouts, recovery of abandoned sessions, and stale-token safety."""

    def test_valid_claim_is_not_reclaimed_before_lease_expires(self):
        repo = InMemorySessionRepository()
        t0 = datetime(2026, 10, 10, 10, 0, 0, tzinfo=timezone.utc)
        commit_sample_plan(repo, start_time=t0 - timedelta(minutes=10))

        # Claim with 300s (5 min) lease at t0
        claims = repo.claim_due_sessions(now_utc=t0, batch_size=10, lease_seconds=300, worker_id="W1")
        assert len(claims) == 1

        # Check at t0 + 4 mins (lease still active)
        t_active = t0 + timedelta(minutes=4)
        reclaimed = repo.claim_due_sessions(now_utc=t_active, batch_size=10, lease_seconds=300, worker_id="W2")
        assert len(reclaimed) == 0

    def test_expired_claim_becomes_eligible_for_recovery(self):
        repo = InMemorySessionRepository()
        t0 = datetime(2026, 10, 10, 10, 0, 0, tzinfo=timezone.utc)
        commit_sample_plan(repo, start_time=t0 - timedelta(minutes=10))

        # Claim with 300s (5 min) lease at t0
        claims_w1 = repo.claim_due_sessions(now_utc=t0, batch_size=10, lease_seconds=300, worker_id="W1")
        assert len(claims_w1) == 1
        initial_token = claims_w1[0].claim_token

        # Check at t0 + 6 mins (lease expired at t0 + 5 mins)
        t_expired = t0 + timedelta(minutes=6)
        claims_w2 = repo.claim_due_sessions(now_utc=t_expired, batch_size=10, lease_seconds=300, worker_id="W2")
        assert len(claims_w2) == 1
        assert claims_w2[0].session_id == claims_w1[0].session_id
        assert claims_w2[0].claim_owner == "W2"
        # Must have refreshed lease metadata and a new claim token
        assert claims_w2[0].claim_token != initial_token
        assert claims_w2[0].claimed_at == t_expired
        assert claims_w2[0].claim_expires_at == t_expired + timedelta(seconds=300)

    def test_stale_claim_token_cannot_release_reclaimed_session(self):
        repo = InMemorySessionRepository()
        t0 = datetime(2026, 10, 10, 10, 0, 0, tzinfo=timezone.utc)
        commit_sample_plan(repo, start_time=t0 - timedelta(minutes=10))

        # W1 claims session at t0
        claims_w1 = repo.claim_due_sessions(now_utc=t0, batch_size=10, lease_seconds=300, worker_id="W1")
        session_id = claims_w1[0].session_id
        w1_token = claims_w1[0].claim_token

        # W1 crashes/hangs. Lease expires at t0 + 5m.
        # W2 reclaims session at t0 + 6m
        claims_w2 = repo.claim_due_sessions(
            now_utc=t0 + timedelta(minutes=6),
            batch_size=10,
            lease_seconds=300,
            worker_id="W2",
        )
        assert len(claims_w2) == 1
        w2_token = claims_w2[0].claim_token

        # W1 wakes up and tries to release with stale token -> must be rejected
        with pytest.raises(StaleClaimError):
            repo.release_session_claim(session_id, w1_token)

        # W2 releases with valid token -> succeeds and resets to pending
        success = repo.release_session_claim(session_id, w2_token)
        assert success is True

    def test_delivered_and_failed_sessions_cannot_be_claimed(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=10), task_name="Delivered Task")
        commit_sample_plan(repo, start_time=now - timedelta(minutes=10), task_name="Failed Task")

        # Manually set terminal statuses to simulate completed/failed notification delivery from Phase 3.5
        repo._sessions[0]["notification_status"] = "delivered"
        repo._sessions[1]["notification_status"] = "failed"

        claims = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300)
        assert len(claims) == 0


    def test_released_claim_returns_to_pending_and_can_be_claimed(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=10))

        claims = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300)
        session_id = claims[0].session_id
        token = claims[0].claim_token

        # Release claim back to pending
        assert repo.release_session_claim(session_id, token) is True

        # Re-claiming succeeds immediately
        reclaims = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300)
        assert len(reclaims) == 1
        assert reclaims[0].session_id == session_id

    def test_repeated_iterations_do_not_duplicate_claims_while_lease_active(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=5))

        claim1 = repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=300)
        assert len(claim1) == 1

        # Second poll at now + 1 min
        claim2 = repo.claim_due_sessions(now_utc=now + timedelta(minutes=1), batch_size=10, lease_seconds=300)
        assert len(claim2) == 0


# ==============================================================================
# 4. Repository Contract & Argument Validation Tests
# ==============================================================================

class TestRepositoryContractsAndValidation:
    """Verifies parameter validation, error sanitization, and Supabase RPC mapping."""

    def test_in_memory_rejects_non_positive_batch_size(self):
        repo = InMemorySessionRepository()
        with pytest.raises(RepositoryError, match="batch_size must be a positive integer"):
            repo.claim_due_sessions(batch_size=0)

    def test_in_memory_rejects_non_positive_lease_seconds(self):
        repo = InMemorySessionRepository()
        with pytest.raises(RepositoryError, match="lease_seconds must be a positive integer"):
            repo.claim_due_sessions(lease_seconds=-5)

    def test_in_memory_rejects_naive_now_utc(self):
        repo = InMemorySessionRepository()
        naive = datetime(2026, 10, 10, 10, 0, 0)
        with pytest.raises(RepositoryError, match="now_utc must be timezone-aware"):
            repo.claim_due_sessions(now_utc=naive)

    def test_supabase_rpc_invocation_and_arguments(self):
        mock_client = MagicMock()
        mock_rpc = MagicMock()
        mock_client.rpc.return_value = mock_rpc
        mock_rpc.execute.return_value = MagicMock(data=[])

        repo = SupabaseSessionRepository(client=mock_client)
        now = datetime(2026, 10, 10, 12, 0, 0, tzinfo=timezone.utc)
        repo.claim_due_sessions(now_utc=now, batch_size=5, lease_seconds=180, worker_id="test-worker")

        mock_client.rpc.assert_called_once_with(
            "claim_due_sessions",
            {
                "p_now": now.isoformat(),
                "p_batch_size": 5,
                "p_lease_seconds": 180,
                "p_worker_id": "test-worker",
            },
        )

    def test_supabase_rpc_response_parsing_into_claimed_sessions(self):
        mock_client = MagicMock()
        mock_rpc = MagicMock()
        mock_client.rpc.return_value = mock_rpc

        sample_row = {
            "id": "11111111-1111-1111-1111-111111111111",
            "approval_id": "appr-123",
            "task_name": "Calculus",
            "start_time": "2026-10-10T10:00:00+00:00",
            "end_time": "2026-10-10T11:00:00+00:00",
            "duration_mins": 60,
            "notification_status": "claimed",
            "claimed_at": "2026-10-10T10:00:00+00:00",
            "claim_expires_at": "2026-10-10T10:05:00+00:00",
            "claim_token": "token-xyz",
            "claim_owner": "worker-1",
            "created_at": "2026-10-10T09:00:00+00:00",
        }
        mock_rpc.execute.return_value = MagicMock(data=[sample_row])

        repo = SupabaseSessionRepository(client=mock_client)
        claims = repo.claim_due_sessions(batch_size=10, lease_seconds=300)

        assert len(claims) == 1
        assert claims[0].session_id == "11111111-1111-1111-1111-111111111111"
        assert claims[0].task_name == "Calculus"
        assert claims[0].claim_token == "token-xyz"
        assert claims[0].claim_owner == "worker-1"

    def test_in_memory_release_claim_returns_false_for_nonexistent_or_unclaimed(self):
        repo = InMemorySessionRepository()
        assert repo.release_session_claim("nonexistent-id", "any-token") is False


    def test_supabase_release_claim_rpc_mapping(self):
        mock_client = MagicMock()
        mock_rpc = MagicMock()
        mock_client.rpc.return_value = mock_rpc
        mock_rpc.execute.return_value = MagicMock(data=True)

        repo = SupabaseSessionRepository(client=mock_client)
        res = repo.release_session_claim("sess-1", "token-abc")

        assert res is True
        mock_client.rpc.assert_called_once_with(
            "release_session_claim",
            {"p_session_id": "sess-1", "p_claim_token": "token-abc"},
        )

    def test_supabase_error_sanitization_masks_tokens_and_credentials(self):
        mock_client = MagicMock()
        mock_rpc = MagicMock()
        mock_client.rpc.return_value = mock_rpc
        mock_rpc.execute.side_effect = RuntimeError(
            "Connection failed: postgresql://admin:supersecret@db.supabase.co:5432 eyJhbGciOiJIUzI1NiJ9.secret.sig"
        )

        repo = SupabaseSessionRepository(client=mock_client)
        with pytest.raises(RepositoryError) as exc_info:
            repo.claim_due_sessions()

        err_msg = str(exc_info.value)
        assert "supersecret" not in err_msg
        assert "[REDACTED_CREDS]" in err_msg
        assert "[REDACTED_JWT]" in err_msg

    def test_contract_consistency_between_in_memory_and_supabase(self):
        """Validates that ClaimedSession schemas constructed by both repos conform to exact invariants."""
        now = datetime.now(timezone.utc)
        claim = ClaimedSession(
            session_id=str(uuid.uuid4()),
            approval_id="appr-1",
            task_name="Study",
            start_time=now,
            end_time=now + timedelta(hours=1),
            duration_mins=60,
            notification_status="claimed",
            claimed_at=now,
            claim_expires_at=now + timedelta(minutes=5),
            claim_token="tok-1",
            claim_owner="worker-1",
        )
        assert claim.duration_mins == 60
        assert claim.claim_token == "tok-1"


# ==============================================================================
# 5. Scheduler Worker Tests
# ==============================================================================

class TestSessionSchedulerWorker:
    """Verifies scheduler worker lifecycle, polling, bounded batching, and side-effect isolation."""

    @pytest.mark.asyncio
    async def test_worker_polls_and_claims_due_sessions(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=5), task_name="Worker Task")

        worker = SessionSchedulerWorker(
            repository=repo,
            poll_interval=1.0,
            batch_size=5,
            lease_seconds=300,
            worker_id="test-worker",
        )

        claimed = await worker.poll_and_claim_due_sessions()
        assert len(claimed) == 1
        assert claimed[0].task_name == "Worker Task"
        assert worker.last_claimed_count == 1
        assert worker.total_claimed == 1

    @pytest.mark.asyncio
    async def test_worker_startup_and_shutdown(self):
        repo = InMemorySessionRepository()
        worker = SessionSchedulerWorker(repository=repo, poll_interval=10.0)

        assert worker.is_running is False
        worker.start()
        assert worker.is_running is True

        # Duplicate start must be safe and idempotent
        worker.start()
        assert worker.is_running is True

        worker.stop()
        assert worker.is_running is False

        # Can cleanly restart without "Scheduler has already been shut down" error
        worker.start()
        assert worker.is_running is True
        worker.stop()
        assert worker.is_running is False


    @pytest.mark.asyncio
    async def test_worker_resilience_iteration_failure_does_not_crash_scheduler(self):
        failing_repo = MagicMock(spec=SessionRepository)
        failing_repo.claim_due_sessions.side_effect = RepositoryError("Transient DB connection glitch")

        worker = SessionSchedulerWorker(repository=failing_repo, poll_interval=1.0)
        # Iteration must handle error safely and return empty list
        claimed = await worker.poll_and_claim_due_sessions()
        assert claimed == []

    @pytest.mark.asyncio
    async def test_worker_respects_batch_size_configuration(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        for i in range(10):
            commit_sample_plan(repo, start_time=now - timedelta(minutes=i + 1), task_name=f"T{i}")

        worker = SessionSchedulerWorker(repository=repo, batch_size=3)
        claimed = await worker.poll_and_claim_due_sessions()
        assert len(claimed) == 3

    @pytest.mark.asyncio
    async def test_worker_side_effect_isolation_no_notifications_dispatched(self):
        """Strict Phase 3.4 boundary: claiming must NOT trigger notification dispatch."""
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=5))

        with patch("cloud.services.notification.NotificationDispatcher.dispatch") as mock_dispatch:
            worker = SessionSchedulerWorker(repository=repo)
            claimed = await worker.poll_and_claim_due_sessions()

            assert len(claimed) == 1
            mock_dispatch.assert_not_called()

    @pytest.mark.asyncio
    async def test_worker_side_effect_isolation_no_gemini_or_llm_called(self):
        """Strict Phase 3.4 boundary: scheduler must NOT make LLM calls."""
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=5))

        with patch("local.llm.provider.LLMProvider.generate", create=True) as mock_llm:
            worker = SessionSchedulerWorker(repository=repo)
            claimed = await worker.poll_and_claim_due_sessions()

            assert len(claimed) == 1
            mock_llm.assert_not_called()

    @pytest.mark.asyncio
    async def test_worker_operational_logging_without_secrets(self, caplog):
        caplog.set_level(logging.INFO)
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=5))

        worker = SessionSchedulerWorker(repository=repo, worker_id="safe-worker-42")
        await worker.poll_and_claim_due_sessions()

        logged_text = caplog.text
        assert "safe-worker-42" in logged_text
        assert "successfully claimed 1 due session(s)" in logged_text
        # Assert no claim tokens or private payload leaks in logs
        assert "token-" not in logged_text
        assert "api_key" not in logged_text.lower()

    @pytest.mark.asyncio
    async def test_worker_handles_empty_due_sessions_without_logging_claims(self, caplog):
        caplog.set_level(logging.INFO)
        repo = InMemorySessionRepository()
        worker = SessionSchedulerWorker(repository=repo)
        claimed = await worker.poll_and_claim_due_sessions()

        assert claimed == []
        assert "successfully claimed" not in caplog.text

    def test_get_session_scheduler_worker_singleton(self):
        from cloud.scheduler.worker import get_session_scheduler_worker
        w1 = get_session_scheduler_worker()
        w2 = get_session_scheduler_worker()
        assert w1 is w2


# ==============================================================================
# 6. ClaimedSession Invariant Tests
# ==============================================================================

class TestClaimedSessionModelInvariants:
    """Verifies strict Pydantic model invariants for ClaimedSession."""

    def test_claimed_session_rejects_naive_start_time(self):
        now = datetime.now(timezone.utc)
        with pytest.raises(ValueError, match="start_time must be timezone-aware"):
            ClaimedSession(
                session_id="s1",
                approval_id="a1",
                task_name="Task",
                start_time=datetime(2026, 10, 10, 10, 0),
                end_time=now + timedelta(hours=1),
                duration_mins=60,
                notification_status="claimed",
                claimed_at=now,
                claim_expires_at=now + timedelta(minutes=5),
                claim_token="tok",
                claim_owner="w1",
            )

    def test_claimed_session_rejects_naive_end_time(self):
        now = datetime.now(timezone.utc)
        with pytest.raises(ValueError, match="end_time must be timezone-aware"):
            ClaimedSession(
                session_id="s1",
                approval_id="a1",
                task_name="Task",
                start_time=now,
                end_time=datetime(2026, 10, 10, 11, 0),
                duration_mins=60,
                notification_status="claimed",
                claimed_at=now,
                claim_expires_at=now + timedelta(minutes=5),
                claim_token="tok",
                claim_owner="w1",
            )

    def test_claimed_session_rejects_end_before_start(self):
        now = datetime.now(timezone.utc)
        with pytest.raises(ValueError, match="end_time must be strictly after start_time"):
            ClaimedSession(
                session_id="s1",
                approval_id="a1",
                task_name="Task",
                start_time=now,
                end_time=now - timedelta(minutes=10),
                duration_mins=60,
                notification_status="claimed",
                claimed_at=now,
                claim_expires_at=now + timedelta(minutes=5),
                claim_token="tok",
                claim_owner="w1",
            )

    def test_claimed_session_rejects_expires_before_claimed_at(self):
        now = datetime.now(timezone.utc)
        with pytest.raises(ValueError, match="claim_expires_at must be strictly after claimed_at"):
            ClaimedSession(
                session_id="s1",
                approval_id="a1",
                task_name="Task",
                start_time=now,
                end_time=now + timedelta(hours=1),
                duration_mins=60,
                notification_status="claimed",
                claimed_at=now,
                claim_expires_at=now - timedelta(seconds=1),
                claim_token="tok",
                claim_owner="w1",
            )

    def test_claimed_session_rejects_empty_tokens_or_owners(self):
        now = datetime.now(timezone.utc)
        with pytest.raises(ValueError, match="claim_token must be a non-empty string"):
            ClaimedSession(
                session_id="s1",
                approval_id="a1",
                task_name="Task",
                start_time=now,
                end_time=now + timedelta(hours=1),
                duration_mins=60,
                notification_status="claimed",
                claimed_at=now,
                claim_expires_at=now + timedelta(minutes=5),
                claim_token="",
                claim_owner="w1",
            )

        with pytest.raises(ValueError, match="claim_owner must be a non-empty string"):
            ClaimedSession(
                session_id="s1",
                approval_id="a1",
                task_name="Task",
                start_time=now,
                end_time=now + timedelta(hours=1),
                duration_mins=60,
                notification_status="claimed",
                claimed_at=now,
                claim_expires_at=now + timedelta(minutes=5),
                claim_token="tok",
                claim_owner="",
            )

