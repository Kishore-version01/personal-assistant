"""Unit tests for ExpoPushNotificationProvider (Phase 4.6 Task 1).

Covers:
- 200 OK success (single item list, dict response, payload inspection, auth headers)
- 400 Bad Request (JSON error list, plain text error, no crashes)
- DeviceNotRegistered ticket error (marks permanent failure)
- Timeouts (ConnectTimeout, ReadTimeout, WriteTimeout, PoolTimeout -> retryable failure)
- Additional ticket errors (InvalidCredentials, MessageTooBig, MessageRateExceeded, generic error)
- Additional HTTP status codes (401, 403, 404, 429 rate limit, 500, 502, 503, 504 server errors)
- Network connectivity errors (ConnectError, NetworkError)
- Malformed / missing inputs (None recipient, empty recipient, whitespace, token format validation)
- Token helper verification (is_expo_push_token)
- Privacy law compliance (no secrets or user task text leaked in log messages)
- Integration with NotificationDispatcher and repository retry logic
"""

from datetime import datetime, timedelta, timezone
import json
import logging
from typing import Any
import httpx
import pytest

from cloud.db.in_memory_session_repo import InMemorySessionRepository
from cloud.notifications.dispatcher import NotificationDispatcher, RetryPolicy
from cloud.notifications.expo_provider import (
    EXPO_PUSH_API_URL,
    ExpoPushNotificationProvider,
    is_expo_push_token,
)
from cloud.notifications.provider import (
    DeliveryStatus,
    NotificationDeliveryRequest,
)
from local.agent.reasoning.staging import ActionPlan, StagedAction, StagedActionType


def create_sample_request(
    recipient: str | None = "ExponentPushToken[test_valid_token_123]",
    task_name: str = "Focus Work Session",
    title: str = "Upcoming Scheduled Session",
    body: str | None = None,
    session_id: str = "sess-001",
    approval_id: str = "appr-001",
    idempotency_key: str = "idem-001",
    metadata: dict[str, Any] | None = None,
) -> NotificationDeliveryRequest:
    """Helper to create a valid NotificationDeliveryRequest."""
    now = datetime(2026, 10, 18, 12, 0, 0, tzinfo=timezone.utc)
    return NotificationDeliveryRequest(
        session_id=session_id,
        approval_id=approval_id,
        task_name=task_name,
        start_time=now,
        end_time=now + timedelta(minutes=45),
        duration_mins=45,
        idempotency_key=idempotency_key,
        recipient=recipient,
        title=title,
        body=body,
        metadata=metadata or {},
    )


# ==============================================================================
# 1. Happy Path: 200 OK Success Tests
# ==============================================================================

