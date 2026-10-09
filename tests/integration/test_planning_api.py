"""Integration and unit tests for FastAPI Commit Endpoint & Authentication (Phase 3.3)."""

from datetime import datetime, timezone, timedelta
import os
import secrets
from unittest.mock import patch, MagicMock
import uuid
import pytest
import httpx
from httpx import ASGITransport

from cloud.api.app import app
from cloud.api.dependencies import get_session_repository, verify_api_key
from cloud.db.base import IdempotencyConflictError, RepositoryError
from cloud.db.in_memory_session_repo import InMemorySessionRepository


TEST_API_KEY = "test-secret-cloud-key-12345"


@pytest.fixture
def in_memory_repo():
    repo = InMemorySessionRepository()
    return repo


@pytest.fixture
def client(in_memory_repo, monkeypatch):
    """Configures test client with in-memory repository and test API key."""
    monkeypatch.setenv("CLOUD_API_KEY", TEST_API_KEY)
    app.dependency_overrides[get_session_repository] = lambda: in_memory_repo
    yield httpx.AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    app.dependency_overrides.clear()


@pytest.fixture
def ref_time() -> datetime:
    return datetime(2026, 10, 10, 9, 0, 0, tzinfo=timezone.utc)


def make_valid_payload(
    approval_id: str | None = None,
    task_name: str = "Maths",
    duration_mins: int = 60,
    start_time: datetime | None = None,
) -> dict:
    aid = approval_id if approval_id is not None else str(uuid.uuid4())
    start = start_time or datetime(2026, 10, 10, 9, 0, 0, tzinfo=timezone.utc)
    end = start + timedelta(minutes=duration_mins)

    return {
        "approval_id": aid,
        "actions": [
            {
                "action_id": str(uuid.uuid4()),
                "action_type": "create_scheduled_session",
                "approval_id": aid,
                "task_name": task_name,
                "start": start.isoformat(),
                "end": end.isoformat(),
                "duration_mins": duration_mins,
            }
        ],
    }


# =============================================================================
# 1. Application Behavior Tests
# =============================================================================

@pytest.mark.asyncio
async def test_app_imports_and_health_responds(client: httpx.AsyncClient):
    """Health endpoint responds with 200 OK and expected structure."""
    res = await client.get("/health")
    assert res.status_code == 200
    data = res.json()
    assert data["status"] == "healthy"
    assert data["service"] == "cloud-service"


@pytest.mark.asyncio
async def test_health_endpoint_does_not_leak_secrets(client: httpx.AsyncClient):
    """Health endpoint does not expose credentials, tokens, or private paths."""
    res = await client.get("/health")
    text = res.text.lower()
    for token in ["key", "secret", "password", "token", "gemini", "supabase_url"]:
        assert token not in text


@pytest.mark.asyncio
async def test_commit_endpoint_exists(client: httpx.AsyncClient):
    """POST /api/v1/plans/commit exists and rejects missing auth rather than 404."""
    res = await client.post("/api/v1/plans/commit", json={})
    assert res.status_code in (401, 422)


@pytest.mark.asyncio
async def test_commit_endpoint_unsupported_methods_rejected(client: httpx.AsyncClient):
    """GET, PUT, DELETE methods on /api/v1/plans/commit are rejected with 405."""
    for method in ["get", "put", "delete", "patch"]:
        req_fn = getattr(client, method)
        res = await req_fn("/api/v1/plans/commit")
        assert res.status_code == 405


# =============================================================================
# 2. Authentication Tests
# =============================================================================

@pytest.mark.asyncio
async def test_commit_valid_api_key_accepted(client: httpx.AsyncClient):
    """Requests with valid X-API-Key are authorized."""
    payload = make_valid_payload()
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 201


@pytest.mark.asyncio
async def test_commit_missing_api_key_rejected(client: httpx.AsyncClient):
    """Requests without X-API-Key header return 401 Unauthorized."""
    payload = make_valid_payload()
    res = await client.post("/api/v1/plans/commit", json=payload)
    assert res.status_code == 401
    assert "Invalid or missing API key" in res.json()["detail"]


