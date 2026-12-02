"""Ephemeral blind relay routes for E2EE cross-device sync (Phase 5.2).

The cloud relay stores and forwards opaque, client-encrypted & signed sync
envelopes without ever seeing plaintext, encryption keys, or user accounts.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import logging
from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field

from cloud.api.dependencies import get_session_repository
from cloud.api.routes.devices import verify_device_api_key
from cloud.db.base import RepositoryError, SessionRepository

logger = logging.getLogger("cloud.api.routes.sync")

router = APIRouter(prefix="/api/v1/sync", tags=["Sync"])

MAX_ENVELOPE_CIPHERTEXT_BYTES = 262_144  # 256 KB
MAX_PUSH_BATCH_SIZE = 100
MAX_PULL_LIMIT = 50
ENVELOPE_TTL_DAYS = 7

REVOKED_DETAIL = "Device link has been revoked or does not exist."


class SyncEnvelopeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    envelope_id: str = Field(..., min_length=1)
    recipient_device_id: str = Field(..., min_length=1)
    nonce: str = Field(..., min_length=1)
    ciphertext: str = Field(..., min_length=1)
    signature: str = Field(..., min_length=1)
    sender_created_at: datetime


class SyncPushRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    primary_device_id: str = Field(..., min_length=1)
    sender_device_id: str = Field(..., min_length=1)
    envelopes: list[SyncEnvelopeIn]


class SyncPushResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    accepted: int
    server_seqs: dict[str, int]


class SyncEnvelopeOut(BaseModel):
    model_config = ConfigDict(extra="forbid")

    server_seq: int
    envelope_id: str
    primary_device_id: str
    sender_device_id: str
    recipient_device_id: str
    nonce: str
    ciphertext: str
    signature: str
    sender_created_at: datetime
    expires_at: datetime


class SyncPullResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    envelopes: list[SyncEnvelopeOut]
    has_more: bool


class SyncAckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    primary_device_id: str = Field(..., min_length=1)
    device_id: str = Field(..., min_length=1)
    envelope_ids: list[str]


def _assert_device_linked(
    repo: SessionRepository,
    primary_device_id: str,
    secondary_device_id: str,
) -> None:
    if not repo.is_device_pair_linked(primary_device_id, secondary_device_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=REVOKED_DETAIL,
        )


@router.post("/push", response_model=SyncPushResponse, status_code=status.HTTP_200_OK)
async def push_sync_envelopes(
    req: SyncPushRequest,
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_device_api_key),
):
    """Push a batch of opaque E2EE sync envelopes to the blind relay."""
    if len(req.envelopes) > MAX_PUSH_BATCH_SIZE:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Batch size exceeds maximum of {MAX_PUSH_BATCH_SIZE} envelopes.",
        )

    for env in req.envelopes:
        if len(env.ciphertext.encode("utf-8")) > MAX_ENVELOPE_CIPHERTEXT_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"Envelope ciphertext exceeds {MAX_ENVELOPE_CIPHERTEXT_BYTES} bytes.",
            )

    if req.sender_device_id != req.primary_device_id:
        _assert_device_linked(repo, req.primary_device_id, req.sender_device_id)
    else:
        checked_recipients: set[str] = set()
        for env in req.envelopes:
            if env.recipient_device_id not in checked_recipients:
                _assert_device_linked(repo, req.primary_device_id, env.recipient_device_id)
                checked_recipients.add(env.recipient_device_id)

    now_utc = datetime.now(timezone.utc)
    expires_at = now_utc + timedelta(days=ENVELOPE_TTL_DAYS)
    records = [
        {
            "envelope_id": env.envelope_id,
            "primary_device_id": req.primary_device_id,
            "sender_device_id": req.sender_device_id,
            "recipient_device_id": env.recipient_device_id,
            "nonce": env.nonce,
            "ciphertext": env.ciphertext,
            "signature": env.signature,
            "sender_created_at": env.sender_created_at,
            "expires_at": expires_at,
        }
        for env in req.envelopes
    ]

    try:
        stored = repo.enqueue_sync_envelopes(records)
    except RepositoryError as e:
        logger.error("Failed to enqueue sync envelopes: %s", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to store sync envelopes.",
        ) from e

    server_seqs = {row["envelope_id"]: int(row["server_seq"]) for row in stored}
    logger.info(
        "Sync push accepted: primary=%s sender=%s count=%d",
        req.primary_device_id,
        req.sender_device_id,
        len(server_seqs),
    )
    return SyncPushResponse(accepted=len(server_seqs), server_seqs=server_seqs)


@router.get("/pull", response_model=SyncPullResponse, status_code=status.HTTP_200_OK)
async def pull_sync_envelopes(
    primary_device_id: str = Query(..., min_length=1),
    device_id: str = Query(..., min_length=1),
    after_seq: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=MAX_PULL_LIMIT),
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_device_api_key),
):
    """Pull pending opaque E2EE sync envelopes for a device."""
    if device_id != primary_device_id:
        _assert_device_linked(repo, primary_device_id, device_id)

    try:
        rows = repo.pull_sync_envelopes(
            recipient_device_id=device_id,
            after_seq=after_seq,
            limit=limit + 1,
        )
    except RepositoryError as e:
        logger.error("Failed to pull sync envelopes: %s", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to pull sync envelopes.",
        ) from e

    has_more = len(rows) > limit
    page = rows[:limit]
    return SyncPullResponse(
        envelopes=[
            SyncEnvelopeOut(
                server_seq=row["server_seq"],
                envelope_id=row["envelope_id"],
                primary_device_id=row["primary_device_id"],
                sender_device_id=row["sender_device_id"],
                recipient_device_id=row["recipient_device_id"],
                nonce=row["nonce"],
                ciphertext=row["ciphertext"],
                signature=row["signature"],
                sender_created_at=row["sender_created_at"],
                expires_at=row["expires_at"],
            )
            for row in page
        ],
        has_more=has_more,
    )


@router.post("/ack", status_code=status.HTTP_200_OK)
async def ack_sync_envelopes(
    req: SyncAckRequest,
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_device_api_key),
):
    """Acknowledge and immediately delete delivered sync envelopes."""
    if req.device_id != req.primary_device_id:
        _assert_device_linked(repo, req.primary_device_id, req.device_id)

    try:
        acked = repo.ack_sync_envelopes(req.device_id, req.envelope_ids)
    except RepositoryError as e:
        logger.error("Failed to ack sync envelopes: %s", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to acknowledge sync envelopes.",
        ) from e

    return {"acked": acked}