class TestExpoProviderSuccess:
    """Tests verifying 200 OK responses, ticket parsing, and request payload packaging."""

    @pytest.mark.asyncio
    async def test_200_success_with_list_ticket(self):
        """Verifies parsing of standard Expo response where data is a list of tickets."""
        recorded_requests: list[httpx.Request] = []

        def mock_handler(request: httpx.Request) -> httpx.Response:
            recorded_requests.append(request)
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "status": "ok",
                            "id": "12345678-1234-1234-1234-123456789abc",
                        }
                    ]
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        req = create_sample_request()
        result = await provider.deliver(req)

        assert result.status == DeliveryStatus.SUCCESS
        assert result.provider_message_id == "12345678-1234-1234-1234-123456789abc"
        assert result.error_message is None
        assert result.supports_idempotency is True

        # Verify sent HTTP request details
        assert len(recorded_requests) == 1
        sent_req = recorded_requests[0]
        assert str(sent_req.url) == EXPO_PUSH_API_URL
        assert sent_req.headers["content-type"] == "application/json"
        assert sent_req.headers["accept"] == "application/json"

        body = json.loads(sent_req.content.decode("utf-8"))
        assert body["to"] == "ExponentPushToken[test_valid_token_123]"
        assert body["title"] == "Upcoming Scheduled Session"
        assert body["sound"] == "default"
        assert body["data"]["session_id"] == "sess-001"
        assert body["data"]["duration_mins"] == 45
        assert body["data"]["idempotency_key"] == "idem-001"

    @pytest.mark.asyncio
    async def test_200_success_with_dict_ticket(self):
        """Verifies parsing of response when data is a single dictionary."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={
                    "data": {
                        "status": "ok",
                        "id": "ticket-dict-999",
                    }
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.SUCCESS
        assert result.provider_message_id == "ticket-dict-999"

    @pytest.mark.asyncio
    async def test_authorization_header_when_access_token_provided(self):
        """Verifies Authorization header is included only when access_token is set."""
        recorded_requests: list[httpx.Request] = []

        def mock_handler(request: httpx.Request) -> httpx.Response:
            recorded_requests.append(request)
            return httpx.Response(200, json={"data": [{"status": "ok", "id": "t-1"}]})

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(
            access_token="secret_expo_access_token_abc",
            client=client,
        )

        await provider.deliver(create_sample_request())
        assert len(recorded_requests) == 1
        assert recorded_requests[0].headers["authorization"] == "Bearer secret_expo_access_token_abc"

    @pytest.mark.asyncio
    async def test_no_authorization_header_when_access_token_absent(self):
        """Verifies Authorization header is omitted when access_token is None."""
        recorded_requests: list[httpx.Request] = []

        def mock_handler(request: httpx.Request) -> httpx.Response:
            recorded_requests.append(request)
            return httpx.Response(200, json={"data": [{"status": "ok", "id": "t-1"}]})

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(access_token=None, client=client)

        await provider.deliver(create_sample_request())
        assert "authorization" not in recorded_requests[0].headers

    @pytest.mark.asyncio
    async def test_custom_metadata_merged_into_payload_data(self):
        """Verifies custom metadata fields are properly merged into data payload."""
        recorded_requests: list[httpx.Request] = []

        def mock_handler(request: httpx.Request) -> httpx.Response:
            recorded_requests.append(request)
            return httpx.Response(200, json={"data": [{"status": "ok", "id": "t-meta"}]})

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        req = create_sample_request(metadata={"custom_flag": True, "category": "deep_work"})
        await provider.deliver(req)

        sent_body = json.loads(recorded_requests[0].content.decode("utf-8"))
        assert sent_body["data"]["custom_flag"] is True
        assert sent_body["data"]["category"] == "deep_work"
        assert sent_body["data"]["session_id"] == "sess-001"


# ==============================================================================
# 2. HTTP 400 Bad Request Tests
# ==============================================================================

class TestExpoProviderBadRequest:
    """Tests verifying HTTP 400 error handling without crashing."""

    @pytest.mark.asyncio
    async def test_400_error_with_validation_errors_list(self):
        """Expo returns 400 with a list of validation errors."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                400,
                json={
                    "errors": [
                        {
                            "code": "VALIDATION_ERROR",
                            "message": '"to" must be a valid Expo push token',
                        }
                    ]
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert result.provider_message_id is None
        assert result.error_message is not None
        assert "400" in result.error_message
        assert "valid Expo push token" in result.error_message

    @pytest.mark.asyncio
    async def test_400_error_with_plain_text_response(self):
        """Expo returns 400 with non-JSON plain text body."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(400, text="Bad Request: malformed JSON payload")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert result.error_message is not None
        assert "400" in result.error_message
        assert "malformed JSON" in result.error_message


# ==============================================================================
# 3. DeviceNotRegistered & Ticket Error Tests
# ==============================================================================

class TestExpoProviderTicketErrors:
    """Tests verifying ticket-level errors inside HTTP 200 responses."""

    @pytest.mark.asyncio
    async def test_device_not_registered_marks_permanent_failure(self):
        """DeviceNotRegistered indicates the app was uninstalled or token is invalid."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "status": "error",
                            "message": '"ExponentPushToken[uninstalled]" is not a registered push token.',
                            "details": {
                                "error": "DeviceNotRegistered",
                            },
                        }
                    ]
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert result.provider_message_id is None
        assert result.error_message is not None
        assert "DeviceNotRegistered" in result.error_message
        assert result.supports_idempotency is True

    @pytest.mark.asyncio
    async def test_invalid_credentials_ticket_error(self):
        """InvalidCredentials in ticket details indicates permanent configuration failure."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "status": "error",
                            "message": "Push notification credentials are invalid",
                            "details": {"error": "InvalidCredentials"},
                        }
                    ]
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert "InvalidCredentials" in (result.error_message or "")

    @pytest.mark.asyncio
    async def test_message_too_big_ticket_error(self):
        """MessageTooBig in ticket details indicates permanent failure."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "status": "error",
                            "message": "Message exceeds size limit",
                            "details": {"error": "MessageTooBig"},
                        }
                    ]
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert "MessageTooBig" in (result.error_message or "")

    @pytest.mark.asyncio
    async def test_message_rate_exceeded_ticket_error(self):
        """MessageRateExceeded indicates transient rate limiting and should be retried."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "status": "error",
                            "message": "Too many requests sent to this device",
                            "details": {"error": "MessageRateExceeded"},
                        }
                    ]
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE
        assert "MessageRateExceeded" in (result.error_message or "")

    @pytest.mark.asyncio
    async def test_generic_ticket_error_without_details(self):
        """Ticket error with no details dictionary defaults to permanent failure."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "status": "error",
                            "message": "General push delivery error",
                        }
                    ]
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert "General push delivery error" in (result.error_message or "")


