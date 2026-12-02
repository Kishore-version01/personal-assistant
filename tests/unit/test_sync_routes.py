"""Unit tests for E2EE sync relay repository methods and API routes (Phase 5.2)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
import pytest

from cloud.api.app import app
from cloud.api.dependencies import verify_api_key
from cloud.api.routes.sync import (
    SyncAckRequest,
    SyncEnvelopeIn,
    SyncPushRequest,
    ack_sync_envelopes,
    pull_sync_envelopes,
    push_sync_envelopes,
)
from cloud.db.in_memory_session_repo import InMemorySessionRepository


def unwrap_coro(coro):
    """Execute a pure async route function that contains no I/O yield points."""
    try:
        coro.send(None)
    except StopIteration as exc:
        return exc.value
    raise RuntimeError("Coro did not complete synchronously")


def _make_envelope(
    envelope_id: str,
    primary_device_id: str = "primary-1",
    sender_device_id: str = "primary-1",
    recipient_device_id: str = "secondary-1",
    ciphertext: str = "Y2lwaGVydGV4dA==",
    expires_at: datetime | None = None,
) -> dict:
    now = datetime.now(timezone.utc)
    return {
        "envelope_id": envelope_id,
        "primary_device_id": primary_device_id,
        "sender_device_id": sender_device_id,
        "recipient_device_id": recipient_device_id,
        "nonce": "bm9uY2UxMjM0NTY3ODkwMTIzNA==",
        "ciphertext": ciphertext,
        "signature": "c2lnbmF0dXJl",
        "sender_created_at": now,
        "expires_at": expires_at or (now + timedelta(days=7)),
    }


def _link_devices(repo: InMemorySessionRepository, primary_id: str, secondary_id: str) -> None:
    expires = datetime.now(timezone.utc) + timedelta(minutes=5)
    tok = f"tok-{primary_id}-{secondary_id}"
    repo.create_pairing_session(
        pairing_token=tok,
        pairing_code="PA-1234",
        secondary_device_id=secondary_id,
        secondary_device_name="Desktop",
        platform="web",
        public_key="pub-sec-1",
        expires_at=expires,
    )
    repo.approve_pairing_session(
        pairing_token=tok,
        primary_device_id=primary_id,
        signature="sig-1",
        sync_payload="{}",
    )


def test_sync_repository_link_and_idempotent_enqueue_pull_ack_purge():
    """Verify repository contract for linked pairs, idempotent enqueue, TTL pull, ack, and purge."""
    repo = InMemorySessionRepository()

    # Initially not linked
    assert repo.is_device_pair_linked("primary-1", "secondary-1") is False

    # Create and approve pairing
    _link_devices(repo, "primary-1", "secondary-1")
    assert repo.is_device_pair_linked("primary-1", "secondary-1") is True
    assert repo.is_device_pair_linked("primary-1", "other-sec") is False

    # Enqueue envelopes + idempotent replay on envelope_id
    now = datetime.now(timezone.utc)
    env1 = _make_envelope("env-1", expires_at=now + timedelta(days=7))
    env2 = _make_envelope("env-2", expires_at=now + timedelta(days=7))
    env_expired = _make_envelope("env-expired", expires_at=now - timedelta(seconds=10))

    stored = repo.enqueue_sync_envelopes([env1, env2, env_expired])
    assert len(stored) == 3
    assert stored[0]["server_seq"] < stored[1]["server_seq"] < stored[2]["server_seq"]

    # Replay env-1 must not create duplicate or change server_seq
    replayed = repo.enqueue_sync_envelopes([env1])
    assert len(replayed) == 1
    assert replayed[0]["envelope_id"] == "env-1"
    assert replayed[0]["server_seq"] == stored[0]["server_seq"]

    # Pull filters out expired envelopes and respects after_seq + limit
    pulled = repo.pull_sync_envelopes("secondary-1", after_seq=0, limit=1, now_utc=now)
    assert len(pulled) == 1
    assert pulled[0]["envelope_id"] == "env-1"

    pulled_next = repo.pull_sync_envelopes(
        "secondary-1", after_seq=pulled[0]["server_seq"], limit=50, now_utc=now
    )
    assert [e["envelope_id"] for e in pulled_next] == ["env-2"]

    # Ack deletes matching envelopes scoped to recipient
    acked = repo.ack_sync_envelopes("other-device", ["env-1"])
    assert acked == 0
    acked = repo.ack_sync_envelopes("secondary-1", ["env-1"])
    assert acked == 1

    remaining = repo.pull_sync_envelopes("secondary-1", after_seq=0, limit=50, now_utc=now)
    assert [e["envelope_id"] for e in remaining] == ["env-2"]

    # Revoke linked device purges pending sync envelopes for that device
    revoked = repo.revoke_linked_device("primary-1", "secondary-1")
    assert revoked is True
    assert repo.is_device_pair_linked("primary-1", "secondary-1") is False
    assert repo.pull_sync_envelopes("secondary-1", after_seq=0, limit=50, now_utc=now) == []

    # Direct purge_sync_envelopes_for_device test
    env3 = _make_envelope("env-3", sender_device_id="secondary-2", recipient_device_id="primary-1")
    repo.enqueue_sync_envelopes([env3])
    purged_count = repo.purge_sync_envelopes_for_device("secondary-2")
    assert purged_count == 1


def test_sync_routes_registered_on_app():
    """Verify sync endpoints are registered on the FastAPI app."""
    paths = set(app.openapi()["paths"].keys())
    assert "/api/v1/sync/push" in paths
    assert "/api/v1/sync/pull" in paths
    assert "/api/v1/sync/ack" in paths


def test_sync_routes_bidirectional_push_pull_ack_and_idempotency():
    """Happy-path bidirectional sync (primary <-> secondary) and idempotent push replay."""
    repo = InMemorySessionRepository()
    _link_devices(repo, "primary-1", "secondary-1")
    now = datetime.now(timezone.utc)

    # 1. Primary pushes envelope to Secondary
    push_req = SyncPushRequest(
        primary_device_id="primary-1",
        sender_device_id="primary-1",
        envelopes=[
            SyncEnvelopeIn(
                envelope_id="env-p2s-1",
                recipient_device_id="secondary-1",
                nonce="bm9uY2Ux",
                ciphertext="Y2lwaGVyMQ==",
                signature="c2lnMQ==",
                sender_created_at=now,
            )
        ],
    )
    push_res = unwrap_coro(push_sync_envelopes(push_req, repo=repo, _="test-key"))
    assert push_res.accepted == 1
    seq1 = push_res.server_seqs["env-p2s-1"]
    assert seq1 >= 1

    # Idempotent replay returns same server_seq
    replay_res = unwrap_coro(push_sync_envelopes(push_req, repo=repo, _="test-key"))
    assert replay_res.server_seqs["env-p2s-1"] == seq1

    # 2. Secondary pulls
    pull_res = unwrap_coro(
        pull_sync_envelopes(
            primary_device_id="primary-1",
            device_id="secondary-1",
            after_seq=0,
            limit=50,
            repo=repo,
            _="test-key",
        )
    )
    assert pull_res.has_more is False
    assert len(pull_res.envelopes) == 1
    assert pull_res.envelopes[0].envelope_id == "env-p2s-1"
    assert pull_res.envelopes[0].ciphertext == "Y2lwaGVyMQ=="

    # 3. Secondary acks
    ack_res = unwrap_coro(
        ack_sync_envelopes(
            SyncAckRequest(
                primary_device_id="primary-1",
                device_id="secondary-1",
                envelope_ids=["env-p2s-1"],
            ),
            repo=repo,
            _="test-key",
        )
    )
    assert ack_res == {"acked": 1}

    # Pull after ack returns empty
    pull_after = unwrap_coro(
        pull_sync_envelopes(
            primary_device_id="primary-1",
            device_id="secondary-1",
            after_seq=0,
            limit=50,
            repo=repo,
            _="test-key",
        )
    )
    assert pull_after.envelopes == []

    # 4. Secondary pushes back to Primary
    push_s2p = unwrap_coro(
        push_sync_envelopes(
            SyncPushRequest(
                primary_device_id="primary-1",
                sender_device_id="secondary-1",
                envelopes=[
                    SyncEnvelopeIn(
                        envelope_id="env-s2p-1",
                        recipient_device_id="primary-1",
                        nonce="bm9uY2Uy",
                        ciphertext="Y2lwaGVyMg==",
                        signature="c2lnMg==",
                        sender_created_at=now,
                    )
                ],
            ),
            repo=repo,
            _="test-key",
        )
    )
    assert push_s2p.accepted == 1

    pull_p = unwrap_coro(
        pull_sync_envelopes(
            primary_device_id="primary-1",
            device_id="primary-1",
            after_seq=0,
            limit=50,
            repo=repo,
            _="test-key",
        )
    )
    assert [e.envelope_id for e in pull_p.envelopes] == ["env-s2p-1"]


def test_sync_routes_revoked_device_returns_403_and_purges():
    """Revoked or unlinked devices receive 403 on push, pull, and ack."""
    repo = InMemorySessionRepository()
    _link_devices(repo, "primary-1", "secondary-1")
    now = datetime.now(timezone.utc)

    # Push an envelope before revocation
    unwrap_coro(
        push_sync_envelopes(
            SyncPushRequest(
                primary_device_id="primary-1",
                sender_device_id="primary-1",
                envelopes=[
                    SyncEnvelopeIn(
                        envelope_id="env-before-revoke",
                        recipient_device_id="secondary-1",
                        nonce="bm9uY2U=",
                        ciphertext="Y2lwaGVy",
                        signature="c2ln",
                        sender_created_at=now,
                    )
                ],
            ),
            repo=repo,
            _="test-key",
        )
    )

    # Revoke secondary-1
    assert repo.revoke_linked_device("primary-1", "secondary-1") is True

    # Pull by revoked secondary -> 403
    with pytest.raises(HTTPException) as exc_pull:
        unwrap_coro(
            pull_sync_envelopes(
                primary_device_id="primary-1",
                device_id="secondary-1",
                after_seq=0,
                limit=50,
                repo=repo,
                _="test-key",
            )
        )
    assert exc_pull.value.status_code == 403
    assert exc_pull.value.detail == "Device link has been revoked or does not exist."

    # Push by revoked secondary -> 403
    with pytest.raises(HTTPException) as exc_push_sec:
        unwrap_coro(
            push_sync_envelopes(
                SyncPushRequest(
                    primary_device_id="primary-1",
                    sender_device_id="secondary-1",
                    envelopes=[
                        SyncEnvelopeIn(
                            envelope_id="env-after-revoke",
                            recipient_device_id="primary-1",
                            nonce="bm9uY2U=",
                            ciphertext="Y2lwaGVy",
                            signature="c2ln",
                            sender_created_at=now,
                        )
                    ],
                ),
                repo=repo,
                _="test-key",
            )
        )
    assert exc_push_sec.value.status_code == 403
    assert exc_push_sec.value.detail == "Device link has been revoked or does not exist."

    # Primary pushing to revoked secondary -> 403
    with pytest.raises(HTTPException) as exc_push_prim:
        unwrap_coro(
            push_sync_envelopes(
                SyncPushRequest(
                    primary_device_id="primary-1",
                    sender_device_id="primary-1",
                    envelopes=[
                        SyncEnvelopeIn(
                            envelope_id="env-to-revoked",
                            recipient_device_id="secondary-1",
                            nonce="bm9uY2U=",
                            ciphertext="Y2lwaGVy",
                            signature="c2ln",
                            sender_created_at=now,
                        )
                    ],
                ),
                repo=repo,
                _="test-key",
            )
        )
    assert exc_push_prim.value.status_code == 403

    # Ack by revoked secondary -> 403
    with pytest.raises(HTTPException) as exc_ack:
        unwrap_coro(
            ack_sync_envelopes(
                SyncAckRequest(
                    primary_device_id="primary-1",
                    device_id="secondary-1",
                    envelope_ids=["env-before-revoke"],
                ),
                repo=repo,
                _="test-key",
            )
        )
    assert exc_ack.value.status_code == 403


def test_sync_routes_size_and_batch_limits():
    """Reject ciphertext > 256 KB with 413 and batch > 100 envelopes with 422."""
    repo = InMemorySessionRepository()
    _link_devices(repo, "primary-1", "secondary-1")
    now = datetime.now(timezone.utc)

    # Oversized ciphertext (> 262,144 bytes) -> 413
    oversized = "A" * 262_145
    with pytest.raises(HTTPException) as exc_413:
        unwrap_coro(
            push_sync_envelopes(
                SyncPushRequest(
                    primary_device_id="primary-1",
                    sender_device_id="primary-1",
                    envelopes=[
                        SyncEnvelopeIn(
                            envelope_id="env-big",
                            recipient_device_id="secondary-1",
                            nonce="bm9uY2U=",
                            ciphertext=oversized,
                            signature="c2ln",
                            sender_created_at=now,
                        )
                    ],
                ),
                repo=repo,
                _="test-key",
            )
        )
    assert exc_413.value.status_code == 413

    # Oversized batch (> 100 envelopes) -> 422
    batch_101 = [
        SyncEnvelopeIn(
            envelope_id=f"env-{i}",
            recipient_device_id="secondary-1",
            nonce="bm9uY2U=",
            ciphertext="Y2lwaGVy",
            signature="c2ln",
            sender_created_at=now,
        )
        for i in range(101)
    ]
    with pytest.raises(HTTPException) as exc_422:
        unwrap_coro(
            push_sync_envelopes(
                SyncPushRequest(
                    primary_device_id="primary-1",
                    sender_device_id="primary-1",
                    envelopes=batch_101,
                ),
                repo=repo,
                _="test-key",
            )
        )
    assert exc_422.value.status_code == 422


def test_sync_routes_require_valid_api_key(monkeypatch):
    """Missing or invalid X-API-Key returns 401."""
    monkeypatch.setenv("CLOUD_API_KEY", "test-sync-api-key")

    with pytest.raises(HTTPException) as exc_missing:
        verify_api_key(None)
    assert exc_missing.value.status_code == 401

    with pytest.raises(HTTPException) as exc_invalid:
        verify_api_key("wrong-key")
    assert exc_invalid.value.status_code == 401

    assert verify_api_key("test-sync-api-key") == "test-sync-api-key"
