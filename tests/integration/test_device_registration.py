"""Integration and unit tests for Device Push Token Registration API (Phase 4.6 Task 2).

Verifies POST /api/v1/devices/register:
- Authorized devices can register tokens (Bearer and X-API-Key)
- Unauthorized requests are rejected with 401 Unauthorized
- Updated tokens overwrite old ones for the same device_id
- Comprehensive edge cases (validation, formats, error handling, privacy)
"""

from __future__ import annotations

import concurrent.futures
from datetime import datetime, timezone
import json
from unittest.mock import MagicMock, patch
import pytest
import httpx
from httpx import ASGITransport

from cloud.api.app import app
from cloud.api.dependencies import get_session_repository, verify_api_key
from cloud.db.base import RepositoryError
from cloud.db.in_memory_session_repo import InMemorySessionRepository
from cloud.db.supabase_session_repo import SupabaseSessionRepository


TEST_CLOUD_API_KEY = "test-cloud-api-key-phase4-task2-secret"


@pytest.fixture
def repo():
    """Isolated in-memory repository fixture for each test."""
    repository = InMemorySessionRepository()
    return repository


@pytest.fixture
def client(repo, monkeypatch):
    """Configures async test client with in-memory repository and configured API key."""
    monkeypatch.setenv("CLOUD_API_KEY", TEST_CLOUD_API_KEY)
    app.dependency_overrides[get_session_repository] = lambda: repo
    yield httpx.AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    app.dependency_overrides.clear()


def make_valid_device_payload(
    device_id: str = "device-uuid-12345",
    push_token: str = "ExponentPushToken[test_token_abc123]",
    platform: str = "ios",
    device_name: str | None = None,
    public_key: str | None = None,
) -> dict:
    """Helper to build a valid device registration request dictionary."""
    payload = {
        "device_id": device_id,
        "push_token": push_token,
        "platform": platform,
    }
    if device_name is not None:
        payload["device_name"] = device_name
    if public_key is not None:
        payload["public_key"] = public_key
    return payload


# =============================================================================
# 1. Happy Path Registration Tests
# =============================================================================

