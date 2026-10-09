"""Phase 3.6 Full Lifecycle End-to-End Integration Tests.

Verifies the complete integration path connecting:
1. Phase 2.5: Approval Request & Human Confirmation
2. Phase 2.6: Action Staging with Recipient Association
3. Phase 3.1 & 3.3: Authenticated FastAPI Plan Commit Endpoint with Token Validation
4. Phase 3.2: Dual-Mode Session Repository & Idempotent Persistence
5. Phase 3.4: Cloud Scheduler Worker, Atomic Due Claiming, & Lease Expiration
6. Phase 3.5: Notification Dispatcher, Deterministic Fake Provider, & Retries

Ensures that mobile push token recipients survive every boundary without being
lost, altered, or replaced, while strictly upholding authentication, idempotency,
and offline testing guarantees.
"""

from datetime import datetime, timedelta, timezone
import logging
from unittest.mock import AsyncMock, MagicMock, patch
import uuid
import httpx
from httpx import ASGITransport
import pytest

from cloud.api.app import app
from cloud.api.dependencies import get_session_repository
from cloud.config.settings import cloud_settings
from cloud.db.base import IdempotencyConflictError, RepositoryError
from cloud.db.in_memory_session_repo import InMemorySessionRepository
from cloud.notifications.dispatcher import NotificationDispatcher, RetryPolicy
from cloud.notifications.provider import (
    DeliveryStatus,
    FakeNotificationProvider,
    NotificationDeliveryRequest,
)
from cloud.scheduler.worker import SessionSchedulerWorker
from local.agent.reasoning.approval import (
    ApprovalRequest,
    approve,
    prepare_approval,
)
from local.agent.reasoning.explainer import ScheduleExplanation
from local.agent.reasoning.staging import (
    ActionPlan,
    StagedAction,
    StagedActionType,
    stage_approved_schedule,
)
from shared.schemas.commit import ClaimedSession, CommitPlanRequest, CommitPlanResponse
from shared.schemas.planning import (
    ApprovalStatus,
    ProposedSession,
    ScheduleProposal,
)


TEST_CLOUD_API_KEY = "test-e2e-cloud-api-key-998877"
SYNTHETIC_PUSH_TOKEN_A = "synthetic_mobile_push_token_device_alpha_12345"
SYNTHETIC_PUSH_TOKEN_B = "synthetic_mobile_push_token_device_beta_67890"


# ==============================================================================
# Fixtures & Helpers
# ==============================================================================

@pytest.fixture
def ref_time() -> datetime:
    return datetime(2026, 10, 10, 9, 0, 0, tzinfo=timezone.utc)


@pytest.fixture
def in_memory_repo() -> InMemorySessionRepository:
    return InMemorySessionRepository()


@pytest.fixture
def client(in_memory_repo: InMemorySessionRepository, monkeypatch: pytest.MonkeyPatch):
    """Configures async test client backed by the in-memory repository and test API key."""
    monkeypatch.setenv("CLOUD_API_KEY", TEST_CLOUD_API_KEY)
    app.dependency_overrides[get_session_repository] = lambda: in_memory_repo
    yield httpx.AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    app.dependency_overrides.clear()


def make_approved_proposal(
    ref_time: datetime,
    task_name: str = "Deep Work",
    duration_mins: int = 60,
) -> ApprovalRequest:
    session = ProposedSession(
        task_name=task_name,
        start=ref_time,
        end=ref_time + timedelta(minutes=duration_mins),
        duration_mins=duration_mins,
    )
    proposal = ScheduleProposal(
        sessions=[session],
        allocated_mins=duration_mins,
        target_mins=duration_mins,
        is_feasible=True,
        warnings=[],
        explanation="Feasible schedule proposal.",
        status=ApprovalStatus.PENDING_APPROVAL,
    )
    explanation = ScheduleExplanation(
        summary=f"Allocated {duration_mins} mins for {task_name}.",
        details="Optimal uninterrupted focus window.",
        suggestions=[],
        is_feasible=True,
        shortfall_mins=0,
        is_fallback=False,
    )
    approval_req = prepare_approval(proposal, explanation)
    return approve(approval_req)


