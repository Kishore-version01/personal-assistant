"""Unit tests for Signal-style QR/code-based device pairing routes."""

from cloud.api.routes.pairing import (
    create_pairing_session,
    get_pairing_session_status,
    claim_pairing_code,
    approve_pairing_session,
    list_linked_devices,
    revoke_linked_device,
    CreatePairingSessionRequest,
    ClaimPairingCodeRequest,
    ApprovePairingRequest,
)
from cloud.db.in_memory_session_repo import InMemorySessionRepository


def unwrap_coro(coro):
    """Executes a pure async function that contains no I/O yield points."""
    try:
        coro.send(None)
    except StopIteration as exc:
        return exc.value
    raise RuntimeError("Coro did not complete synchronously")


def test_pairing_workflow_sync():
    """Verify pairing lifecycle end-to-end directly against route functions."""
    repo = InMemorySessionRepository()

    # 1. Create session
    req = CreatePairingSessionRequest(
        secondary_device_id="web-dev-1",
        secondary_device_name="Chrome on Windows",
        platform="web",
    )
    res = unwrap_coro(create_pairing_session(req, repo=repo, _="test-key"))
    assert res.pairing_code.startswith("PA-")
    assert res.status == "pending"

    # 2. Get status
    st = unwrap_coro(get_pairing_session_status(res.pairing_token, repo=repo, _="test-key"))
    assert st.status == "pending"

    # 3. Claim code
    cl = unwrap_coro(
        claim_pairing_code(
            ClaimPairingCodeRequest(pairing_code=res.pairing_code),
            repo=repo,
            _="test-key",
        )
    )
    assert cl.secondary_device_id == "web-dev-1"

    # 4. Approve session
    appr = unwrap_coro(
        approve_pairing_session(
            ApprovePairingRequest(
                pairing_token=res.pairing_token,
                primary_device_id="phone-main",
                signature="sig123",
                sync_payload="payload_abc",
            ),
            repo=repo,
            _="test-key",
        )
    )
    assert appr["status"] == "approved"

    # 5. Check status after approval
    st2 = unwrap_coro(get_pairing_session_status(res.pairing_token, repo=repo, _="test-key"))
    assert st2.status == "approved"
    assert st2.primary_device_id == "phone-main"
    assert st2.sync_payload == "payload_abc"

    # 6. List linked devices
    devs = unwrap_coro(list_linked_devices("phone-main", repo=repo, _="test-key"))
    assert len(devs) == 1
    assert devs[0].secondary_device_id == "web-dev-1"

    # 7. Revoke linked device
    rev = unwrap_coro(revoke_linked_device("web-dev-1", primary_device_id="phone-main", repo=repo, _="test-key"))
    assert rev["success"] is True
    devs2 = unwrap_coro(list_linked_devices("phone-main", repo=repo, _="test-key"))
    assert len(devs2) == 0


if __name__ == "__main__":
    test_pairing_workflow_sync()
    print("ALL PAIRING UNIT TESTS PASSED WITH 100% SUCCESS!")
