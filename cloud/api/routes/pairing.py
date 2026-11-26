"""Device pairing routes for Signal-style QR and code-based login.

Enables accountless, cryptographic linking of companion devices (e.g. Web Desktop)
to an authoritative Primary Controller (e.g. Mobile Phone).
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import logging
import secrets
import string
from typing import Any
from fastapi import APIRouter, Depends, HTTPException, Query, Security, status
from pydantic import BaseModel, ConfigDict, Field, field_validator

from cloud.api.dependencies import get_session_repository
from cloud.api.routes.devices import verify_device_api_key
from cloud.db.base import RepositoryError, SessionRepository

logger = logging.getLogger("cloud.api.routes.pairing")

router = APIRouter(prefix="/api/v1/pairing", tags=["Pairing"])


def generate_pairing_code() -> str:
    """Generates a human-friendly pairing code like 'PA-8492'."""
    digits = "".join(secrets.choice(string.digits) for _ in range(4))
    return f"PA-{digits}"


# --- Request & Response Schemas ---

class CreatePairingSessionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    secondary_device_id: str = Field(..., description="UUID or identifier of the device requesting pairing")
    secondary_device_name: str | None = Field(default=None, max_length=255, description="Client device label (e.g. 'Chrome on Windows')")
    platform: str = Field(default="web", description="Client platform ('web' | 'desktop' | 'tablet')")
    public_key: str | None = Field(default=None, description="Client device public identity key")

    @field_validator("secondary_device_id")
    @classmethod
    def validate_id(cls, v: str) -> str:
        if not v or not v.strip():
            raise ValueError("secondary_device_id must be non-empty.")
        return v.strip()


class PairingSessionResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pairing_token: str
    pairing_code: str
    secondary_device_id: str
    secondary_device_name: str | None
    platform: str
    status: str
    expires_at: datetime
    created_at: datetime


class PairingStatusResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: str
    primary_device_id: str | None = None
    signature: str | None = None
    sync_payload: str | None = None
    expires_at: datetime | None = None


class ClaimPairingCodeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pairing_code: str = Field(..., description="Pairing code entered or scanned by user (e.g. 'PA-8492')")


class ApprovePairingRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pairing_token: str = Field(..., description="Secret pairing token for the session")
    primary_device_id: str = Field(..., description="Approving primary device identifier")
    signature: str = Field(..., description="Cryptographic signature from primary device")
    sync_payload: str = Field(..., description="Encrypted synchronization bundle for the companion device")


class LinkedDeviceItem(BaseModel):
    model_config = ConfigDict(extra="ignore")

    secondary_device_id: str
    secondary_device_name: str | None = None
    platform: str = "web"
    public_key: str | None = None
    linked_at: Any = None
    last_active_at: Any = None


# --- Endpoints ---

@router.post(
    "/session",
    response_model=PairingSessionResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create ephemeral pairing session",
    description="Initiated by a secondary/web device to display a QR code and pairing code for linking.",
)
async def create_pairing_session(
    payload: CreatePairingSessionRequest,
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_device_api_key),
) -> PairingSessionResponse:
    pairing_token = secrets.token_urlsafe(32)
    pairing_code = generate_pairing_code()
    expires_at = datetime.now(timezone.utc) + timedelta(minutes=5)

    try:
        session = repo.create_pairing_session(
            pairing_token=pairing_token,
            pairing_code=pairing_code,
            secondary_device_id=payload.secondary_device_id,
            secondary_device_name=payload.secondary_device_name,
            platform=payload.platform,
            public_key=payload.public_key,
            expires_at=expires_at,
        )
    except Exception as e:
        logger.error("Error creating pairing session: %s", e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to create pairing session.",
        ) from e

    exp = session.get("expires_at")
    if isinstance(exp, str):
        exp = datetime.fromisoformat(exp.replace("Z", "+00:00"))
    created = session.get("created_at")
    if isinstance(created, str):
        created = datetime.fromisoformat(created.replace("Z", "+00:00"))

    return PairingSessionResponse(
        pairing_token=session["pairing_token"],
        pairing_code=session["pairing_code"],
        secondary_device_id=session["secondary_device_id"],
        secondary_device_name=session.get("secondary_device_name"),
        platform=session.get("platform", "web"),
        status=session.get("status", "pending"),
        expires_at=exp or expires_at,
        created_at=created or datetime.now(timezone.utc),
    )


@router.get(
    "/session/{pairing_token}/status",
    response_model=PairingStatusResponse,
    summary="Poll pairing session status",
    description="Polled by the web browser while waiting for the mobile phone to scan and approve.",
)
async def get_pairing_session_status(
    pairing_token: str,
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_device_api_key),
) -> PairingStatusResponse:
    session = repo.get_pairing_session(pairing_token)
    if not session:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pairing session not found or expired.",
        )

    exp = session.get("expires_at")
    if isinstance(exp, str):
        try:
            exp = datetime.fromisoformat(exp.replace("Z", "+00:00"))
        except Exception:
            exp = None

    return PairingStatusResponse(
        status=session.get("status", "pending"),
        primary_device_id=session.get("primary_device_id"),
        signature=session.get("signature"),
        sync_payload=session.get("sync_payload"),
        expires_at=exp,
    )


@router.post(
    "/claim",
    response_model=PairingSessionResponse,
    summary="Look up pairing session by code",
    description="Used by the mobile phone when the user types or scans a pairing code.",
)
async def claim_pairing_code(
    payload: ClaimPairingCodeRequest,
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_device_api_key),
) -> PairingSessionResponse:
    session = repo.get_pairing_session_by_code(payload.pairing_code)
    if not session:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Invalid or expired pairing code. Please refresh the web login screen.",
        )

    if session.get("status") == "expired":
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail="This pairing code has expired. Please refresh the web login screen.",
        )

    exp = session.get("expires_at")
    if isinstance(exp, str):
        exp = datetime.fromisoformat(exp.replace("Z", "+00:00"))
    created = session.get("created_at")
    if isinstance(created, str):
        created = datetime.fromisoformat(created.replace("Z", "+00:00"))

    return PairingSessionResponse(
        pairing_token=session["pairing_token"],
        pairing_code=session["pairing_code"],
        secondary_device_id=session["secondary_device_id"],
        secondary_device_name=session.get("secondary_device_name"),
        platform=session.get("platform", "web"),
        status=session.get("status", "pending"),
        expires_at=exp or datetime.now(timezone.utc),
        created_at=created or datetime.now(timezone.utc),
    )


@router.post(
    "/approve",
    status_code=status.HTTP_200_OK,
    summary="Approve pairing session from primary mobile device",
    description="Submits primary device authorization, signature, and sync payload to complete login.",
)
async def approve_pairing_session(
    payload: ApprovePairingRequest,
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_device_api_key),
) -> dict[str, Any]:
    approved = repo.approve_pairing_session(
        pairing_token=payload.pairing_token,
        primary_device_id=payload.primary_device_id,
        signature=payload.signature,
        sync_payload=payload.sync_payload,
    )
    if not approved:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Pairing session not found or already expired.",
        )

    if approved.get("status") == "expired":
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail="Cannot approve: pairing session has expired.",
        )

    return {
        "status": "approved",
        "secondary_device_id": approved.get("secondary_device_id"),
        "secondary_device_name": approved.get("secondary_device_name"),
    }


@router.get(
    "/devices",
    response_model=list[LinkedDeviceItem],
    summary="List linked companion devices",
    description="Returns all active secondary companion devices linked to this primary controller.",
)
async def list_linked_devices(
    primary_device_id: str = Query(..., description="Primary controller device ID"),
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_device_api_key),
) -> list[LinkedDeviceItem]:
    devices = repo.list_linked_devices(primary_device_id)
    return [LinkedDeviceItem(**d) for d in devices]


@router.post(
    "/devices/{secondary_device_id}/revoke",
    status_code=status.HTTP_200_OK,
    summary="Revoke linked companion device",
    description="Revokes access for a secondary companion device.",
)
async def revoke_linked_device(
    secondary_device_id: str,
    primary_device_id: str = Query(..., description="Primary controller device ID"),
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_device_api_key),
) -> dict[str, Any]:
    success = repo.revoke_linked_device(
        primary_device_id=primary_device_id,
        secondary_device_id=secondary_device_id,
    )
    return {"success": success, "revoked_device_id": secondary_device_id}