@pytest.mark.asyncio
async def test_register_device_with_bearer_token(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """Authorized device can register push token using Authorization: Bearer header."""
    payload = make_valid_device_payload(
        device_id="iphone-14-pro",
        push_token="ExponentPushToken[ios_token_777]",
        platform="ios",
    )
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    response = await client.post("/api/v1/devices/register", json=payload, headers=headers)

    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "registered"
    assert data["device_id"] == "iphone-14-pro"
    assert "registered_at" in data

    # Verify registered_at is a valid ISO 8601 UTC timestamp
    parsed_time = datetime.fromisoformat(data["registered_at"])
    assert parsed_time.tzinfo is not None

    # Verify state in repository
    record = repo.get_device("iphone-14-pro")
    assert record is not None
    assert record["device_id"] == "iphone-14-pro"
    assert record["push_token"] == "ExponentPushToken[ios_token_777]"
    assert record["platform"] == "ios"


@pytest.mark.asyncio
async def test_register_device_with_x_api_key(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """Authorized device can register push token using X-API-Key header."""
    payload = make_valid_device_payload(
        device_id="pixel-8-pro",
        push_token="ExponentPushToken[android_token_888]",
        platform="android",
    )
    headers = {"X-API-Key": TEST_CLOUD_API_KEY}

    response = await client.post("/api/v1/devices/register", json=payload, headers=headers)

    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "registered"
    assert data["device_id"] == "pixel-8-pro"

    record = repo.get_device("pixel-8-pro")
    assert record is not None
    assert record["push_token"] == "ExponentPushToken[android_token_888]"
    assert record["platform"] == "android"


@pytest.mark.asyncio
async def test_register_device_platform_variations_and_normalization(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """Test all supported platforms and case-insensitive normalization."""
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    test_cases = [
        ("dev-1", "ios", "ios"),
        ("dev-2", "IOS", "ios"),
        ("dev-3", "Android", "android"),
        ("dev-4", "web", "web"),
        ("dev-5", "unknown", "unknown"),
        ("dev-6", "UNKNOWN", "unknown"),
    ]

    for dev_id, input_platform, expected_platform in test_cases:
        payload = {
            "device_id": dev_id,
            "push_token": f"ExponentPushToken[{dev_id}_token]",
            "platform": input_platform,
        }
        res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
        assert res.status_code == 200, f"Failed for platform {input_platform}: {res.text}"

        stored = repo.get_device(dev_id)
        assert stored is not None
        assert stored["platform"] == expected_platform


@pytest.mark.asyncio
async def test_register_device_default_platform_when_omitted(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """Platform defaults to 'unknown' when omitted from request body."""
    payload = {
        "device_id": "generic-device-99",
        "push_token": "ExponentPushToken[generic_token_99]",
    }
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 200

    stored = repo.get_device("generic-device-99")
    assert stored is not None
    assert stored["platform"] == "unknown"
    assert stored.get("device_name") is None
    assert stored.get("public_key") is None


@pytest.mark.asyncio
async def test_register_device_with_device_name_and_public_key(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """Device registration accepts optional device_name and public_key, returning and storing them."""
    payload = make_valid_device_payload(
        device_id="iphone-16-pro-max",
        push_token="ExponentPushToken[ios_token_999]",
        platform="ios",
        device_name="Alice's iPhone",
        public_key="MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7p+q3w==",
    )
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    response = await client.post("/api/v1/devices/register", json=payload, headers=headers)

    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "registered"
    assert data["device_id"] == "iphone-16-pro-max"
    assert data["device_name"] == "Alice's iPhone"
    assert data["public_key"] == "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7p+q3w=="
    assert "registered_at" in data

    # Verify stored in repository
    record = repo.get_device("iphone-16-pro-max")
    assert record is not None
    assert record["device_id"] == "iphone-16-pro-max"
    assert record["device_name"] == "Alice's iPhone"
    assert record["public_key"] == "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7p+q3w=="


@pytest.mark.asyncio
async def test_register_device_updates_device_name_and_public_key(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """Subsequent registrations for the same device update device_name and public_key."""
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}
    device_id = "updating-meta-device"

    # Step 1: Initial registration
    payload1 = make_valid_device_payload(
        device_id=device_id,
        push_token="ExponentPushToken[tok1]",
        device_name="Initial Name",
        public_key="InitialKey123",
    )
    res1 = await client.post("/api/v1/devices/register", json=payload1, headers=headers)
    assert res1.status_code == 200
    assert res1.json()["device_name"] == "Initial Name"
    assert res1.json()["public_key"] == "InitialKey123"

    # Step 2: Update with new name and new key
    payload2 = make_valid_device_payload(
        device_id=device_id,
        push_token="ExponentPushToken[tok2]",
        device_name="Updated Name",
        public_key="UpdatedKey456",
    )
    res2 = await client.post("/api/v1/devices/register", json=payload2, headers=headers)
    assert res2.status_code == 200
    assert res2.json()["device_name"] == "Updated Name"
    assert res2.json()["public_key"] == "UpdatedKey456"

    # Step 3: Verify state in repository
    stored = repo.get_device(device_id)
    assert stored is not None
    assert stored["push_token"] == "ExponentPushToken[tok2]"
    assert stored["device_name"] == "Updated Name"
    assert stored["public_key"] == "UpdatedKey456"


# =============================================================================
# 2. Token Overwrite & Rotation Tests
# =============================================================================

@pytest.mark.asyncio
async def test_updated_push_token_overwrites_old_token(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """When a device rotates its push token, new token overwrites the old one."""
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}
    device_id = "rotating-device-id"

    # Initial registration with token A
    res1 = await client.post(
        "/api/v1/devices/register",
        json=make_valid_device_payload(device_id=device_id, push_token="ExponentPushToken[initial_token_AAA]"),
        headers=headers,
    )
    assert res1.status_code == 200
    assert repo.get_device(device_id)["push_token"] == "ExponentPushToken[initial_token_AAA]"

    # Rotate to token B
    res2 = await client.post(
        "/api/v1/devices/register",
        json=make_valid_device_payload(device_id=device_id, push_token="ExponentPushToken[rotated_token_BBB]"),
        headers=headers,
    )
    assert res2.status_code == 200
    assert res2.json()["device_id"] == device_id

    # Verify overwritten in database
    updated_record = repo.get_device(device_id)
    assert updated_record["push_token"] == "ExponentPushToken[rotated_token_BBB]"

    # Rotate to token C
    res3 = await client.post(
        "/api/v1/devices/register",
        json=make_valid_device_payload(device_id=device_id, push_token="ExponentPushToken[rotated_token_CCC]"),
        headers=headers,
    )
    assert res3.status_code == 200
    assert repo.get_device(device_id)["push_token"] == "ExponentPushToken[rotated_token_CCC]"


@pytest.mark.asyncio
async def test_multiple_devices_are_independent(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """Registrations and updates for different devices do not collide."""
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    # Register Device 1
    await client.post(
        "/api/v1/devices/register",
        json=make_valid_device_payload(device_id="device-A", push_token="ExponentPushToken[tok-A]"),
        headers=headers,
    )
    # Register Device 2
    await client.post(
        "/api/v1/devices/register",
        json=make_valid_device_payload(device_id="device-B", push_token="ExponentPushToken[tok-B]"),
        headers=headers,
    )

    # Update Device 1
    await client.post(
        "/api/v1/devices/register",
        json=make_valid_device_payload(device_id="device-A", push_token="ExponentPushToken[tok-A-v2]"),
        headers=headers,
    )

    # Device A updated, Device B unchanged
    assert repo.get_device("device-A")["push_token"] == "ExponentPushToken[tok-A-v2]"
    assert repo.get_device("device-B")["push_token"] == "ExponentPushToken[tok-B]"


# =============================================================================
# 3. Authentication & Authorization Tests (401 Unauthorized)
# =============================================================================

@pytest.mark.asyncio
async def test_unauthorized_missing_headers_rejected_401(client: httpx.AsyncClient):
    """Requests with no authentication headers are rejected with 401 Unauthorized."""
    payload = make_valid_device_payload()
    response = await client.post("/api/v1/devices/register", json=payload)
    assert response.status_code == 401
    assert "Invalid or missing API key" in response.json()["detail"]


@pytest.mark.asyncio
async def test_unauthorized_invalid_bearer_token_rejected_401(client: httpx.AsyncClient):
    """Requests with incorrect Bearer token are rejected with 401 Unauthorized."""
    payload = make_valid_device_payload()
    headers = {"Authorization": "Bearer completely-wrong-api-key"}
    response = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert response.status_code == 401
    assert "Invalid or missing API key" in response.json()["detail"]


@pytest.mark.asyncio
async def test_unauthorized_invalid_x_api_key_rejected_401(client: httpx.AsyncClient):
    """Requests with incorrect X-API-Key are rejected with 401 Unauthorized."""
    payload = make_valid_device_payload()
    headers = {"X-API-Key": "wrong-key-value"}
    response = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_unauthorized_empty_bearer_token_rejected_401(client: httpx.AsyncClient):
    """Requests with empty Bearer token are rejected with 401 Unauthorized."""
    payload = make_valid_device_payload()
    headers = {"Authorization": "Bearer "}
    response = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_unauthorized_unsupported_auth_scheme_rejected_401(client: httpx.AsyncClient):
    """Requests with Basic or Token schemes are rejected with 401 Unauthorized."""
    payload = make_valid_device_payload()
    headers = {"Authorization": "Basic dXNlcjpwYXNz"}
    response = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_server_unconfigured_cloud_api_key_returns_401(client: httpx.AsyncClient, monkeypatch):
    """When server has no configured CLOUD_API_KEY, requests are rejected with 401."""
    monkeypatch.delenv("CLOUD_API_KEY", raising=False)
    with patch("cloud.api.dependencies.cloud_settings.CLOUD_API_KEY", None):
        payload = make_valid_device_payload()
        headers = {"Authorization": "Bearer any-token"}
        response = await client.post("/api/v1/devices/register", json=payload, headers=headers)
        assert response.status_code == 401


@pytest.mark.asyncio
async def test_fastapi_dependency_override_for_verify_api_key(client: httpx.AsyncClient):
    """FastAPI app.dependency_overrides[verify_api_key] correctly bypasses auth in tests."""
    app.dependency_overrides[verify_api_key] = lambda: "mocked-auth"
    payload = make_valid_device_payload()

    # Request without headers succeeds due to override
    res = await client.post("/api/v1/devices/register", json=payload)
    assert res.status_code == 200


# =============================================================================
# 4. Input Validation & Edge Cases (422 Unprocessable Entity)
# =============================================================================

@pytest.mark.asyncio
@pytest.mark.parametrize("invalid_token", [
    "",
    "   ",
    "plain_token_string",
    "ExponentPushToken[]",
    "ExponentPushToken[   ]",
    "ExponentPushToken[with spaces in token]",
    "FCMToken-9876543210",
    "APNSToken-123456",
    "ExponentPushToken",
    "ExponentPushToken[abc]extra",
    "prefixExponentPushToken[abc]",
])
async def test_invalid_push_token_formats_rejected_422(client: httpx.AsyncClient, invalid_token: str):
    """Push tokens that do not conform to ExponentPushToken[...] format are rejected with 422."""
    payload = make_valid_device_payload(push_token=invalid_token)
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_missing_push_token_field_rejected_422(client: httpx.AsyncClient):
    """Payloads missing push_token field are rejected with 422."""
    payload = {"device_id": "dev-123", "platform": "ios"}
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 422


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid_device_id", [
    "",
    "   ",
    "a" * 256,  # Exceeds max 255 chars
])
async def test_invalid_device_id_rejected_422(client: httpx.AsyncClient, invalid_device_id: str):
    """Empty, whitespace-only, or overly long device_ids are rejected with 422."""
    payload = make_valid_device_payload(device_id=invalid_device_id)
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_missing_device_id_field_rejected_422(client: httpx.AsyncClient):
    """Payloads missing device_id field are rejected with 422."""
    payload = {"push_token": "ExponentPushToken[valid_token_123]"}
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 422


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid_platform", [
    "windows",
    "macos",
    "linux",
    "playstation",
    12345,
])
async def test_invalid_platform_rejected_422(client: httpx.AsyncClient, invalid_platform: str):
    """Unsupported platforms are rejected with 422."""
    payload = {
        "device_id": "device-valid",
        "push_token": "ExponentPushToken[valid_token_123]",
        "platform": invalid_platform,
    }
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_device_name_length_validation_422(client: httpx.AsyncClient):
    """Device names exceeding 255 characters are rejected with 422."""
    payload = make_valid_device_payload(device_name="x" * 256)
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_public_key_length_validation_422(client: httpx.AsyncClient):
    """Public keys exceeding 512 characters are rejected with 422."""
    payload = make_valid_device_payload(public_key="k" * 513)
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_device_name_and_public_key_whitespace_sanitization(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """Whitespace-only device_name and public_key are sanitized to None."""
    payload = make_valid_device_payload(
        device_id="whitespace-dev",
        device_name="   ",
        public_key="   ",
    )
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 200
    data = res.json()
    assert data["device_name"] is None
    assert data["public_key"] is None

    stored = repo.get_device("whitespace-dev")
    assert stored is not None
    assert stored.get("device_name") is None
    assert stored.get("public_key") is None


@pytest.mark.asyncio
async def test_extra_fields_forbidden_422(client: httpx.AsyncClient):
    """Extra unexpected fields in payload are rejected with 422 (extra='forbid')."""
    payload = make_valid_device_payload()
    payload["unexpected_field"] = "malicious_or_accidental_data"
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_empty_json_body_rejected_422(client: httpx.AsyncClient):
    """Empty JSON body is rejected with 422."""
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}
    res = await client.post("/api/v1/devices/register", json={}, headers=headers)
    assert res.status_code == 422


# =============================================================================
# 5. HTTP Methods & Routing Edge Cases (405 Method Not Allowed)
# =============================================================================

@pytest.mark.asyncio
async def test_unsupported_http_methods_rejected_405(client: httpx.AsyncClient):
    """GET, PUT, PATCH, DELETE methods on /api/v1/devices/register are rejected with 405."""
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}
    for method in ["get", "put", "patch", "delete"]:
        req_fn = getattr(client, method)
        res = await req_fn("/api/v1/devices/register", headers=headers)
        assert res.status_code == 405


# =============================================================================
# 6. Service & Persistence Failure Handling (503 / 500)
# =============================================================================

@pytest.mark.asyncio
async def test_repository_error_returns_503(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """Database/persistence failures return 503 Service Unavailable."""
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}
    payload = make_valid_device_payload()

    with patch.object(repo, "upsert_device", side_effect=RepositoryError("DB connection dropped")):
        res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
        assert res.status_code == 503
        assert "temporarily unavailable" in res.json()["detail"]


@pytest.mark.asyncio
async def test_unexpected_exception_returns_500(client: httpx.AsyncClient, repo: InMemorySessionRepository):
    """Unexpected server exceptions return 500 Internal Server Error without leaking details."""
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}
    payload = make_valid_device_payload()

    with patch.object(repo, "upsert_device", side_effect=RuntimeError("Unexpected memory crash")):
        res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
        assert res.status_code == 500
        assert res.json()["detail"] == "Internal server error."


