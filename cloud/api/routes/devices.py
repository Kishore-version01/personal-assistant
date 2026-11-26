"""Device registration routes (Phase 4.6 Task 2).

Exposes POST /api/v1/devices/register for registering and rotating device push tokens.
"""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
import logging
import re
from typing import Any
from fastapi import APIRouter, Depends, HTTPException, Request, Security, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field, field_validator

from cloud.api.dependencies import API_KEY_HEADER, get_session_repository, verify_api_key
from cloud.db.base import RepositoryError, SessionRepository

logger = logging.getLogger("cloud.api.routes.devices")

router = APIRouter(prefix="/api/v1/devices", tags=["Devices"])

# Standard Expo push token pattern: ExponentPushToken[...] or legacy ExpoPushToken[...]
EXPO_PUSH_TOKEN_PATTERN = re.compile(r"^(ExponentPushToken|ExpoPushToken)\[[^\]\s]+\]$")

bearer_scheme = HTTPBearer(auto_error=False)


def verify_device_api_key(
    request: Request,
    api_key: str | None = Security(API_KEY_HEADER),
    bearer: HTTPAuthorizationCredentials | None = Security(bearer_scheme),
) -> str:
    """Validate request authentication using constant-time comparison.

    Accepts either 'Authorization: Bearer <cloud_api_key>' or 'X-API-Key: <cloud_api_key>'.
    Respects FastAPI dependency overrides for verify_api_key.
    """
    if verify_api_key in request.app.dependency_overrides:
        override = request.app.dependency_overrides[verify_api_key]
        return override() if callable(override) else override

    token = api_key
    if not token and bearer:
        token = bearer.credentials
    if not token and "authorization" in request.headers:
        auth_header = request.headers.get("authorization", "").strip()
        if auth_header.lower().startswith("bearer "):
            token = auth_header[7:].strip()

    return verify_api_key(token)


class DevicePlatform(str, Enum):
    IOS = "ios"
    ANDROID = "android"
    WEB = "web"
    UNKNOWN = "unknown"


class DeviceRegisterRequest(BaseModel):
    """Device registration request payload."""

    model_config = ConfigDict(extra="forbid")

    device_id: str = Field(..., description="Unique client device identifier")
    push_token: str = Field(..., description="Anonymous Expo push token (ExponentPushToken[...])")
    platform: DevicePlatform = Field(
        default=DevicePlatform.UNKNOWN,
        description="Client device platform ('ios' | 'android' | 'web' | 'unknown')",
    )
    device_name: str | None = Field(
        default=None,
        max_length=255,
        description="Human-readable client device name",
    )
    public_key: str | None = Field(
        default=None,
        max_length=512,
        description="Client public key for end-to-end cryptographic identification",
    )

    @field_validator("device_id")
    @classmethod
    def validate_device_id(cls, v: str) -> str:
        if not v or not isinstance(v, str) or not v.strip():
            raise ValueError("device_id must be a non-empty string.")
        stripped = v.strip()
        if len(stripped) > 255:
            raise ValueError("device_id must not exceed 255 characters.")
        return stripped

    @field_validator("push_token")
    @classmethod
    def validate_push_token(cls, v: str) -> str:
        if not v or not isinstance(v, str) or not v.strip():
            raise ValueError("push_token must be a non-empty string.")
        stripped = v.strip()
        if not EXPO_PUSH_TOKEN_PATTERN.match(stripped):
            raise ValueError(
                f"Invalid push token format: '{stripped}'. Must match 'ExponentPushToken[...]'"
            )
        return stripped

    @field_validator("platform", mode="before")
    @classmethod
    def normalize_platform(cls, v: Any) -> Any:
        if isinstance(v, str):
            v_lower = v.strip().lower()
            if v_lower in ("ios", "android", "web", "unknown"):
                return v_lower
        return v

    @field_validator("device_name", "public_key")
    @classmethod
    def sanitize_optional_fields(cls, v: str | None) -> str | None:
        if v is None:
            return None
        stripped = v.strip()
        return stripped if stripped else None


class DeviceRegisterResponse(BaseModel):
    """Device registration response payload."""

    model_config = ConfigDict(extra="forbid")

    status: str = Field(default="registered", description="Registration status")
    device_id: str = Field(..., description="Registered device identifier")
    device_name: str | None = Field(default=None, description="Registered device name")
    public_key: str | None = Field(default=None, description="Registered client public key")
    registered_at: datetime = Field(..., description="Timestamp of registration in UTC")


@router.post(
    "/register",
    response_model=DeviceRegisterResponse,
    status_code=status.HTTP_200_OK,
    summary="Register or update device push token",
    description="Registers a new device or updates an existing device's push token for notifications.",
)
async def register_device(
    payload: DeviceRegisterRequest,
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_device_api_key),
) -> DeviceRegisterResponse:
    """Register or update a client device push token."""
    try:
        platform_str = payload.platform.value if hasattr(payload.platform, "value") else str(payload.platform)
        result = repo.upsert_device(
            device_id=payload.device_id,
            push_token=payload.push_token,
            platform=platform_str,
            device_name=payload.device_name,
            public_key=payload.public_key,
        )
    except RepositoryError as e:
        logger.error("Repository error registering device: %s", e)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Persistence service is temporarily unavailable.",
        ) from e
    except Exception as e:
        logger.error("Unexpected error during device registration: %s", e, exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error.",
        ) from e

    reg_at = result.get("registered_at")
    if not isinstance(reg_at, datetime):
        reg_at = datetime.now(timezone.utc)
    elif reg_at.tzinfo is None:
        reg_at = reg_at.replace(tzinfo=timezone.utc)

    return DeviceRegisterResponse(
        status=result.get("status", "registered"),
        device_id=result.get("device_id", payload.device_id),
        device_name=result.get("device_name", payload.device_name),
        public_key=result.get("public_key", payload.public_key),
        registered_at=reg_at,
    )
