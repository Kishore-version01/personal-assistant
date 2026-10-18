"""Expo Push Notification Provider (Phase 4.6).

HTTP client that sends notifications to Expo's Push API (https://exp.host/--/api/v2/push/send).
Handles tickets, network timeouts, invalid tokens, and device unregistration gracefully.
"""

from __future__ import annotations

import logging
from typing import Any
import httpx

from cloud.notifications.provider import (
    DeliveryStatus,
    NotificationDeliveryRequest,
    NotificationDeliveryResult,
    NotificationProvider,
)

logger = logging.getLogger("cloud.notifications.expo_provider")

EXPO_PUSH_API_URL = "https://exp.host/--/api/v2/push/send"


def is_expo_push_token(token: str | None) -> bool:
    """Validate whether token matches ExponentPushToken[...] or ExpoPushToken[...]."""
    if not token or not isinstance(token, str):
        return False
    t = token.strip()
    return (t.startswith("ExponentPushToken[") or t.startswith("ExpoPushToken[")) and t.endswith("]")


class ExpoPushNotificationProvider(NotificationProvider):
    """Notification provider that delivers push notifications via Expo Push API."""

    def __init__(
        self,
        api_url: str = EXPO_PUSH_API_URL,
        access_token: str | None = None,
        client: httpx.AsyncClient | None = None,
        timeout_seconds: float = 10.0,
        validate_token_format: bool = False,
    ) -> None:
        self.api_url = api_url
        self.access_token = access_token
        self._client = client
        self.timeout_seconds = timeout_seconds
        self.validate_token_format = validate_token_format

    def build_payload(self, request: NotificationDeliveryRequest) -> dict[str, Any]:
        """Build the Expo push notification payload dictionary."""
        recipient = (request.recipient or "").strip()
        body = request.body or f"Session '{request.task_name}' is scheduled."

        data_payload: dict[str, Any] = {
            "session_id": request.session_id,
            "approval_id": request.approval_id,
            "task_name": request.task_name,
            "start_time": request.start_time.isoformat(),
            "end_time": request.end_time.isoformat(),
            "duration_mins": request.duration_mins,
            "idempotency_key": request.idempotency_key,
        }
        if request.metadata:
            data_payload.update(request.metadata)

        return {
            "to": recipient,
            "title": request.title,
            "body": body,
            "sound": "default",
            "data": data_payload,
        }

    def build_headers(self) -> dict[str, str]:
        """Build headers for Expo push API request."""
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Accept-Encoding": "gzip, deflate",
        }
        if self.access_token:
            headers["Authorization"] = f"Bearer {self.access_token}"
        return headers

    async def deliver(self, request: NotificationDeliveryRequest) -> NotificationDeliveryResult:
        """Deliver a push notification request via Expo's HTTP API."""
        # 1. Validate recipient token presence
        if not request.recipient or not str(request.recipient).strip():
            logger.warning(
                "Expo push delivery rejected: operation=expo_push_send, reason=missing_recipient"
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.PERMANENT_FAILURE,
                error_message="Missing recipient push token",
                supports_idempotency=True,
            )

        # 2. Optional client-side format validation
        if self.validate_token_format and not is_expo_push_token(request.recipient):
            logger.warning(
                "Expo push delivery rejected: operation=expo_push_send, reason=invalid_token_format"
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.PERMANENT_FAILURE,
                error_message="Invalid Expo push token format",
                supports_idempotency=True,
            )

        payload = self.build_payload(request)
        headers = self.build_headers()

        # 3. Execute HTTP POST to Expo
        try:
            if self._client is not None:
                response = await self._client.post(
                    self.api_url,
                    json=payload,
                    headers=headers,
                    timeout=self.timeout_seconds,
                )
            else:
                async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
                    response = await client.post(
                        self.api_url,
                        json=payload,
                        headers=headers,
                    )
        except httpx.TimeoutException as exc:
            logger.warning(
                "Expo push delivery failed: operation=expo_push_send, exception_type=%s",
                type(exc).__name__,
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.RETRYABLE_FAILURE,
                error_message=f"Request timeout: {type(exc).__name__}",
                supports_idempotency=True,
            )
        except httpx.NetworkError as exc:
            logger.warning(
                "Expo push delivery failed: operation=expo_push_send, exception_type=%s",
                type(exc).__name__,
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.RETRYABLE_FAILURE,
                error_message=f"Network error: {type(exc).__name__}",
                supports_idempotency=True,
            )
        except httpx.HTTPError as exc:
            logger.warning(
                "Expo push delivery failed: operation=expo_push_send, exception_type=%s",
                type(exc).__name__,
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.RETRYABLE_FAILURE,
                error_message=f"HTTP client error: {type(exc).__name__}",
                supports_idempotency=True,
            )
        except Exception as exc:
            logger.error(
                "Expo push delivery unexpected exception: operation=expo_push_send, exception_type=%s",
                type(exc).__name__,
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.AMBIGUOUS,
                error_message=f"Unexpected error: {type(exc).__name__}",
                supports_idempotency=True,
            )

        # 4. Process HTTP status code and response payload
        return self._handle_response(response)

    def _handle_response(self, response: httpx.Response) -> NotificationDeliveryResult:
        """Parse Expo push API response into structured NotificationDeliveryResult."""
        status_code = response.status_code

        # --- 200 OK: Inspect tickets inside payload ---
        if status_code == 200:
            try:
                body = response.json()
            except Exception:
                logger.warning(
                    "Expo push delivery error: operation=expo_push_send, exception_type=JSONDecodeError"
                )
                return NotificationDeliveryResult(
                    status=DeliveryStatus.RETRYABLE_FAILURE,
                    error_message="Failed to parse JSON response from Expo push API",
                    supports_idempotency=True,
                )

            data = body.get("data")
            if isinstance(data, list):
                ticket = data[0] if data else {}
            elif isinstance(data, dict):
                ticket = data
            else:
                ticket = {}

            ticket_status = ticket.get("status")
            if ticket_status == "ok":
                ticket_id = ticket.get("id")
                logger.info("Expo push delivery succeeded: operation=expo_push_send")
                return NotificationDeliveryResult(
                    status=DeliveryStatus.SUCCESS,
                    provider_message_id=ticket_id,
                    supports_idempotency=True,
                )

            elif ticket_status == "error":
                details = ticket.get("details") if isinstance(ticket.get("details"), dict) else {}
                error_code = details.get("error") if details else None
                ticket_msg = ticket.get("message") or f"Expo ticket error: {error_code or 'unknown'}"
                logger.warning(
                    "Expo push delivery ticket error: operation=expo_push_send, error_code=%s",
                    error_code or "unknown",
                )

                if error_code == "DeviceNotRegistered":
                    return NotificationDeliveryResult(
                        status=DeliveryStatus.PERMANENT_FAILURE,
                        error_message=f"DeviceNotRegistered: {ticket_msg}",
                        supports_idempotency=True,
                    )
                elif error_code in ("InvalidCredentials", "MessageTooBig"):
                    return NotificationDeliveryResult(
                        status=DeliveryStatus.PERMANENT_FAILURE,
                        error_message=f"{error_code}: {ticket_msg}",
                        supports_idempotency=True,
                    )
                elif error_code == "MessageRateExceeded":
                    return NotificationDeliveryResult(
                        status=DeliveryStatus.RETRYABLE_FAILURE,
                        error_message=f"MessageRateExceeded: {ticket_msg}",
                        supports_idempotency=True,
                    )
                else:
                    return NotificationDeliveryResult(
                        status=DeliveryStatus.PERMANENT_FAILURE,
                        error_message=f"Expo ticket error: {ticket_msg}",
                        supports_idempotency=True,
                    )

            else:
                # Top-level errors block in 200 OK
                errors = body.get("errors")
                if isinstance(errors, list) and errors:
                    err_msg = "; ".join(
                        e.get("message", str(e)) for e in errors if isinstance(e, dict)
                    )
                    return NotificationDeliveryResult(
                        status=DeliveryStatus.PERMANENT_FAILURE,
                        error_message=f"Expo API error: {err_msg}",
                        supports_idempotency=True,
                    )
                return NotificationDeliveryResult(
                    status=DeliveryStatus.PERMANENT_FAILURE,
                    error_message="Malformed ticket received from Expo push API",
                    supports_idempotency=True,
                )

        # --- 400 Bad Request: Validation errors ---
        elif status_code == 400:
            logger.warning(
                "Expo push delivery HTTP error: operation=expo_push_send, status_code=400"
            )
            try:
                err_json = response.json()
                errors = err_json.get("errors", [])
                if isinstance(errors, list) and errors:
                    err_msg = "; ".join(
                        e.get("message", e.get("code", str(e)))
                        for e in errors
                        if isinstance(e, dict)
                    )
                else:
                    err_msg = err_json.get("message", response.text[:200])
            except Exception:
                err_msg = response.text[:200]

            return NotificationDeliveryResult(
                status=DeliveryStatus.PERMANENT_FAILURE,
                error_message=f"HTTP 400 Bad Request: {err_msg}",
                supports_idempotency=True,
            )

        # --- 401 / 403: Authentication / Authorization failure ---
        elif status_code in (401, 403):
            logger.warning(
                "Expo push delivery HTTP error: operation=expo_push_send, status_code=%d",
                status_code,
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.PERMANENT_FAILURE,
                error_message=f"HTTP {status_code} Unauthorized",
                supports_idempotency=True,
            )

        # --- 429: Rate limited ---
        elif status_code == 429:
            logger.warning(
                "Expo push delivery HTTP error: operation=expo_push_send, status_code=429"
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.RETRYABLE_FAILURE,
                error_message="HTTP 429 Rate Limited",
                supports_idempotency=True,
            )

        # --- 5xx: Server errors (transient) ---
        elif status_code >= 500:
            logger.warning(
                "Expo push delivery HTTP error: operation=expo_push_send, status_code=%d",
                status_code,
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.RETRYABLE_FAILURE,
                error_message=f"HTTP {status_code} Server Error",
                supports_idempotency=True,
            )

        # --- Other unexpected HTTP status codes ---
        else:
            logger.warning(
                "Expo push delivery HTTP error: operation=expo_push_send, status_code=%d",
                status_code,
            )
            return NotificationDeliveryResult(
                status=DeliveryStatus.PERMANENT_FAILURE,
                error_message=f"HTTP {status_code} Unexpected Status",
                supports_idempotency=True,
            )

    async def aclose(self) -> None:
        """Close injected client if present."""
        if self._client is not None:
            await self._client.aclose()

    async def __aenter__(self) -> "ExpoPushNotificationProvider":
        return self

    async def __aexit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        await self.aclose()