# =============================================================================
# 7. Privacy Invariant Tests
# =============================================================================

@pytest.mark.asyncio
async def test_no_credential_leakage_in_response(client: httpx.AsyncClient):
    """Responses (success and failure) must never expose the API key or system secrets."""
    headers = {"Authorization": f"Bearer {TEST_CLOUD_API_KEY}"}
    payload = make_valid_device_payload()

    res = await client.post("/api/v1/devices/register", json=payload, headers=headers)
    assert res.status_code == 200
    text_lower = res.text.lower()
    assert TEST_CLOUD_API_KEY.lower() not in text_lower
    assert "secret" not in text_lower


# =============================================================================
# 8. Repository Unit & Concurrency Tests
# =============================================================================

def test_in_memory_session_repo_device_unit():
    """Direct unit tests for InMemorySessionRepository device operations."""
    repo = InMemorySessionRepository()

    # Valid upsert with device_name and public_key
    res = repo.upsert_device(
        "dev-unit-1",
        "ExponentPushToken[tok1]",
        "ios",
        device_name="My iPhone",
        public_key="PubKey123",
    )
    assert res["status"] == "registered"
    assert res["device_id"] == "dev-unit-1"
    assert res["push_token"] == "ExponentPushToken[tok1]"
    assert res["platform"] == "ios"
    assert res["device_name"] == "My iPhone"
    assert res["public_key"] == "PubKey123"

    # Get device
    stored = repo.get_device("dev-unit-1")
    assert stored is not None
    assert stored["push_token"] == "ExponentPushToken[tok1]"
    assert stored["device_name"] == "My iPhone"
    assert stored["public_key"] == "PubKey123"

    # Update device_name and public_key
    res2 = repo.upsert_device(
        "dev-unit-1",
        "ExponentPushToken[tok2]",
        "ios",
        device_name="Renamed iPhone",
        public_key="PubKey456",
    )
    assert res2["push_token"] == "ExponentPushToken[tok2]"
    assert res2["device_name"] == "Renamed iPhone"
    assert res2["public_key"] == "PubKey456"

    stored2 = repo.get_device("dev-unit-1")
    assert stored2["device_name"] == "Renamed iPhone"
    assert stored2["public_key"] == "PubKey456"

    # Non-existent device returns None
    assert repo.get_device("does-not-exist") is None

    # Invalid arguments raise RepositoryError
    with pytest.raises(RepositoryError):
        repo.upsert_device("", "ExponentPushToken[tok]")

    with pytest.raises(RepositoryError):
        repo.upsert_device("dev-id", "")

    with pytest.raises(RepositoryError):
        repo.get_device("")

    # Clear empties devices
    repo.clear()
    assert repo.get_device("dev-unit-1") is None