@pytest.mark.asyncio
async def test_commit_invalid_api_key_rejected(client: httpx.AsyncClient):
    """Requests with wrong X-API-Key return 401 Unauthorized."""
    payload = make_valid_payload()
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": "wrong-secret-key"},
    )
    assert res.status_code == 401
    assert "Invalid or missing API key" in res.json()["detail"]


@pytest.mark.asyncio
async def test_commit_empty_api_key_rejected(client: httpx.AsyncClient):
    """Empty X-API-Key header returns 401 Unauthorized."""
    payload = make_valid_payload()
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": ""},
    )
    assert res.status_code == 401


@pytest.mark.asyncio
async def test_commit_whitespace_api_key_rejected(client: httpx.AsyncClient):
    """Whitespace-only X-API-Key header returns 401 Unauthorized."""
    payload = make_valid_payload()
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": "    "},
    )
    assert res.status_code == 401


@pytest.mark.asyncio
async def test_commit_gemini_key_not_accepted(client: httpx.AsyncClient, monkeypatch):
    """GEMINI_API_KEY is rejected if supplied as cloud API key."""
    monkeypatch.setenv("GEMINI_API_KEY", "gemini-secret-token-xyz")
    payload = make_valid_payload()
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": "gemini-secret-token-xyz"},
    )
    assert res.status_code == 401


@pytest.mark.asyncio
async def test_constant_time_comparison_used(client: httpx.AsyncClient):
    """Authentication uses secrets.compare_digest for constant-time comparison."""
    with patch("secrets.compare_digest", wraps=secrets.compare_digest) as mock_cmp:
        payload = make_valid_payload()
        res = await client.post(
            "/api/v1/plans/commit",
            json=payload,
            headers={"X-API-Key": TEST_API_KEY},
        )
        assert res.status_code == 201
        assert mock_cmp.called


@pytest.mark.asyncio
async def test_credentials_not_in_response_bodies(client: httpx.AsyncClient):
    """Response bodies never leak the configured CLOUD_API_KEY."""
    payload = make_valid_payload()
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": "wrong-key"},
    )
    assert TEST_API_KEY not in res.text


@pytest.mark.asyncio
async def test_credentials_not_in_error_messages(client: httpx.AsyncClient):
    """Error message details are generic and do not leak expected credentials."""
    payload = make_valid_payload()
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": "bad"},
    )
    detail = res.json().get("detail", "")
    assert TEST_API_KEY not in detail


@pytest.mark.asyncio
async def test_auth_can_be_overridden_for_tests(client: httpx.AsyncClient):
    """FastAPI dependency overrides can override verify_api_key."""
    app.dependency_overrides[verify_api_key] = lambda: "bypassed-in-test"
    payload = make_valid_payload()
    res = await client.post("/api/v1/plans/commit", json=payload)
    assert res.status_code == 201


# =============================================================================
# 3. Request Validation Tests
# =============================================================================

@pytest.mark.asyncio
async def test_valid_single_session_request(client: httpx.AsyncClient):
    """Valid single-session request returns 201 Created."""
    payload = make_valid_payload()
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 201
    data = res.json()
    assert data["sessions_created"] == 1
    assert data["is_idempotent_replay"] is False


@pytest.mark.asyncio
async def test_valid_multi_session_request(client: httpx.AsyncClient, ref_time: datetime):
    """Valid multi-session request returns 201 Created."""
    aid = str(uuid.uuid4())
    payload = {
        "approval_id": aid,
        "actions": [
            {
                "action_id": str(uuid.uuid4()),
                "action_type": "create_scheduled_session",
                "approval_id": aid,
                "task_name": "Task 1",
                "start": ref_time.isoformat(),
                "end": (ref_time + timedelta(minutes=60)).isoformat(),
                "duration_mins": 60,
            },
            {
                "action_id": str(uuid.uuid4()),
                "action_type": "create_scheduled_session",
                "approval_id": aid,
                "task_name": "Task 2",
                "start": (ref_time + timedelta(minutes=90)).isoformat(),
                "end": (ref_time + timedelta(minutes=150)).isoformat(),
                "duration_mins": 60,
            },
        ],
    }
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 201
    assert res.json()["sessions_created"] == 2