def make_multi_session_approved_proposal(
    ref_time: datetime,
) -> ApprovalRequest:
    s1 = ProposedSession(
        task_name="Session 1",
        start=ref_time,
        end=ref_time + timedelta(minutes=60),
        duration_mins=60,
    )
    s2 = ProposedSession(
        task_name="Session 2",
        start=ref_time + timedelta(minutes=90),
        end=ref_time + timedelta(minutes=150),
        duration_mins=60,
    )
    proposal = ScheduleProposal(
        sessions=[s1, s2],
        allocated_mins=120,
        target_mins=120,
        is_feasible=True,
        warnings=[],
        explanation="Multi-session proposal.",
        status=ApprovalStatus.PENDING_APPROVAL,
    )
    explanation = ScheduleExplanation(
        summary="Scheduled 2 distinct sessions.",
        details="Focus blocks with 30m break.",
        suggestions=[],
        is_feasible=True,
        shortfall_mins=0,
        is_fallback=False,
    )
    approval_req = prepare_approval(proposal, explanation)
    return approve(approval_req)


# ==============================================================================
# 1. Main End-to-End Lifecycle Tests
# ==============================================================================

class TestFullLifecycleE2E:
    """Verifies the complete flow from Phase 2.5 approval to Phase 3.5 delivery."""

    @pytest.mark.asyncio
    async def test_full_lifecycle_approved_plan_to_confirmed_delivery(
        self,
        client: httpx.AsyncClient,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        """Exercises the complete 20-step lifecycle with recipient propagation."""
        # 1-3. Construct proposal, prepare approval request, and approve it
        approved_request = make_approved_proposal(ref_time, task_name="Study Calculus", duration_mins=60)
        assert approved_request.status == ApprovalStatus.APPROVED

        # 4-5. Stage approved schedule associating mobile push recipient
        plan = stage_approved_schedule(approved_request, recipient=SYNTHETIC_PUSH_TOKEN_A)
        assert len(plan.actions) == 1
        assert plan.actions[0].recipient == SYNTHETIC_PUSH_TOKEN_A

        # 6. Build CommitPlanRequest with mobile delivery channel
        commit_request = CommitPlanRequest.from_action_plan(
            plan,
            recipient=SYNTHETIC_PUSH_TOKEN_A,
            delivery_channel="mobile",
        )

        # 7-9. POST /api/v1/plans/commit with valid X-API-Key and verify 201 Created
        resp = await client.post(
            "/api/v1/plans/commit",
            json=commit_request.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 201
        body = resp.json()
        assert body["approval_id"] == approved_request.approval_id
        assert body["sessions_created"] == 1
        assert body["is_idempotent_replay"] is False

        # 10-11. Read stored session from repository and verify recipient matches
        assert len(in_memory_repo._sessions) == 1
        stored_session = in_memory_repo._sessions[0]
        assert stored_session["approval_id"] == approved_request.approval_id
        assert stored_session["recipient"] == SYNTHETIC_PUSH_TOKEN_A
        assert stored_session["notification_status"] == "pending"

        # 12-14. Advance test clock to due time and run session claiming
        due_time = ref_time
        claimed_sessions = in_memory_repo.claim_due_sessions(
            now_utc=due_time,
            batch_size=10,
            lease_seconds=300,
            worker_id="worker-integration-1",
        )
        assert len(claimed_sessions) == 1
        claimed = claimed_sessions[0]
        assert claimed.session_id == stored_session["id"]
        assert claimed.recipient == SYNTHETIC_PUSH_TOKEN_A
        assert claimed.notification_status == "claimed"

        # 15. Pass claim to the NotificationDispatcher configured with FakeProvider
        fake_provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        dispatcher = NotificationDispatcher(
            repository=in_memory_repo,
            provider=fake_provider,
            clock=lambda: due_time,
            require_recipient=True,
        )

        # 16-17. Invoke dispatcher and verify provider receives exact recipient
        delivery_result = await dispatcher.dispatch_claimed_session(claimed)
        assert delivery_result.status == DeliveryStatus.SUCCESS

        assert len(fake_provider.history) == 1
        provider_request = fake_provider.history[0]
        assert provider_request.session_id == claimed.session_id
        assert provider_request.recipient == SYNTHETIC_PUSH_TOKEN_A
        assert provider_request.idempotency_key == f"session-notify-{claimed.session_id}"

        # 18. Verify persistent state updated to delivered
        updated_session = in_memory_repo._sessions[0]
        assert updated_session["notification_status"] == "delivered"
        assert updated_session["delivered_at"] == due_time
        assert updated_session["delivery_attempts"] == 1
        assert updated_session["claim_token"] is None

        # 19-20. Verify delivered session cannot be claimed again and no second notification emitted
        second_claims = in_memory_repo.claim_due_sessions(
            now_utc=due_time + timedelta(minutes=10),
            batch_size=10,
        )
        assert len(second_claims) == 0
        assert len(fake_provider.history) == 1

    @pytest.mark.asyncio
    async def test_multi_session_plan_distinct_recipients_preserved(
        self,
        client: httpx.AsyncClient,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        """Verifies multi-session plans preserve separate recipient tokens without cross-contamination."""
        approved_request = make_multi_session_approved_proposal(ref_time)
        recipients_map = {
            "Session 1": SYNTHETIC_PUSH_TOKEN_A,
            "Session 2": SYNTHETIC_PUSH_TOKEN_B,
        }

        plan = stage_approved_schedule(approved_request, recipients_by_task=recipients_map)
        assert len(plan.actions) == 2
        assert plan.actions[0].recipient == SYNTHETIC_PUSH_TOKEN_A
        assert plan.actions[1].recipient == SYNTHETIC_PUSH_TOKEN_B

        commit_request = CommitPlanRequest.from_action_plan(plan, delivery_channel="mobile")
        resp = await client.post(
            "/api/v1/plans/commit",
            json=commit_request.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 201

        # Claim due sessions at ref_time + 120 (when both are due)
        claimed = in_memory_repo.claim_due_sessions(
            now_utc=ref_time + timedelta(minutes=120),
            batch_size=10,
        )
        assert len(claimed) == 2

        # Verify exact recipient mapping
        s1 = next(s for s in claimed if s.task_name == "Session 1")
        s2 = next(s for s in claimed if s.task_name == "Session 2")
        assert s1.recipient == SYNTHETIC_PUSH_TOKEN_A
        assert s2.recipient == SYNTHETIC_PUSH_TOKEN_B

        # Dispatch both via FakeProvider
        fake_provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        dispatcher = NotificationDispatcher(repository=in_memory_repo, provider=fake_provider)
        results = await dispatcher.dispatch_batch(claimed)

        assert len(results) == 2
        assert all(r.status == DeliveryStatus.SUCCESS for r in results)

        # Confirm provider history matches exactly
        h1 = next(r for r in fake_provider.history if r.session_id == s1.session_id)
        h2 = next(r for r in fake_provider.history if r.session_id == s2.session_id)
        assert h1.recipient == SYNTHETIC_PUSH_TOKEN_A
        assert h2.recipient == SYNTHETIC_PUSH_TOKEN_B

    @pytest.mark.asyncio
    async def test_multi_session_plan_partial_failure_isolation(
        self,
        client: httpx.AsyncClient,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        """Verifies that failure of one session does not halt or corrupt another in the batch."""
        approved_request = make_multi_session_approved_proposal(ref_time)
        recipients_map = {
            "Session 1": SYNTHETIC_PUSH_TOKEN_A,
            "Session 2": SYNTHETIC_PUSH_TOKEN_B,
        }
        plan = stage_approved_schedule(approved_request, recipients_by_task=recipients_map)
        commit_request = CommitPlanRequest.from_action_plan(plan, delivery_channel="mobile")

        await client.post(
            "/api/v1/plans/commit",
            json=commit_request.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )

        claimed = in_memory_repo.claim_due_sessions(now_utc=ref_time + timedelta(minutes=120))
        s1 = next(s for s in claimed if s.task_name == "Session 1")
        s2 = next(s for s in claimed if s.task_name == "Session 2")

        fake_provider = FakeNotificationProvider()
        # Fail Session 1 permanently, succeed Session 2
        fake_provider.set_override(
            f"session-notify-{s1.session_id}",
            [DeliveryStatus.PERMANENT_FAILURE],
        )
        fake_provider.set_override(
            f"session-notify-{s2.session_id}",
            [DeliveryStatus.SUCCESS],
        )

        dispatcher = NotificationDispatcher(repository=in_memory_repo, provider=fake_provider)
        results = await dispatcher.dispatch_batch(claimed)

        assert len(results) == 2
        rec1 = next(s for s in in_memory_repo._sessions if s["id"] == s1.session_id)
        rec2 = next(s for s in in_memory_repo._sessions if s["id"] == s2.session_id)

        assert rec1["notification_status"] == "failed"
        assert rec1["recipient"] == SYNTHETIC_PUSH_TOKEN_A
        assert rec2["notification_status"] == "delivered"
        assert rec2["recipient"] == SYNTHETIC_PUSH_TOKEN_B

    @pytest.mark.asyncio
    async def test_scheduler_worker_e2e_integration_claims_and_delivers_session(
        self,
        client: httpx.AsyncClient,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        """Validates that SessionSchedulerWorker automatically claims and dispatches through the dispatcher."""
        approved = make_approved_proposal(ref_time, task_name="Automated Scheduling")
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        req = CommitPlanRequest.from_action_plan(plan, recipient=SYNTHETIC_PUSH_TOKEN_A)

        resp = await client.post(
            "/api/v1/plans/commit",
            json=req.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 201

        fake_provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        dispatcher = NotificationDispatcher(
            repository=in_memory_repo,
            provider=fake_provider,
            clock=lambda: ref_time,
            require_recipient=True,
        )
        worker = SessionSchedulerWorker(
            repository=in_memory_repo,
            dispatcher=dispatcher,
            clock=lambda: ref_time,
        )

        claimed = await worker.poll_and_claim_due_sessions(now_utc=ref_time)
        assert len(claimed) == 1
        assert claimed[0].recipient == SYNTHETIC_PUSH_TOKEN_A
        assert len(fake_provider.history) == 1
        assert fake_provider.history[0].recipient == SYNTHETIC_PUSH_TOKEN_A
        assert in_memory_repo._sessions[0]["notification_status"] == "delivered"


# ==============================================================================
# 2. Authentication and Input Validation Tests
# ==============================================================================

class TestAuthenticationAndInputValidation:
    """Verifies security boundaries, recipient syntax rules, and error sanitization."""

    @pytest.mark.asyncio
    async def test_commit_endpoint_missing_api_key_401(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        commit_req = CommitPlanRequest.from_action_plan(plan)

        resp = await client.post("/api/v1/plans/commit", json=commit_req.model_dump(mode="json"))
        assert resp.status_code == 401
        assert "API key" in resp.json()["detail"]

    @pytest.mark.asyncio
    async def test_commit_endpoint_invalid_api_key_401(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        commit_req = CommitPlanRequest.from_action_plan(plan)

        resp = await client.post(
            "/api/v1/plans/commit",
            json=commit_req.model_dump(mode="json"),
            headers={"X-API-Key": "wrong-key-value"},
        )
        assert resp.status_code == 401
        assert "API key" in resp.json()["detail"]

    @pytest.mark.asyncio
    async def test_commit_endpoint_valid_api_key_201(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        commit_req = CommitPlanRequest.from_action_plan(plan, recipient=SYNTHETIC_PUSH_TOKEN_A)

        resp = await client.post(
            "/api/v1/plans/commit",
            json=commit_req.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 201
        assert resp.json()["approval_id"] == approved.approval_id

    @pytest.mark.asyncio
    async def test_commit_endpoint_missing_recipient_on_mobile_path_422(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved)  # no recipient
        payload = {
            "approval_id": plan.approval_id,
            "actions": [a.model_dump(mode="json") for a in plan.actions],
            "delivery_channel": "mobile",
            "recipient": None,
        }

        resp = await client.post(
            "/api/v1/plans/commit",
            json=payload,
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 422
        assert "recipient is required on the mobile-delivery path" in str(resp.json())

    @pytest.mark.asyncio
    async def test_commit_endpoint_empty_recipient_422(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved)
        payload = {
            "approval_id": plan.approval_id,
            "actions": [a.model_dump(mode="json") for a in plan.actions],
            "recipient": "",
        }

        resp = await client.post(
            "/api/v1/plans/commit",
            json=payload,
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 422
        assert "recipient must not be empty or whitespace-only" in str(resp.json())

    @pytest.mark.asyncio
    async def test_commit_endpoint_whitespace_recipient_422(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved)
        payload = {
            "approval_id": plan.approval_id,
            "actions": [a.model_dump(mode="json") for a in plan.actions],
            "recipient": "   \t \n ",
        }

        resp = await client.post(
            "/api/v1/plans/commit",
            json=payload,
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 422
        assert "recipient must not be empty or whitespace-only" in str(resp.json())

    @pytest.mark.asyncio
    async def test_commit_endpoint_excessive_length_recipient_422(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved)
        payload = {
            "approval_id": plan.approval_id,
            "actions": [a.model_dump(mode="json") for a in plan.actions],
            "recipient": "t" * 2049,
        }

        resp = await client.post(
            "/api/v1/plans/commit",
            json=payload,
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 422
        assert "exceeds maximum length" in str(resp.json())

    @pytest.mark.asyncio
    async def test_commit_endpoint_extra_unsupported_fields_422(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        payload = CommitPlanRequest.from_action_plan(plan).model_dump(mode="json")
        payload["unsupported_bogus_field"] = "malicious_injection"

        resp = await client.post(
            "/api/v1/plans/commit",
            json=payload,
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 422

    @pytest.mark.asyncio
    async def test_commit_endpoint_parent_child_recipient_mismatch_422(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_B)
        payload = {
            "approval_id": plan.approval_id,
            "actions": [a.model_dump(mode="json") for a in plan.actions],
            "recipient": SYNTHETIC_PUSH_TOKEN_A,  # Mismatch with child action
        }

        resp = await client.post(
            "/api/v1/plans/commit",
            json=payload,
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 422
        assert "does not match request recipient" in str(resp.json())

    @pytest.mark.asyncio
    async def test_commit_endpoint_never_leaks_token_in_error_response(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        secret_token = "secret_confidential_token_9999"
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved)
        # Pass secret token with extra invalid field to trigger validation failure
        payload = {
            "approval_id": plan.approval_id,
            "actions": [a.model_dump(mode="json") for a in plan.actions],
            "recipient": secret_token,
            "extra_field": "invalid",
        }

        resp = await client.post(
            "/api/v1/plans/commit",
            json=payload,
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert resp.status_code == 422
        resp_text = resp.text
        assert secret_token not in resp_text


# ==============================================================================
# 3. Idempotency with Recipient Tests
# ==============================================================================

class TestIdempotencyWithRecipient:
    """Verifies that recipient changes alter the plan fingerprint and prevent payload conflicts."""

    @pytest.mark.asyncio
    async def test_idempotent_replay_with_identical_recipient_200(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        req = CommitPlanRequest.from_action_plan(plan, recipient=SYNTHETIC_PUSH_TOKEN_A)

        # First commit -> 201 Created
        r1 = await client.post(
            "/api/v1/plans/commit",
            json=req.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert r1.status_code == 201
        assert r1.json()["is_idempotent_replay"] is False

        # Identical second commit -> 200 OK idempotent replay
        r2 = await client.post(
            "/api/v1/plans/commit",
            json=req.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert r2.status_code == 200
        assert r2.json()["is_idempotent_replay"] is True

    @pytest.mark.asyncio
    async def test_idempotency_conflict_with_changed_recipient_409(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan1 = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        req1 = CommitPlanRequest.from_action_plan(plan1, recipient=SYNTHETIC_PUSH_TOKEN_A)

        # Commit initial plan with Token A
        r1 = await client.post(
            "/api/v1/plans/commit",
            json=req1.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert r1.status_code == 201

        # Re-commit same approval_id with changed Token B -> 409 Conflict
        plan2 = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_B)
        req2 = CommitPlanRequest.from_action_plan(plan2, recipient=SYNTHETIC_PUSH_TOKEN_B)

        r2 = await client.post(
            "/api/v1/plans/commit",
            json=req2.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert r2.status_code == 409
        assert "conflicting plan actions" in r2.json()["detail"]

    @pytest.mark.asyncio
    async def test_idempotency_conflict_when_recipient_added_to_previously_unspecified_plan_409(
        self,
        client: httpx.AsyncClient,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        # Commit plan without recipient
        plan1 = stage_approved_schedule(approved)
        req1 = CommitPlanRequest.from_action_plan(plan1)

        r1 = await client.post(
            "/api/v1/plans/commit",
            json=req1.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert r1.status_code == 201

        # Re-commit same approval_id but now with recipient -> 409 Conflict
        plan2 = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        req2 = CommitPlanRequest.from_action_plan(plan2, recipient=SYNTHETIC_PUSH_TOKEN_A)

        r2 = await client.post(
            "/api/v1/plans/commit",
            json=req2.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )
        assert r2.status_code == 409
        assert "conflicting plan actions" in r2.json()["detail"]


# ==============================================================================
# 4. Delivery Failure, Ownership, and Recovery Integration Tests
# ==============================================================================

class TestDeliveryFailureAndOwnership:
    """Verifies failure handling, backoff eligibility, and claim protection in end-to-end paths."""

    @pytest.mark.asyncio
    async def test_retryable_failure_preserves_recipient_and_schedules_backoff(
        self,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        in_memory_repo.atomic_commit_plan(plan)

        claimed = in_memory_repo.claim_due_sessions(now_utc=ref_time)[0]
        assert claimed.recipient == SYNTHETIC_PUSH_TOKEN_A

        provider = FakeNotificationProvider(default_status=DeliveryStatus.RETRYABLE_FAILURE)
        policy = RetryPolicy(max_attempts=3, initial_backoff_seconds=30.0)
        dispatcher = NotificationDispatcher(
            repository=in_memory_repo,
            provider=provider,
            retry_policy=policy,
            clock=lambda: ref_time,
        )

        res = await dispatcher.dispatch_claimed_session(claimed)
        assert res.status == DeliveryStatus.RETRYABLE_FAILURE

        # Verify repo state: returned to pending with next_retry_at, recipient intact
        record = in_memory_repo._sessions[0]
        assert record["notification_status"] == "pending"
        assert record["recipient"] == SYNTHETIC_PUSH_TOKEN_A
        assert record["next_retry_at"] == ref_time + timedelta(seconds=30.0)
        assert record["delivery_attempts"] == 1

        # Verify not claimed before retry time
        early_claims = in_memory_repo.claim_due_sessions(now_utc=ref_time + timedelta(seconds=10))
        assert len(early_claims) == 0

        # Re-claimed after retry time; recipient survives
        re_claims = in_memory_repo.claim_due_sessions(now_utc=ref_time + timedelta(seconds=31))
        assert len(re_claims) == 1
        assert re_claims[0].recipient == SYNTHETIC_PUSH_TOKEN_A

    @pytest.mark.asyncio
    async def test_permanent_failure_preserves_recipient_and_marks_failed(
        self,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        in_memory_repo.atomic_commit_plan(plan)

        claimed = in_memory_repo.claim_due_sessions(now_utc=ref_time)[0]
        provider = FakeNotificationProvider(default_status=DeliveryStatus.PERMANENT_FAILURE)
        dispatcher = NotificationDispatcher(repository=in_memory_repo, provider=provider)

        res = await dispatcher.dispatch_claimed_session(claimed)
        assert res.status == DeliveryStatus.PERMANENT_FAILURE

        record = in_memory_repo._sessions[0]
        assert record["notification_status"] == "failed"
        assert record["recipient"] == SYNTHETIC_PUSH_TOKEN_A

        # Terminal session never claimed again
        subsequent = in_memory_repo.claim_due_sessions(now_utc=ref_time + timedelta(days=7))
        assert len(subsequent) == 0

    @pytest.mark.asyncio
    async def test_ambiguous_outcome_with_idempotency_preserves_recipient_and_stable_key(
        self,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        in_memory_repo.atomic_commit_plan(plan)

        provider = FakeNotificationProvider(
            default_status=DeliveryStatus.AMBIGUOUS,
            supports_idempotency=True,
        )
        dispatcher = NotificationDispatcher(repository=in_memory_repo, provider=provider, clock=lambda: ref_time)

        claimed1 = in_memory_repo.claim_due_sessions(now_utc=ref_time)[0]
        await dispatcher.dispatch_claimed_session(claimed1)

        # Should be scheduled for retry, retaining recipient
        rec1 = in_memory_repo._sessions[0]
        assert rec1["notification_status"] == "pending"
        assert rec1["recipient"] == SYNTHETIC_PUSH_TOKEN_A

        # Advance clock to next attempt and succeed
        now_retry = ref_time + timedelta(seconds=20)
        dispatcher.clock = lambda: now_retry
        provider.default_status = DeliveryStatus.SUCCESS

        claimed2 = in_memory_repo.claim_due_sessions(now_utc=now_retry)[0]
        assert claimed2.recipient == SYNTHETIC_PUSH_TOKEN_A
        await dispatcher.dispatch_claimed_session(claimed2)

        # Both attempts must reuse stable idempotency key and recipient
        assert len(provider.history) == 2
        assert provider.history[0].idempotency_key == provider.history[1].idempotency_key
        assert provider.history[0].recipient == SYNTHETIC_PUSH_TOKEN_A
        assert provider.history[1].recipient == SYNTHETIC_PUSH_TOKEN_A
        assert in_memory_repo._sessions[0]["notification_status"] == "delivered"

    @pytest.mark.asyncio
    async def test_ambiguous_outcome_without_idempotency_marks_failed(
        self,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        in_memory_repo.atomic_commit_plan(plan)

        provider = FakeNotificationProvider(
            default_status=DeliveryStatus.AMBIGUOUS,
            supports_idempotency=False,
        )
        dispatcher = NotificationDispatcher(repository=in_memory_repo, provider=provider)

        claimed = in_memory_repo.claim_due_sessions(now_utc=ref_time)[0]
        res = await dispatcher.dispatch_claimed_session(claimed)
        assert res.status == DeliveryStatus.AMBIGUOUS

        # Without idempotency, must terminate as failed to prevent double-delivery
        rec = in_memory_repo._sessions[0]
        assert rec["notification_status"] == "failed"
        assert rec["recipient"] == SYNTHETIC_PUSH_TOKEN_A

    @pytest.mark.asyncio
    async def test_stale_claim_owner_cannot_overwrite_newer_owner_state(
        self,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        in_memory_repo.atomic_commit_plan(plan)

        # Worker A claims with 5 second lease
        claimed_a = in_memory_repo.claim_due_sessions(
            now_utc=ref_time,
            lease_seconds=5,
            worker_id="worker-A",
        )[0]

        # Lease expires; Worker B reclaims session
        claimed_b = in_memory_repo.claim_due_sessions(
            now_utc=ref_time + timedelta(seconds=10),
            lease_seconds=60,
            worker_id="worker-B",
        )[0]
        assert claimed_a.claim_token != claimed_b.claim_token

        # Worker A finishes slow delivery and attempts to update repository
        dispatcher_a = NotificationDispatcher(
            repository=in_memory_repo,
            provider=FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS),
        )
        await dispatcher_a.dispatch_claimed_session(claimed_a)

        # State must remain owned by Worker B under active claim
        rec = in_memory_repo._sessions[0]
        assert rec["notification_status"] == "claimed"
        assert rec["claim_token"] == claimed_b.claim_token
        assert rec["claim_owner"] == "worker-B"
        assert rec["recipient"] == SYNTHETIC_PUSH_TOKEN_A

    @pytest.mark.asyncio
    async def test_lease_expiration_and_recovery_preserves_recipient(
        self,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
        in_memory_repo.atomic_commit_plan(plan)

        # Worker claims session and crashes before calling provider
        in_memory_repo.claim_due_sessions(now_utc=ref_time, lease_seconds=5)

        # After lease expiry, recovery worker reclaims session
        recovered = in_memory_repo.claim_due_sessions(now_utc=ref_time + timedelta(seconds=10))[0]
        assert recovered.recipient == SYNTHETIC_PUSH_TOKEN_A


# ==============================================================================
# 5. Safety, Boundary, and Observability Tests
# ==============================================================================

class TestSafetyAndBoundaryIsolation:
    """Verifies that no LLMs, remote networks, or unmasked credentials leak."""

    @pytest.mark.asyncio
    async def test_full_pipeline_zero_llm_or_gemini_invocations(
        self,
        client: httpx.AsyncClient,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        with patch("local.llm.provider.LLMProvider.generate", create=True) as mock_llm:
            approved = make_approved_proposal(ref_time)
            plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
            commit_req = CommitPlanRequest.from_action_plan(plan)

            await client.post(
                "/api/v1/plans/commit",
                json=commit_req.model_dump(mode="json"),
                headers={"X-API-Key": TEST_CLOUD_API_KEY},
            )

            claimed = in_memory_repo.claim_due_sessions(now_utc=ref_time)
            dispatcher = NotificationDispatcher(
                repository=in_memory_repo,
                provider=FakeNotificationProvider(),
            )
            await dispatcher.dispatch_batch(claimed)

            mock_llm.assert_not_called()

    @pytest.mark.asyncio
    async def test_full_pipeline_zero_external_network_calls(
        self,
        client: httpx.AsyncClient,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        with patch("urllib.request.urlopen") as mock_url, \
             patch("http.client.HTTPConnection") as mock_http:
            approved = make_approved_proposal(ref_time)
            plan = stage_approved_schedule(approved, recipient=SYNTHETIC_PUSH_TOKEN_A)
            commit_req = CommitPlanRequest.from_action_plan(plan)

            await client.post(
                "/api/v1/plans/commit",
                json=commit_req.model_dump(mode="json"),
                headers={"X-API-Key": TEST_CLOUD_API_KEY},
            )

            claimed = in_memory_repo.claim_due_sessions(now_utc=ref_time)
            dispatcher = NotificationDispatcher(
                repository=in_memory_repo,
                provider=FakeNotificationProvider(),
            )
            await dispatcher.dispatch_batch(claimed)

            mock_url.assert_not_called()
            mock_http.assert_not_called()

    @pytest.mark.asyncio
    async def test_sanitized_logging_never_logs_push_token_or_claim_token(
        self,
        client: httpx.AsyncClient,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
        caplog: pytest.LogCaptureFixture,
    ):
        caplog.set_level(logging.INFO)
        secret_push_token = "secret_unique_push_token_xyz98765"

        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved, recipient=secret_push_token)
        commit_req = CommitPlanRequest.from_action_plan(plan)

        await client.post(
            "/api/v1/plans/commit",
            json=commit_req.model_dump(mode="json"),
            headers={"X-API-Key": TEST_CLOUD_API_KEY},
        )

        claimed = in_memory_repo.claim_due_sessions(now_utc=ref_time)
        dispatcher = NotificationDispatcher(
            repository=in_memory_repo,
            provider=FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS),
        )
        await dispatcher.dispatch_batch(claimed)

        logged_content = caplog.text
        # Push token and claim tokens must never be logged
        assert secret_push_token not in logged_content
        assert claimed[0].claim_token not in logged_content
        assert "Delivery confirmed" in logged_content

    @pytest.mark.asyncio
    async def test_mobile_delivery_dispatcher_rejects_missing_recipient(
        self,
        in_memory_repo: InMemorySessionRepository,
        ref_time: datetime,
    ):
        """When require_recipient=True, dispatcher marks sessions lacking recipient as failed."""
        approved = make_approved_proposal(ref_time)
        plan = stage_approved_schedule(approved)  # recipient is None
        in_memory_repo.atomic_commit_plan(plan)

        claimed = in_memory_repo.claim_due_sessions(now_utc=ref_time)[0]
        assert claimed.recipient is None

        provider = FakeNotificationProvider(default_status=DeliveryStatus.SUCCESS)
        dispatcher = NotificationDispatcher(
            repository=in_memory_repo,
            provider=provider,
            require_recipient=True,
        )

        res = await dispatcher.dispatch_claimed_session(claimed)
        assert res.status == DeliveryStatus.PERMANENT_FAILURE

        # Provider was never called
        assert len(provider.history) == 0

        # Repository recorded permanent failure
        rec = in_memory_repo._sessions[0]
        assert rec["notification_status"] == "failed"
        assert "missing_or_invalid_recipient" in (rec["last_failure_reason"] or "")
