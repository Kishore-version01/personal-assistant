"""Phase 3.5 Integration & Unit Tests: Notification Dispatcher & Delivery Lifecycle.

Covers:
1. Provider tests: Confirmed success, retryable failure, permanent failure, ambiguous, idempotency key, production fail-closed.
2. Retry policy: Attempt counting, exponential backoff, max delay ceilings, input validation.
3. Dispatcher operations: Success -> delivered, retryable -> retry backoff, max attempts -> failed, permanent -> failed, ambiguous handling.
4. Ambiguous outcomes: Idempotent provider retry vs non-idempotent provider terminal failure; stable idempotency key derivation.
5. Claim ownership & lease protection: Valid token success, stale worker rejection, reclaimed session identity retention.
6. Repository contracts: In-memory atomic mutations, Supabase RPC mapping, sanitized failures, retry temporal eligibility.
7. Scheduler worker integration: Polling -> claiming -> dispatching end-to-end, batch bounding, fault tolerance, zero LLM calls.
"""

import asyncio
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
from cloud.notifications.dispatcher import (
    NotificationDispatcher,
    RetryPolicy,
    get_notification_dispatcher,
    get_notification_provider,
)
from cloud.notifications.provider import (
    DeliveryStatus,
    FakeNotificationProvider,
    NotificationDeliveryRequest,
    NotificationDeliveryResult,
    NotificationProvider,
)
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
    action_id: str | None = None,
) -> StagedAction:
    start_time = start or datetime.now(timezone.utc)
    return StagedAction(
        action_id=action_id or str(uuid.uuid4()),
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


def get_session_record(repo: InMemorySessionRepository, session_id: str) -> dict[str, Any]:
    """Retrieve internal dictionary record from InMemorySessionRepository."""
    for s in repo._sessions:
        if s["id"] == session_id:
            return s
    raise KeyError(f"Session '{session_id}' not found in in-memory repository.")


# ==============================================================================
# 1. Provider Tests
# ==============================================================================

class TestNotificationProvider:
    """Verifies fake provider behavior, idempotency, and fail-closed production config."""

    @pytest.mark.asyncio
    async def test_fake_provider_confirmed_success(self):
        provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        now = datetime.now(timezone.utc)
        req = NotificationDeliveryRequest(
            session_id="s1",
            approval_id="a1",
            task_name="Study",
            start_time=now,
            end_time=now + timedelta(hours=1),
            duration_mins=60,
            idempotency_key="key-s1",
        )
        res = await provider.deliver(req)
        assert res.status == DeliveryStatus.SUCCESS
        assert res.provider_message_id == "fake-msg-s1"
        assert res.error_message is None
        assert res.supports_idempotency is True

    @pytest.mark.asyncio
    async def test_fake_provider_retryable_failure(self):
        provider = FakeNotificationProvider(default_status=DeliveryStatus.RETRYABLE_FAILURE)
        now = datetime.now(timezone.utc)
        req = NotificationDeliveryRequest(
            session_id="s2",
            approval_id="a2",
            task_name="Study",
            start_time=now,
            end_time=now + timedelta(hours=1),
            duration_mins=60,
            idempotency_key="key-s2",
        )
        res = await provider.deliver(req)
        assert res.status == DeliveryStatus.RETRYABLE_FAILURE
        assert res.error_message is not None
        assert "temporary" in res.error_message.lower()

    @pytest.mark.asyncio
    async def test_fake_provider_permanent_failure(self):
        provider = FakeNotificationProvider(default_status=DeliveryStatus.PERMANENT_FAILURE)
        now = datetime.now(timezone.utc)
        req = NotificationDeliveryRequest(
            session_id="s3",
            approval_id="a3",
            task_name="Study",
            start_time=now,
            end_time=now + timedelta(hours=1),
            duration_mins=60,
            idempotency_key="key-s3",
        )
        res = await provider.deliver(req)
        assert res.status == DeliveryStatus.PERMANENT_FAILURE
        assert res.error_message is not None

    @pytest.mark.asyncio
    async def test_fake_provider_ambiguous_outcome(self):
        provider = FakeNotificationProvider(default_status=DeliveryStatus.AMBIGUOUS)
        now = datetime.now(timezone.utc)
        req = NotificationDeliveryRequest(
            session_id="s4",
            approval_id="a4",
            task_name="Study",
            start_time=now,
            end_time=now + timedelta(hours=1),
            duration_mins=60,
            idempotency_key="key-s4",
        )
        res = await provider.deliver(req)
        assert res.status == DeliveryStatus.AMBIGUOUS
        assert "timeout" in res.error_message.lower()

    @pytest.mark.asyncio
    async def test_fake_provider_key_override_sequence(self):
        provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        provider.set_override(
            "key-seq",
            [DeliveryStatus.RETRYABLE_FAILURE, DeliveryStatus.SUCCESS],
        )
        now = datetime.now(timezone.utc)
        req = NotificationDeliveryRequest(
            session_id="s-seq",
            approval_id="a-seq",
            task_name="Task",
            start_time=now,
            end_time=now + timedelta(hours=1),
            duration_mins=60,
            idempotency_key="key-seq",
        )
        first = await provider.deliver(req)
        assert first.status == DeliveryStatus.RETRYABLE_FAILURE

        second = await provider.deliver(req)
        assert second.status == DeliveryStatus.SUCCESS

    @pytest.mark.asyncio
    async def test_fake_provider_history_tracking(self):
        provider = FakeNotificationProvider()
        now = datetime.now(timezone.utc)
        req = NotificationDeliveryRequest(
            session_id="s-hist",
            approval_id="a-hist",
            task_name="Task",
            start_time=now,
            end_time=now + timedelta(hours=1),
            duration_mins=60,
            idempotency_key="key-hist",
        )
        await provider.deliver(req)
        assert len(provider.history) == 1
        assert provider.history[0].session_id == "s-hist"

    def test_provider_production_fail_closed(self):
        with patch.object(cloud_settings, "ENVIRONMENT", "production"), \
             patch.object(cloud_settings, "NOTIFICATION_PROVIDER", "fake"):
            with pytest.raises(RuntimeError, match="Production environment requires a real configured notification provider"):
                get_notification_provider()

    def test_provider_unsupported_provider_raises(self):
        with patch.object(cloud_settings, "ENVIRONMENT", "development"), \
             patch.object(cloud_settings, "NOTIFICATION_PROVIDER", "unsupported_xyz"):
            with pytest.raises(ValueError, match="Unsupported notification provider"):
                get_notification_provider()


# ==============================================================================
# 2. Retry Policy Tests
# ==============================================================================

class TestRetryPolicy:
    """Verifies exponential backoff calculations and input validation."""

    def test_retry_policy_exponential_backoff_calculation(self):
        policy = RetryPolicy(
            max_attempts=4,
            initial_backoff_seconds=10.0,
            backoff_multiplier=2.0,
            max_backoff_seconds=300.0,
        )
        assert policy.calculate_backoff_seconds(1) == 10.0
        assert policy.calculate_backoff_seconds(2) == 20.0
        assert policy.calculate_backoff_seconds(3) == 40.0
        assert policy.calculate_backoff_seconds(4) == 80.0

    def test_retry_policy_max_backoff_ceiling(self):
        policy = RetryPolicy(
            max_attempts=10,
            initial_backoff_seconds=100.0,
            backoff_multiplier=2.0,
            max_backoff_seconds=250.0,
        )
        assert policy.calculate_backoff_seconds(1) == 100.0
        assert policy.calculate_backoff_seconds(2) == 200.0
        assert policy.calculate_backoff_seconds(3) == 250.0
        assert policy.calculate_backoff_seconds(5) == 250.0

    def test_retry_policy_validation_rejects_zero_or_negative_max_attempts(self):
        with pytest.raises(ValueError, match="max_attempts must be at least 1"):
            RetryPolicy(max_attempts=0)
        with pytest.raises(ValueError, match="max_attempts must be at least 1"):
            RetryPolicy(max_attempts=-1)

    def test_retry_policy_validation_rejects_negative_or_zero_initial_backoff(self):
        with pytest.raises(ValueError, match="initial_backoff_seconds must be positive"):
            RetryPolicy(initial_backoff_seconds=0.0)
        with pytest.raises(ValueError, match="initial_backoff_seconds must be positive"):
            RetryPolicy(initial_backoff_seconds=-5.0)

    def test_retry_policy_validation_rejects_multiplier_under_one(self):
        with pytest.raises(ValueError, match="backoff_multiplier must be >= 1.0"):
            RetryPolicy(backoff_multiplier=0.5)

    def test_retry_policy_validation_rejects_max_backoff_less_than_initial(self):
        with pytest.raises(ValueError, match="max_backoff_seconds .* cannot be less than initial_backoff_seconds"):
            RetryPolicy(initial_backoff_seconds=100.0, max_backoff_seconds=50.0)


# ==============================================================================
# 3. Notification Dispatcher Core Tests
# ==============================================================================

class TestNotificationDispatcherCore:
    """Verifies dispatch lifecycle coordination, retry scheduling, and failure handling."""

    @pytest.mark.asyncio
    async def test_dispatcher_confirmed_success_marks_delivered(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        dispatcher = NotificationDispatcher(repository=repo, provider=provider)

        result = await dispatcher.dispatch_claimed_session(claimed)
        assert result.status == DeliveryStatus.SUCCESS

        # Confirm persistent delivery state in repo
        record = get_session_record(repo, claimed.session_id)
        assert record["notification_status"] == "delivered"
        assert record["delivered_at"] is not None
        assert record["claim_token"] is None

    @pytest.mark.asyncio
    async def test_dispatcher_retryable_failure_schedules_next_retry(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        provider = FakeNotificationProvider(default_status=DeliveryStatus.RETRYABLE_FAILURE)
        policy = RetryPolicy(max_attempts=3, initial_backoff_seconds=30.0)
        dispatcher = NotificationDispatcher(
            repository=repo,
            provider=provider,
            retry_policy=policy,
            clock=lambda: now,
        )

        result = await dispatcher.dispatch_claimed_session(claimed)
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE

        record = get_session_record(repo, claimed.session_id)
        assert record["notification_status"] == "pending"
        assert record["delivery_attempts"] == 1
        assert record["next_retry_at"] == now + timedelta(seconds=30.0)
        assert record["last_attempt_at"] == now
        assert record["claim_token"] is None

    @pytest.mark.asyncio
    async def test_dispatcher_retry_delay_exponential_growth(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)

        provider = FakeNotificationProvider(default_status=DeliveryStatus.RETRYABLE_FAILURE)
        policy = RetryPolicy(max_attempts=4, initial_backoff_seconds=10.0, backoff_multiplier=2.0)
        dispatcher = NotificationDispatcher(
            repository=repo,
            provider=provider,
            retry_policy=policy,
            clock=lambda: now,
        )

        # Attempt 1
        claimed1 = repo.claim_due_sessions(now_utc=now)[0]
        assert claimed1.delivery_attempts == 0
        await dispatcher.dispatch_claimed_session(claimed1)
        record1 = get_session_record(repo, claimed1.session_id)
        assert record1["delivery_attempts"] == 1
        assert record1["next_retry_at"] == now + timedelta(seconds=10.0)

        # Fast forward time past retry 1
        now2 = now + timedelta(seconds=15.0)
        dispatcher.clock = lambda: now2
        claimed2 = repo.claim_due_sessions(now_utc=now2)[0]
        assert claimed2.delivery_attempts == 1
        await dispatcher.dispatch_claimed_session(claimed2)
        record2 = get_session_record(repo, claimed2.session_id)
        assert record2["delivery_attempts"] == 2
        assert record2["next_retry_at"] == now2 + timedelta(seconds=20.0)

    @pytest.mark.asyncio
    async def test_dispatcher_exhausted_retries_marks_terminal_failed(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)

        provider = FakeNotificationProvider(default_status=DeliveryStatus.RETRYABLE_FAILURE)
        policy = RetryPolicy(max_attempts=2, initial_backoff_seconds=5.0)
        dispatcher = NotificationDispatcher(
            repository=repo,
            provider=provider,
            retry_policy=policy,
            clock=lambda: now,
        )

        # Attempt 1 (retries remaining)
        claimed1 = repo.claim_due_sessions(now_utc=now)[0]
        await dispatcher.dispatch_claimed_session(claimed1)
        assert get_session_record(repo, claimed1.session_id)["notification_status"] == "pending"

        # Attempt 2 (max reached -> terminal failure)
        now2 = now + timedelta(seconds=10.0)
        dispatcher.clock = lambda: now2
        claimed2 = repo.claim_due_sessions(now_utc=now2)[0]
        assert claimed2.delivery_attempts == 1

        result = await dispatcher.dispatch_claimed_session(claimed2)
        record = get_session_record(repo, claimed2.session_id)
        assert record["notification_status"] == "failed"
        assert record["delivery_attempts"] == 2
        assert "MAX_ATTEMPTS_EXCEEDED" in (record.get("last_failure_reason") or "")
        assert record["claim_token"] is None

    @pytest.mark.asyncio
    async def test_dispatcher_permanent_failure_marks_terminal_failed_immediately(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        provider = FakeNotificationProvider(default_status=DeliveryStatus.PERMANENT_FAILURE)
        dispatcher = NotificationDispatcher(repository=repo, provider=provider)

        result = await dispatcher.dispatch_claimed_session(claimed)
        assert result.status == DeliveryStatus.PERMANENT_FAILURE

        record = get_session_record(repo, claimed.session_id)
        assert record["notification_status"] == "failed"
        assert record["delivery_attempts"] == 1
        assert "PERMANENT_FAILURE" in (record.get("last_failure_reason") or "")
        assert record["claim_token"] is None

    @pytest.mark.asyncio
    async def test_dispatcher_ambiguous_with_idempotency_schedules_retry(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        # Ambiguous timeout, but provider supports idempotency -> safe to retry
        provider = FakeNotificationProvider(
            default_status=DeliveryStatus.AMBIGUOUS,
            supports_idempotency=True,
        )
        dispatcher = NotificationDispatcher(repository=repo, provider=provider)

        result = await dispatcher.dispatch_claimed_session(claimed)
        assert result.status == DeliveryStatus.AMBIGUOUS

        record = get_session_record(repo, claimed.session_id)
        assert record["notification_status"] == "pending"
        assert record["delivery_attempts"] == 1
        assert record["next_retry_at"] is not None

    @pytest.mark.asyncio
    async def test_dispatcher_ambiguous_without_idempotency_marks_failed_preventing_dupes(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        # Ambiguous outcome and provider does NOT support idempotency -> do not retry, fail terminal
        provider = FakeNotificationProvider(
            default_status=DeliveryStatus.AMBIGUOUS,
            supports_idempotency=False,
        )
        dispatcher = NotificationDispatcher(repository=repo, provider=provider)

        result = await dispatcher.dispatch_claimed_session(claimed)
        assert result.status == DeliveryStatus.AMBIGUOUS

        record = get_session_record(repo, claimed.session_id)
        assert record["notification_status"] == "failed"
        assert "AMBIGUOUS_NON_IDEMPOTENT" in (record.get("last_failure_reason") or "")

    @pytest.mark.asyncio
    async def test_dispatcher_timeout_does_not_record_false_success(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        provider = FakeNotificationProvider(default_status=DeliveryStatus.AMBIGUOUS)
        dispatcher = NotificationDispatcher(repository=repo, provider=provider)

        await dispatcher.dispatch_claimed_session(claimed)
        record = get_session_record(repo, claimed.session_id)
        assert record["notification_status"] != "delivered"
        assert record.get("delivered_at") is None

    @pytest.mark.asyncio
    async def test_dispatcher_ambiguous_does_not_record_false_failure_when_idempotent(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        provider = FakeNotificationProvider(
            default_status=DeliveryStatus.AMBIGUOUS,
            supports_idempotency=True,
        )
        policy = RetryPolicy(max_attempts=3)
        dispatcher = NotificationDispatcher(
            repository=repo,
            provider=provider,
            retry_policy=policy,
        )

        await dispatcher.dispatch_claimed_session(claimed)
        record = get_session_record(repo, claimed.session_id)
        # Should be scheduled for retry ('pending'), not prematurely marked 'failed'
        assert record["notification_status"] == "pending"

    @pytest.mark.asyncio
    async def test_dispatcher_uses_stable_idempotency_key_across_retries(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)

        provider = FakeNotificationProvider(default_status=DeliveryStatus.RETRYABLE_FAILURE)
        dispatcher = NotificationDispatcher(repository=repo, provider=provider, clock=lambda: now)

        claimed1 = repo.claim_due_sessions(now_utc=now)[0]
        await dispatcher.dispatch_claimed_session(claimed1)

        now2 = now + timedelta(seconds=20.0)
        dispatcher.clock = lambda: now2
        claimed2 = repo.claim_due_sessions(now_utc=now2)[0]
        await dispatcher.dispatch_claimed_session(claimed2)

        assert len(provider.history) == 2
        req1, req2 = provider.history[0], provider.history[1]
        assert req1.idempotency_key == req2.idempotency_key
        assert req1.idempotency_key == f"session-notify-{claimed1.session_id}"

    @pytest.mark.asyncio
    async def test_dispatcher_batch_isolates_failures_across_sessions(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now, task_name="Task A")
        commit_sample_plan(repo, start_time=now, task_name="Task B")
        claimed = repo.claim_due_sessions(now_utc=now, batch_size=10)
        assert len(claimed) == 2

        provider = FakeNotificationProvider()
        # Fail the first session permanently, but succeed for the second
        provider.set_override(
            f"session-notify-{claimed[0].session_id}",
            [DeliveryStatus.PERMANENT_FAILURE],
        )
        provider.set_override(
            f"session-notify-{claimed[1].session_id}",
            [DeliveryStatus.SUCCESS],
        )

        dispatcher = NotificationDispatcher(repository=repo, provider=provider)
        results = await dispatcher.dispatch_batch(claimed)

        assert len(results) == 2
        assert results[0].status == DeliveryStatus.PERMANENT_FAILURE
        assert results[1].status == DeliveryStatus.SUCCESS

        assert get_session_record(repo, claimed[0].session_id)["notification_status"] == "failed"
        assert get_session_record(repo, claimed[1].session_id)["notification_status"] == "delivered"

    @pytest.mark.asyncio
    async def test_dispatcher_handles_provider_unexpected_exception_as_ambiguous(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        mock_provider = MagicMock(spec=NotificationProvider)
        mock_provider.deliver = AsyncMock(side_effect=RuntimeError("Provider network crash"))

        dispatcher = NotificationDispatcher(repository=repo, provider=mock_provider)
        result = await dispatcher.dispatch_claimed_session(claimed)

        assert result.status == DeliveryStatus.AMBIGUOUS
        # Handled gracefully, marked pending retry
        assert get_session_record(repo, claimed.session_id)["notification_status"] == "pending"

    @pytest.mark.asyncio
    async def test_dispatcher_strictly_no_llm_or_gemini_invocations(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        dispatcher = NotificationDispatcher(repository=repo, provider=FakeNotificationProvider())

        with patch("local.llm.provider.LLMProvider.generate", create=True) as mock_llm:
            await dispatcher.dispatch_claimed_session(claimed)
            mock_llm.assert_not_called()

    @pytest.mark.asyncio
    async def test_dispatcher_strictly_no_direct_sql_or_table_bypassing(self):
        mock_repo = MagicMock(spec=SessionRepository)
        now = datetime.now(timezone.utc)
        claimed = ClaimedSession(
            session_id="s10",
            approval_id="a10",
            task_name="Task",
            start_time=now,
            end_time=now + timedelta(hours=1),
            duration_mins=60,
            notification_status="claimed",
            claimed_at=now,
            claim_expires_at=now + timedelta(minutes=5),
            claim_token="valid-tok",
            claim_owner="worker-1",
        )
        dispatcher = NotificationDispatcher(
            repository=mock_repo,
            provider=FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS),
        )

        await dispatcher.dispatch_claimed_session(claimed)
        # Verified that dispatcher exclusively invoked repository contract methods
        mock_repo.record_delivery_success.assert_called_once_with(
            session_id="s10",
            claim_token="valid-tok",
            delivered_at=mock_repo.record_delivery_success.call_args[1]["delivered_at"],
        )


# ==============================================================================
# 4. Claim Ownership and Recovery Tests
# ==============================================================================

class TestClaimOwnershipAndStaleWorkerProtection:
    """Verifies that stale workers cannot overwrite newer owner state after expiration/reclamation."""

    @pytest.mark.asyncio
    async def test_valid_claim_token_allows_delivery_success(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        ok = repo.record_delivery_success(
            session_id=claimed.session_id,
            claim_token=claimed.claim_token,
        )
        assert ok is True

    @pytest.mark.asyncio
    async def test_stale_claim_token_cannot_mark_delivered(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        with pytest.raises(StaleClaimError, match="Stale claim token"):
            repo.record_delivery_success(
                session_id=claimed.session_id,
                claim_token="stale-invalid-token",
            )

    @pytest.mark.asyncio
    async def test_stale_claim_token_cannot_schedule_retry(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        with pytest.raises(StaleClaimError, match="Stale claim token"):
            repo.record_delivery_retry(
                session_id=claimed.session_id,
                claim_token="stale-invalid-token",
                reason="failure",
                next_retry_at=now + timedelta(seconds=60),
            )

    @pytest.mark.asyncio
    async def test_stale_claim_token_cannot_mark_failed(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        with pytest.raises(StaleClaimError, match="Stale claim token"):
            repo.record_delivery_failure(
                session_id=claimed.session_id,
                claim_token="stale-invalid-token",
                reason="permanent_failure",
            )

    @pytest.mark.asyncio
    async def test_reclaimed_session_preserves_logical_notification_identity(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)

        claimed1 = repo.claim_due_sessions(now_utc=now, lease_seconds=10)[0]
        # Simulate lease expiry and second worker claiming
        now_later = now + timedelta(seconds=15)
        claimed2 = repo.claim_due_sessions(now_utc=now_later, lease_seconds=10)[0]

        assert claimed1.session_id == claimed2.session_id
        assert claimed1.claim_token != claimed2.claim_token
        # Logical notification identity is tied to session_id
        dispatcher = NotificationDispatcher(repository=repo, provider=FakeNotificationProvider())
        assert dispatcher.build_idempotency_key(claimed1) == dispatcher.build_idempotency_key(claimed2)

    @pytest.mark.asyncio
    async def test_lease_expiration_during_slow_provider_call_protects_new_owner(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)

        # Worker 1 claims session with short lease of 5 seconds
        claimed_w1 = repo.claim_due_sessions(now_utc=now, lease_seconds=5, worker_id="w1")[0]

        # Worker 1 contacts slow provider; meanwhile, lease expires and Worker 2 reclaims session
        now_expired = now + timedelta(seconds=10)
        claimed_w2 = repo.claim_due_sessions(now_utc=now_expired, lease_seconds=60, worker_id="w2")[0]

        # Worker 1 finishes provider call and attempts to update repo with its stale token
        dispatcher_w1 = NotificationDispatcher(
            repository=repo,
            provider=FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS),
        )

        # Dispatcher catches StaleClaimError and does not overwrite Worker 2's active claim
        await dispatcher_w1.dispatch_claimed_session(claimed_w1)

        record = get_session_record(repo, claimed_w1.session_id)
        assert record["notification_status"] == "claimed"
        assert record["claim_token"] == claimed_w2.claim_token
        assert record["claim_owner"] == "w2"

    @pytest.mark.asyncio
    async def test_worker_crash_before_sending_leaves_session_recoverable(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)

        # Worker claims session and crashes immediately
        claimed = repo.claim_due_sessions(now_utc=now, lease_seconds=5)[0]

        # After lease expiry, session is reclaimed by recovery worker
        now_after_lease = now + timedelta(seconds=10)
        reclaimed = repo.claim_due_sessions(now_utc=now_after_lease)[0]
        assert reclaimed.session_id == claimed.session_id
        assert reclaimed.notification_status == "claimed"

    @pytest.mark.asyncio
    async def test_worker_crash_after_provider_success_reclaimed_safely(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)

        claimed1 = repo.claim_due_sessions(now_utc=now, lease_seconds=5)[0]
        # Simulate worker sending to provider with idempotency key, but crashing before DB update
        provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        req = NotificationDispatcher(repo, provider).build_delivery_request(claimed1)
        await provider.deliver(req)

        # Worker 2 reclaims session after lease expiry and dispatches using same stable key
        now_after = now + timedelta(seconds=10)
        claimed2 = repo.claim_due_sessions(now_utc=now_after)[0]
        dispatcher2 = NotificationDispatcher(repo, provider)
        await dispatcher2.dispatch_claimed_session(claimed2)

        # Session successfully marked delivered by Worker 2
        record = get_session_record(repo, claimed1.session_id)
        assert record["notification_status"] == "delivered"


# ==============================================================================
# 5. Repository Delivery Transitions Tests
# ==============================================================================

class TestRepositoryDeliveryTransitions:
    """Verifies atomic state transitions, query filters, and Supabase RPC mapping."""

    def test_in_memory_record_delivery_success(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        ok = repo.record_delivery_success(
            session_id=claimed.session_id,
            claim_token=claimed.claim_token,
            delivered_at=now,
        )
        assert ok is True
        rec = get_session_record(repo, claimed.session_id)
        assert rec["notification_status"] == "delivered"
        assert rec["delivered_at"] == now
        assert rec["delivery_attempts"] == 1

    def test_in_memory_record_delivery_retry(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        next_time = now + timedelta(seconds=60)
        ok = repo.record_delivery_retry(
            session_id=claimed.session_id,
            claim_token=claimed.claim_token,
            reason="temporary_network_drop",
            next_retry_at=next_time,
            attempt_at=now,
        )
        assert ok is True
        rec = get_session_record(repo, claimed.session_id)
        assert rec["notification_status"] == "pending"
        assert rec["delivery_attempts"] == 1
        assert rec["next_retry_at"] == next_time
        assert rec["last_failure_reason"] == "temporary_network_drop"

    def test_in_memory_record_delivery_failure(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        ok = repo.record_delivery_failure(
            session_id=claimed.session_id,
            claim_token=claimed.claim_token,
            reason="unregistered_recipient",
            failed_at=now,
        )
        assert ok is True
        rec = get_session_record(repo, claimed.session_id)
        assert rec["notification_status"] == "failed"
        assert rec["delivery_attempts"] == 1
        assert rec["last_failure_reason"] == "unregistered_recipient"

    def test_due_session_eligibility_respects_next_retry_at_future(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        future_retry = now + timedelta(minutes=10)
        repo.record_delivery_retry(
            session_id=claimed.session_id,
            claim_token=claimed.claim_token,
            reason="backoff",
            next_retry_at=future_retry,
        )

        # Immediate next poll: session should NOT be claimed because next_retry_at is in the future
        re_claimed = repo.claim_due_sessions(now_utc=now + timedelta(seconds=5))
        assert len(re_claimed) == 0

    def test_due_session_eligibility_picks_up_when_next_retry_at_reached(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        retry_time = now + timedelta(seconds=30)
        repo.record_delivery_retry(
            session_id=claimed.session_id,
            claim_token=claimed.claim_token,
            reason="backoff",
            next_retry_at=retry_time,
        )

        # After retry_time, session becomes eligible again
        re_claimed = repo.claim_due_sessions(now_utc=now + timedelta(seconds=31))
        assert len(re_claimed) == 1
        assert re_claimed[0].delivery_attempts == 1

    def test_terminal_failed_sessions_never_claimed(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now)
        claimed = repo.claim_due_sessions(now_utc=now)[0]

        repo.record_delivery_failure(
            session_id=claimed.session_id,
            claim_token=claimed.claim_token,
            reason="permanent",
        )

        # Even with time advancing 10 days, terminal 'failed' session is never claimed
        assert len(repo.claim_due_sessions(now_utc=now + timedelta(days=10))) == 0

    def test_supabase_repo_record_delivery_success_rpc_args(self):
        mock_client = MagicMock()
        mock_rpc = MagicMock()
        mock_client.rpc.return_value = mock_rpc
        mock_rpc.execute.return_value = MagicMock(data=True)

        repo = SupabaseSessionRepository(client=mock_client)
        now = datetime.now(timezone.utc)

        ok = repo.record_delivery_success("sess-1", "token-1", delivered_at=now)
        assert ok is True
        mock_client.rpc.assert_called_once_with(
            "record_delivery_success",
            {
                "p_session_id": "sess-1",
                "p_claim_token": "token-1",
                "p_delivered_at": now.isoformat(),
            },
        )

    def test_supabase_repo_record_delivery_retry_rpc_args(self):
        mock_client = MagicMock()
        mock_rpc = MagicMock()
        mock_client.rpc.return_value = mock_rpc
        mock_rpc.execute.return_value = MagicMock(data=True)

        repo = SupabaseSessionRepository(client=mock_client)
        now = datetime.now(timezone.utc)
        retry_at = now + timedelta(seconds=30)

        ok = repo.record_delivery_retry(
            session_id="sess-2",
            claim_token="token-2",
            reason="rate_limited",
            next_retry_at=retry_at,
            attempt_at=now,
        )
        assert ok is True
        mock_client.rpc.assert_called_once_with(
            "record_delivery_retry",
            {
                "p_session_id": "sess-2",
                "p_claim_token": "token-2",
                "p_failure_reason": "rate_limited",
                "p_next_retry_at": retry_at.isoformat(),
                "p_attempt_at": now.isoformat(),
            },
        )

    def test_supabase_repo_record_delivery_failure_rpc_args(self):
        mock_client = MagicMock()
        mock_rpc = MagicMock()
        mock_client.rpc.return_value = mock_rpc
        mock_rpc.execute.return_value = MagicMock(data=True)

        repo = SupabaseSessionRepository(client=mock_client)
        now = datetime.now(timezone.utc)

        ok = repo.record_delivery_failure(
            session_id="sess-3",
            claim_token="token-3",
            reason="bad_payload",
            failed_at=now,
        )
        assert ok is True
        mock_client.rpc.assert_called_once_with(
            "record_delivery_failure",
            {
                "p_session_id": "sess-3",
                "p_claim_token": "token-3",
                "p_failure_reason": "bad_payload",
                "p_failed_at": now.isoformat(),
            },
        )

    def test_supabase_repo_delivery_error_sanitization(self):
        mock_client = MagicMock()
        mock_client.rpc.side_effect = RuntimeError(
            "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.t-ID token leaked"
        )

        repo = SupabaseSessionRepository(client=mock_client)
        with pytest.raises(RepositoryError) as exc_info:
            repo.record_delivery_success("sess-1", "token-1")

        sanitized = str(exc_info.value)
        assert "[REDACTED_JWT]" in sanitized
        assert "eyJhbGciOi" not in sanitized

    def test_existing_plan_commit_idempotency_remains_intact(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        aid = f"appr-{uuid.uuid4()}"
        action = make_staged_action(aid, start=now)
        plan = ActionPlan(approval_id=aid, actions=[action])

        res1 = repo.atomic_commit_plan(plan)
        assert res1.is_idempotent_replay is False

        # Recommitting identical plan returns idempotent replay
        res2 = repo.atomic_commit_plan(plan)
        assert res2.is_idempotent_replay is True


# ==============================================================================
# 6. Scheduler Delivery Integration Tests
# ==============================================================================

class TestSchedulerDeliveryIntegration:
    """Verifies scheduler worker coordination with dispatcher and error isolation."""

    @pytest.mark.asyncio
    async def test_scheduler_worker_polls_claims_and_dispatches_success(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=1))

        provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        dispatcher = NotificationDispatcher(repository=repo, provider=provider)
        worker = SessionSchedulerWorker(repository=repo, dispatcher=dispatcher, clock=lambda: now)

        claimed = await worker.poll_and_claim_due_sessions()
        assert len(claimed) == 1
        assert len(provider.history) == 1

        # Check repository state was updated to delivered
        rec = get_session_record(repo, claimed[0].session_id)
        assert rec["notification_status"] == "delivered"

    @pytest.mark.asyncio
    async def test_scheduler_worker_polls_claims_and_handles_retry_then_reclaims(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=5))

        provider = FakeNotificationProvider(default_status=DeliveryStatus.RETRYABLE_FAILURE)
        policy = RetryPolicy(max_attempts=3, initial_backoff_seconds=10.0)
        current_time = [now]
        dispatcher = NotificationDispatcher(
            repository=repo,
            provider=provider,
            retry_policy=policy,
            clock=lambda: current_time[0],
        )
        worker = SessionSchedulerWorker(
            repository=repo,
            dispatcher=dispatcher,
            clock=lambda: current_time[0],
        )

        claimed = await worker.poll_and_claim_due_sessions()
        assert len(claimed) == 1
        rec = get_session_record(repo, claimed[0].session_id)
        assert rec["notification_status"] == "pending"
        assert rec["delivery_attempts"] == 1

        # Advance time past backoff delay and simulate success on second attempt
        provider.default_status = DeliveryStatus.SUCCESS
        current_time[0] = now + timedelta(seconds=15.0)

        claimed2 = await worker.poll_and_claim_due_sessions()
        assert len(claimed2) == 1
        rec2 = get_session_record(repo, claimed2[0].session_id)
        assert rec2["notification_status"] == "delivered"

    @pytest.mark.asyncio
    async def test_scheduler_worker_resilience_dispatch_failure_does_not_crash_scheduler(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=1))

        mock_dispatcher = MagicMock(spec=NotificationDispatcher)
        mock_dispatcher.dispatch_batch = AsyncMock(side_effect=RuntimeError("Dispatcher crash"))

        worker = SessionSchedulerWorker(repository=repo, dispatcher=mock_dispatcher)
        # Should not raise exception
        claimed = await worker.poll_and_claim_due_sessions()
        assert len(claimed) == 0

    @pytest.mark.asyncio
    async def test_scheduler_worker_bounded_batch_dispatching(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        for i in range(5):
            commit_sample_plan(repo, start_time=now - timedelta(minutes=i + 1), task_name=f"Task {i}")

        provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        dispatcher = NotificationDispatcher(repository=repo, provider=provider)
        worker = SessionSchedulerWorker(repository=repo, dispatcher=dispatcher, batch_size=2, clock=lambda: now)

        claimed = await worker.poll_and_claim_due_sessions()
        assert len(claimed) == 2
        assert len(provider.history) == 2

    @pytest.mark.asyncio
    async def test_scheduler_worker_disabled_flag_respected(self):
        worker = SessionSchedulerWorker()
        assert not worker.is_running
        worker.start()
        assert worker.is_running
        worker.stop()
        assert not worker.is_running

    @pytest.mark.asyncio
    async def test_scheduler_worker_no_external_network_calls_with_fake_provider(self):
        repo = InMemorySessionRepository()
        now = datetime.now(timezone.utc)
        commit_sample_plan(repo, start_time=now - timedelta(minutes=1))

        provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        dispatcher = NotificationDispatcher(repository=repo, provider=provider)
        worker = SessionSchedulerWorker(repository=repo, dispatcher=dispatcher, clock=lambda: now)

        with patch("urllib.request.urlopen") as mock_url, \
             patch("http.client.HTTPConnection") as mock_conn:
            await worker.poll_and_claim_due_sessions()
            mock_url.assert_not_called()
            mock_conn.assert_not_called()