@pytest.mark.asyncio
async def test_missing_approval_id_rejected(client: httpx.AsyncClient):
    """Payload missing approval_id returns 422."""
    payload = make_valid_payload()
    del payload["approval_id"]
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_empty_approval_id_rejected(client: httpx.AsyncClient):
    """Payload with empty approval_id returns 422."""
    payload = make_valid_payload(approval_id="")
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_empty_actions_list_rejected(client: httpx.AsyncClient):
    """Payload with empty actions list returns 422."""
    payload = {"approval_id": str(uuid.uuid4()), "actions": []}
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_missing_required_action_field_rejected(client: httpx.AsyncClient):
    """Action missing task_name returns 422."""
    payload = make_valid_payload()
    del payload["actions"][0]["task_name"]
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_unsupported_action_type_rejected(client: httpx.AsyncClient):
    """Action with unsupported action_type returns 422."""
    payload = make_valid_payload()
    payload["actions"][0]["action_type"] = "create_task"
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_approval_id_mismatch_rejected(client: httpx.AsyncClient):
    """Action approval_id differing from request approval_id returns 422."""
    payload = make_valid_payload()
    payload["actions"][0]["approval_id"] = "different-approval-id"
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_naive_datetime_rejected(client: httpx.AsyncClient):
    """Action with naive datetime (no timezone) returns 422."""
    payload = make_valid_payload()
    payload["actions"][0]["start"] = "2026-10-10T09:00:00"  # No tz offset
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_end_time_before_start_time_rejected(client: httpx.AsyncClient, ref_time: datetime):
    """Action with end time earlier than start time returns 422."""
    payload = make_valid_payload()
    payload["actions"][0]["start"] = ref_time.isoformat()
    payload["actions"][0]["end"] = (ref_time - timedelta(minutes=60)).isoformat()
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_equal_start_and_end_rejected(client: httpx.AsyncClient, ref_time: datetime):
    """Action with equal start and end time returns 422."""
    payload = make_valid_payload()
    payload["actions"][0]["start"] = ref_time.isoformat()
    payload["actions"][0]["end"] = ref_time.isoformat()
    payload["actions"][0]["duration_mins"] = 0
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_incorrect_duration_rejected(client: httpx.AsyncClient):
    """Action with duration_mins not matching start/end delta returns 422."""
    payload = make_valid_payload()
    payload["actions"][0]["duration_mins"] = 999  # Actual delta is 60
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_unexpected_extra_fields_rejected(client: httpx.AsyncClient):
    """Request with extra fields returns 422 Unprocessable Entity."""
    payload = make_valid_payload()
    payload["extra_field"] = "not_allowed"
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 422


# =============================================================================
# 4. Persistence Behavior Tests
# =============================================================================

@pytest.mark.asyncio
async def test_new_commit_returns_201_created(client: httpx.AsyncClient):
    """Initial plan commit returns 201 Created and is_idempotent_replay=False."""
    payload = make_valid_payload()
    res = await client.post(
        "/api/v1/plans/commit",
        json=payload,
        headers={"X-API-Key": TEST_API_KEY},
    )
    assert res.status_code == 201
    assert res.json()["is_idempotent_replay"] is False


@pytest.mark.asyncio
async def test_identical_replay_returns_200_ok(client: httpx.AsyncClient):
    """Submitting the identical plan again returns 200 OK and is_idempotent_replay=True."""
    payload = make_valid_payload()
    # First commit -> 201
    r1 = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    assert r1.status_code == 201

    # Second commit -> 200
    r2 = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    assert r2.status_code == 200
    assert r2.json()["is_idempotent_replay"] is True
    assert r2.json()["sessions_created"] == 1