# ==============================================================================
# 4. Network Timeouts & Connection Failures
# ==============================================================================

class TestExpoProviderTimeouts:
    """Tests verifying timeout and network exception handling without crashing."""

    @pytest.mark.asyncio
    async def test_connect_timeout_returns_retryable_failure(self):
        """ConnectTimeout returns RETRYABLE_FAILURE without raising an unhandled exception."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectTimeout("Connection timed out after 10.0s")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE
        assert result.provider_message_id is None
        assert result.error_message is not None
        assert "timeout" in result.error_message.lower()
        assert result.supports_idempotency is True

    @pytest.mark.asyncio
    async def test_read_timeout_returns_retryable_failure(self):
        """ReadTimeout returns RETRYABLE_FAILURE without crashing."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("Server took too long to send response headers")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE
        assert "timeout" in (result.error_message or "").lower()

    @pytest.mark.asyncio
    async def test_write_timeout_returns_retryable_failure(self):
        """WriteTimeout returns RETRYABLE_FAILURE."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            raise httpx.WriteTimeout("Timed out sending request body")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE

    @pytest.mark.asyncio
    async def test_pool_timeout_returns_retryable_failure(self):
        """PoolTimeout returns RETRYABLE_FAILURE."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            raise httpx.PoolTimeout("Connection pool exhausted")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE

    @pytest.mark.asyncio
    async def test_connect_error_returns_retryable_failure(self):
        """ConnectError (e.g. DNS failure, connection refused) returns RETRYABLE_FAILURE."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("Failed to establish a new connection")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE
        assert "network error" in (result.error_message or "").lower()


# ==============================================================================
# 5. Additional HTTP Status Codes (401, 403, 404, 429, 5xx)
# ==============================================================================

class TestExpoProviderStatusCodes:
    """Tests verifying handling of various HTTP status codes."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize("status_code", [401, 403, 404])
    async def test_client_error_status_codes_return_permanent_failure(self, status_code: int):
        """401, 403, 404 should be treated as permanent failures."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(status_code, text="Client error")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert str(status_code) in (result.error_message or "")

    @pytest.mark.asyncio
    async def test_429_rate_limited_returns_retryable_failure(self):
        """HTTP 429 Too Many Requests returns RETRYABLE_FAILURE."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(429, text="Rate limit exceeded")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE
        assert "429" in (result.error_message or "")

    @pytest.mark.asyncio
    @pytest.mark.parametrize("status_code", [500, 502, 503, 504])
    async def test_5xx_server_errors_return_retryable_failure(self, status_code: int):
        """500, 502, 503, 504 server errors are transient and return RETRYABLE_FAILURE."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                status_code,
                text="<html><body>502 Bad Gateway (Cloudflare)</body></html>",
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE
        assert str(status_code) in (result.error_message or "")


# ==============================================================================
# 6. Input Validation & Edge Cases
# ==============================================================================

class TestExpoProviderInputValidation:
    """Tests edge cases for input tokens and malformed responses."""

    @pytest.mark.asyncio
    async def test_none_recipient_returns_permanent_failure(self):
        """Missing recipient token fails immediately without network attempt."""
        network_called = False

        def mock_handler(request: httpx.Request) -> httpx.Response:
            nonlocal network_called
            network_called = True
            return httpx.Response(200, json={"data": [{"status": "ok", "id": "t1"}]})

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        req = create_sample_request(recipient=None)
        result = await provider.deliver(req)

        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert "missing" in (result.error_message or "").lower()
        assert not network_called

    @pytest.mark.asyncio
    @pytest.mark.parametrize("empty_token", ["", "   ", "\t\n"])
    async def test_empty_or_whitespace_recipient_returns_permanent_failure(self, empty_token: str):
        """Empty or whitespace recipient fails without network attempt."""
        network_called = False

        def mock_handler(request: httpx.Request) -> httpx.Response:
            nonlocal network_called
            network_called = True
            return httpx.Response(200, json={"data": [{"status": "ok", "id": "t1"}]})

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        req = create_sample_request(recipient=empty_token)
        result = await provider.deliver(req)

        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert not network_called

    @pytest.mark.asyncio
    async def test_validate_token_format_rejects_malformed_tokens(self):
        """When validate_token_format=True, malformed tokens are rejected early."""
        network_called = False

        def mock_handler(request: httpx.Request) -> httpx.Response:
            nonlocal network_called
            network_called = True
            return httpx.Response(200, json={"data": [{"status": "ok", "id": "t1"}]})

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(
            client=client,
            validate_token_format=True,
        )

        req = create_sample_request(recipient="not-a-valid-expo-token")
        result = await provider.deliver(req)

        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert "invalid" in (result.error_message or "").lower()
        assert not network_called

    @pytest.mark.asyncio
    async def test_validate_token_format_accepts_valid_tokens(self):
        """When validate_token_format=True, valid tokens proceed to delivery."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json={"data": [{"status": "ok", "id": "t-ok"}]})

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(
            client=client,
            validate_token_format=True,
        )

        req = create_sample_request(recipient="ExpoPushToken[custom_valid_token]")
        result = await provider.deliver(req)
        assert result.status == DeliveryStatus.SUCCESS

    @pytest.mark.asyncio
    async def test_200_ok_with_malformed_json_body(self):
        """200 OK with non-JSON body returns RETRYABLE_FAILURE without crashing."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, text="not valid json")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE
        assert "parse" in (result.error_message or "").lower()

    @pytest.mark.asyncio
    async def test_200_ok_with_empty_json_dict(self):
        """200 OK with empty dictionary returns PERMANENT_FAILURE without crashing."""
        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json={})

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)

        result = await provider.deliver(create_sample_request())
        assert result.status == DeliveryStatus.PERMANENT_FAILURE
        assert "malformed" in (result.error_message or "").lower()


# ==============================================================================
# 7. Token Format Helper Unit Tests
# ==============================================================================

class TestIsExpoPushToken:
    """Verifies is_expo_push_token utility."""

    def test_valid_tokens(self):
        assert is_expo_push_token("ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]") is True
        assert is_expo_push_token("ExpoPushToken[1234567890abcdef]") is True
        assert is_expo_push_token("  ExponentPushToken[trimmed]  ") is True

    def test_invalid_tokens(self):
        assert is_expo_push_token(None) is False
        assert is_expo_push_token("") is False
        assert is_expo_push_token("   ") is False
        assert is_expo_push_token("FCM-Token-123") is False
        assert is_expo_push_token("ExponentPushToken[missing_bracket") is False
        assert is_expo_push_token("missing_prefix[abc]") is False
        assert is_expo_push_token(12345) is False  # type: ignore


# ==============================================================================
# 8. Privacy & Operational Logging Invariant
# ==============================================================================

class TestExpoProviderPrivacyCompliance:
    """Verifies that no secrets, sensitive user data, or API keys are logged."""

    @pytest.mark.asyncio
    async def test_no_credentials_or_user_text_logged_on_error(self, caplog):
        """Ensures logs contain only operation, status, and exception type."""
        caplog.set_level(logging.DEBUG)

        def mock_handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("Read timed out")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(
            access_token="SUPER_SECRET_EXPO_KEY_123",
            client=client,
        )

        req = create_sample_request(
            recipient="ExponentPushToken[private_device_token]",
            task_name="Top Secret Medical Appointment",
        )
        await provider.deliver(req)

        for record in caplog.records:
            msg = record.getMessage()
            # Assert secrets and private user text are NEVER logged
            assert "SUPER_SECRET_EXPO_KEY_123" not in msg
            assert "Top Secret Medical Appointment" not in msg
            assert "ExponentPushToken[private_device_token]" not in msg

            # Assert operational metadata is present
            if "Expo push delivery" in msg:
                assert "operation=expo_push_send" in msg


# ==============================================================================
# 9. Dispatcher & Scheduler Integration
# ==============================================================================

class TestExpoProviderDispatcherIntegration:
    """Verifies end-to-end integration between ExpoPushNotificationProvider and NotificationDispatcher."""

    @pytest.mark.asyncio
    async def test_dispatcher_with_expo_provider_200_success(self):
        """Dispatcher marks session delivered when Expo returns 200 ok."""
        repo = InMemorySessionRepository()
        now = datetime(2026, 10, 18, 12, 0, 0, tzinfo=timezone.utc)

        aid = "appr-exp-1"
        action = StagedAction(
            action_id="act-1",
            action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
            approval_id=aid,
            task_name="Study Session",
            start=now,
            end=now + timedelta(hours=1),
            duration_mins=60,
        )
        repo.atomic_commit_plan(ActionPlan(approval_id=aid, actions=[action]))
        claimed = repo.claim_due_sessions(now_utc=now)[0]
        # Attach push token
        claimed = claimed.model_copy(update={"recipient": "ExponentPushToken[device_abc]"})

        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json={"data": [{"status": "ok", "id": "expo-msg-123"}]})

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)
        dispatcher = NotificationDispatcher(repository=repo, provider=provider)

        result = await dispatcher.dispatch_claimed_session(claimed)
        assert result.status == DeliveryStatus.SUCCESS

        # Confirm repository status
        session_rec = next(s for s in repo._sessions if s["id"] == claimed.session_id)
        assert session_rec["notification_status"] == "delivered"
        assert session_rec["delivered_at"] is not None

    @pytest.mark.asyncio
    async def test_dispatcher_with_expo_provider_timeout_triggers_retry(self):
        """Dispatcher schedules a retry when Expo provider encounters a timeout."""
        repo = InMemorySessionRepository()
        now = datetime(2026, 10, 18, 12, 0, 0, tzinfo=timezone.utc)

        aid = "appr-exp-retry"
        action = StagedAction(
            action_id="act-retry",
            action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
            approval_id=aid,
            task_name="Study Session",
            start=now,
            end=now + timedelta(hours=1),
            duration_mins=60,
        )
        repo.atomic_commit_plan(ActionPlan(approval_id=aid, actions=[action]))
        claimed = repo.claim_due_sessions(now_utc=now)[0]
        claimed = claimed.model_copy(update={"recipient": "ExponentPushToken[device_retry]"})

        def mock_handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("Timeout reading from Expo API")

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)
        policy = RetryPolicy(max_attempts=3, initial_backoff_seconds=30.0)
        dispatcher = NotificationDispatcher(
            repository=repo,
            provider=provider,
            retry_policy=policy,
            clock=lambda: now,
        )

        result = await dispatcher.dispatch_claimed_session(claimed)
        assert result.status == DeliveryStatus.RETRYABLE_FAILURE

        # Confirm repository state: pending retry with 30s backoff
        session_rec = next(s for s in repo._sessions if s["id"] == claimed.session_id)
        assert session_rec["notification_status"] == "pending"
        assert session_rec["delivery_attempts"] == 1
        assert session_rec["next_retry_at"] == now + timedelta(seconds=30.0)

    @pytest.mark.asyncio
    async def test_dispatcher_with_expo_provider_device_not_registered_fails_immediately(self):
        """Dispatcher immediately marks terminal failure when token is uninstalled/unregistered."""
        repo = InMemorySessionRepository()
        now = datetime(2026, 10, 18, 12, 0, 0, tzinfo=timezone.utc)

        aid = "appr-exp-uninstalled"
        action = StagedAction(
            action_id="act-uninstalled",
            action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
            approval_id=aid,
            task_name="Study Session",
            start=now,
            end=now + timedelta(hours=1),
            duration_mins=60,
        )
        repo.atomic_commit_plan(ActionPlan(approval_id=aid, actions=[action]))
        claimed = repo.claim_due_sessions(now_utc=now)[0]
        claimed = claimed.model_copy(update={"recipient": "ExponentPushToken[uninstalled_device]"})

        def mock_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "status": "error",
                            "message": "Device is not registered",
                            "details": {"error": "DeviceNotRegistered"},
                        }
                    ]
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(mock_handler))
        provider = ExpoPushNotificationProvider(client=client)
        dispatcher = NotificationDispatcher(repository=repo, provider=provider)

        result = await dispatcher.dispatch_claimed_session(claimed)
        assert result.status == DeliveryStatus.PERMANENT_FAILURE

        # Confirm repository state: failed permanently without scheduling retries
        session_rec = next(s for s in repo._sessions if s["id"] == claimed.session_id)
        assert session_rec["notification_status"] == "failed"
        assert session_rec["delivery_attempts"] == 1
        assert "PERMANENT_FAILURE" in session_rec["last_failure_reason"]
        assert "DeviceNotRegistered" in session_rec["last_failure_reason"]