def test_in_memory_repo_thread_safety_concurrency():
    """Verify thread-safety of concurrent upsert operations on InMemorySessionRepository."""
    repo = InMemorySessionRepository()
    iterations = 50

    def worker(worker_id: int):
        for i in range(iterations):
            dev_id = f"worker-device-{worker_id}"
            token = f"ExponentPushToken[token_{worker_id}_{i}]"
            repo.upsert_device(dev_id, token, "android")

    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
        futures = [executor.submit(worker, w) for w in range(5)]
        for f in concurrent.futures.as_completed(futures):
            f.result()

    for w in range(5):
        dev = repo.get_device(f"worker-device-{w}")
        assert dev is not None
        assert f"ExponentPushToken[token_{w}_" in dev["push_token"]


def test_supabase_session_repo_device_upsert_and_get():
    """Unit tests for SupabaseSessionRepository upsert_device and get_device."""
    mock_client = MagicMock()
    repo = SupabaseSessionRepository(client=mock_client)

    now_iso = datetime.now(timezone.utc).isoformat()
    mock_upsert_response = MagicMock()
    mock_upsert_response.data = [{
        "device_id": "supa-dev-1",
        "push_token": "ExponentPushToken[supa_tok]",
        "platform": "android",
        "device_name": "Pixel 9",
        "public_key": "SupaPubKeyABC",
        "registered_at": now_iso,
        "updated_at": now_iso,
    }]

    mock_table = MagicMock()
    mock_client.table.return_value = mock_table
    mock_table.upsert.return_value.execute.return_value = mock_upsert_response

    # Test upsert_device
    result = repo.upsert_device(
        device_id="supa-dev-1",
        push_token="ExponentPushToken[supa_tok]",
        platform="android",
        device_name="Pixel 9",
        public_key="SupaPubKeyABC",
    )
    assert result["status"] == "registered"
    assert result["device_id"] == "supa-dev-1"
    assert result["device_name"] == "Pixel 9"
    assert result["public_key"] == "SupaPubKeyABC"
    mock_table.upsert.assert_called_once()
    upsert_args = mock_table.upsert.call_args[0][0]
    assert upsert_args["device_id"] == "supa-dev-1"
    assert upsert_args["device_name"] == "Pixel 9"
    assert upsert_args["public_key"] == "SupaPubKeyABC"

    # Test get_device found
    mock_get_response = MagicMock()
    mock_get_response.data = [{
        "device_id": "supa-dev-1",
        "push_token": "ExponentPushToken[supa_tok]",
        "platform": "android",
        "device_name": "Pixel 9",
        "public_key": "SupaPubKeyABC",
        "registered_at": now_iso,
        "updated_at": now_iso,
    }]
    mock_table.select.return_value.eq.return_value.execute.return_value = mock_get_response

    dev = repo.get_device("supa-dev-1")
    assert dev is not None
    assert dev["device_id"] == "supa-dev-1"
    assert dev["device_name"] == "Pixel 9"
    assert dev["public_key"] == "SupaPubKeyABC"

    # Test get_device not found
    mock_empty_response = MagicMock()
    mock_empty_response.data = []
    mock_table.select.return_value.eq.return_value.execute.return_value = mock_empty_response

    assert repo.get_device("supa-nonexistent") is None

    # Test error handling and sanitization
    secret_key = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.superSecretJWTToken"
    mock_table.upsert.return_value.execute.side_effect = RuntimeError(f"DB failed with key {secret_key}")

    with pytest.raises(RepositoryError) as exc_info:
        repo.upsert_device("err-dev", "ExponentPushToken[tok]")

    assert secret_key not in str(exc_info.value)
    assert "[REDACTED_JWT]" in str(exc_info.value)

    # Validation errors
    with pytest.raises(RepositoryError):
        repo.upsert_device("", "ExponentPushToken[tok]")

    with pytest.raises(RepositoryError):
        repo.get_device("")