@pytest.mark.asyncio
async def test_replay_does_not_create_duplicate_sessions(client: httpx.AsyncClient, in_memory_repo: InMemorySessionRepository):
    """Idempotent replay does not duplicate internal database rows."""
    payload = make_valid_payload()
    await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    count_before = len(in_memory_repo.get_stored_sessions(payload["approval_id"]))

    await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    count_after = len(in_memory_repo.get_stored_sessions(payload["approval_id"]))

    assert count_before == 1
    assert count_after == 1


@pytest.mark.asyncio
async def test_conflicting_replay_returns_409_conflict(client: httpx.AsyncClient):
    """Submitting same approval_id with changed task name returns 409 Conflict."""
    aid = str(uuid.uuid4())
    p1 = make_valid_payload(approval_id=aid, task_name="Study Maths")
    p2 = make_valid_payload(approval_id=aid, task_name="Study Physics")

    r1 = await client.post("/api/v1/plans/commit", json=p1, headers={"X-API-Key": TEST_API_KEY})
    assert r1.status_code == 201

    r2 = await client.post("/api/v1/plans/commit", json=p2, headers={"X-API-Key": TEST_API_KEY})
    assert r2.status_code == 409
    assert "differing plan actions" in r2.json()["detail"] or "conflicting" in r2.json()["detail"]


@pytest.mark.asyncio
async def test_different_approval_ids_remain_independent(client: httpx.AsyncClient):
    """Two different approval IDs both commit successfully with 201."""
    p1 = make_valid_payload(approval_id=str(uuid.uuid4()))
    p2 = make_valid_payload(approval_id=str(uuid.uuid4()))

    r1 = await client.post("/api/v1/plans/commit", json=p1, headers={"X-API-Key": TEST_API_KEY})
    r2 = await client.post("/api/v1/plans/commit", json=p2, headers={"X-API-Key": TEST_API_KEY})

    assert r1.status_code == 201
    assert r2.status_code == 201


@pytest.mark.asyncio
async def test_session_count_preserved_in_response(client: httpx.AsyncClient, ref_time: datetime):
    """Response sessions_created reflects exact session count."""
    aid = str(uuid.uuid4())
    payload = {
        "approval_id": aid,
        "actions": [
            {
                "action_id": str(uuid.uuid4()), "action_type": "create_scheduled_session",
                "approval_id": aid, "task_name": "S1", "start": ref_time.isoformat(),
                "end": (ref_time + timedelta(minutes=30)).isoformat(), "duration_mins": 30,
            },
            {
                "action_id": str(uuid.uuid4()), "action_type": "create_scheduled_session",
                "approval_id": aid, "task_name": "S2", "start": (ref_time + timedelta(minutes=40)).isoformat(),
                "end": (ref_time + timedelta(minutes=70)).isoformat(), "duration_mins": 30,
            },
        ],
    }
    res = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    assert res.json()["sessions_created"] == 2


@pytest.mark.asyncio
async def test_request_session_order_preserved(client: httpx.AsyncClient, in_memory_repo: InMemorySessionRepository, ref_time: datetime):
    """Session list order is strictly maintained in persisted records."""
    aid = str(uuid.uuid4())
    payload = {
        "approval_id": aid,
        "actions": [
            {
                "action_id": str(uuid.uuid4()), "action_type": "create_scheduled_session",
                "approval_id": aid, "task_name": "Alpha", "start": ref_time.isoformat(),
                "end": (ref_time + timedelta(minutes=30)).isoformat(), "duration_mins": 30,
            },
            {
                "action_id": str(uuid.uuid4()), "action_type": "create_scheduled_session",
                "approval_id": aid, "task_name": "Beta", "start": (ref_time + timedelta(minutes=45)).isoformat(),
                "end": (ref_time + timedelta(minutes=75)).isoformat(), "duration_mins": 30,
            },
        ],
    }
    await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    stored = in_memory_repo.get_stored_sessions(aid)
    assert [s["task_name"] for s in stored] == ["Alpha", "Beta"]


@pytest.mark.asyncio
async def test_repository_dependency_override_works(client: httpx.AsyncClient):
    """Custom repository instance can be injected via dependency_overrides."""
    custom_repo = InMemorySessionRepository()
    app.dependency_overrides[get_session_repository] = lambda: custom_repo

    payload = make_valid_payload()
    res = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    assert res.status_code == 201
    assert custom_repo.get_by_approval_id(payload["approval_id"]) is not None


@pytest.mark.asyncio
async def test_repository_error_maps_to_503(client: httpx.AsyncClient):
    """RepositoryError during atomic commit maps to HTTP 503 Service Unavailable."""
    failing_repo = MagicMock()
    failing_repo.atomic_commit_plan.side_effect = RepositoryError("Database connection lost")
    app.dependency_overrides[get_session_repository] = lambda: failing_repo

    payload = make_valid_payload()
    res = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    assert res.status_code == 503
    assert "Persistence service is temporarily unavailable" in res.json()["detail"]


@pytest.mark.asyncio
async def test_unexpected_error_maps_to_500(client: httpx.AsyncClient):
    """Unexpected exception maps to HTTP 500 Internal Server Error."""
    crashing_repo = MagicMock()
    crashing_repo.atomic_commit_plan.side_effect = RuntimeError("Catastrophic disk fault")
    app.dependency_overrides[get_session_repository] = lambda: crashing_repo

    payload = make_valid_payload()
    res = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    assert res.status_code == 500
    assert "Internal server error" in res.json()["detail"]


@pytest.mark.asyncio
async def test_error_responses_do_not_leak_database_credentials(client: httpx.AsyncClient):
    """Error responses never leak database connection strings or secret passwords."""
    failing_repo = MagicMock()
    failing_repo.atomic_commit_plan.side_effect = RepositoryError("postgres://admin:superSecret123@db.internal:5432 failed")
    app.dependency_overrides[get_session_repository] = lambda: failing_repo

    payload = make_valid_payload()
    res = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    assert "superSecret123" not in res.text
    assert "postgres://" not in res.text


# =============================================================================
# 5. Side-Effect Boundaries
# =============================================================================

@pytest.mark.asyncio
async def test_no_gemini_or_llm_calls_during_commit(client: httpx.AsyncClient):
    """Proves commit route never invokes LLMProvider or Gemini."""
    with patch("local.llm.provider.LLMProvider.generate", create=True) as mock_llm:
        payload = make_valid_payload()
        res = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
        assert res.status_code == 201
        assert not mock_llm.called


@pytest.mark.asyncio
async def test_no_notification_dispatch_during_commit(client: httpx.AsyncClient):
    """Proves commit route never triggers notification dispatchers."""
    with patch("cloud.services.notification.NotificationDispatcher.dispatch", create=True) as mock_notify:
        payload = make_valid_payload()
        res = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
        assert res.status_code == 201
        assert not mock_notify.called


@pytest.mark.asyncio
async def test_no_scheduler_invocation_during_commit(client: httpx.AsyncClient):
    """Proves commit route never adds background jobs to scheduler."""
    with patch("apscheduler.schedulers.asyncio.AsyncIOScheduler.add_job", create=True) as mock_add_job:
        payload = make_valid_payload()
        res = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
        assert res.status_code == 201
        assert not mock_add_job.called


@pytest.mark.asyncio
async def test_no_direct_database_inserts_in_route(client: httpx.AsyncClient):
    """Proves route delegates strictly to repository.atomic_commit_plan."""
    spy_repo = MagicMock()
    aid = str(uuid.uuid4())
    from shared.schemas.commit import CommitResult
    spy_repo.atomic_commit_plan.return_value = CommitResult(approval_id=aid, sessions_created=1, is_idempotent_replay=False)
    app.dependency_overrides[get_session_repository] = lambda: spy_repo

    payload = make_valid_payload(approval_id=aid)
    res = await client.post("/api/v1/plans/commit", json=payload, headers={"X-API-Key": TEST_API_KEY})
    assert res.status_code == 201
    assert spy_repo.atomic_commit_plan.called
