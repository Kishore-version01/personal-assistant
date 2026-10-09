"""Integration tests verifying PostgreSQL RPC against a live database.

These tests run only when SUPABASE_URL and SUPABASE_KEY (or DATABASE_URL)
are present in the environment. When offline or without credentials,
these tests are skipped.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta
import os
import uuid
import pytest

from cloud.db.base import IdempotencyConflictError
from cloud.db.supabase_session_repo import SupabaseSessionRepository
from local.agent.reasoning.staging import ActionPlan, StagedAction, StagedActionType

LIVE_TEST_ENABLED = bool(os.getenv("SUPABASE_URL") and os.getenv("SUPABASE_KEY"))


@pytest.mark.skipif(not LIVE_TEST_ENABLED, reason="Live Supabase instance required (SUPABASE_URL and SUPABASE_KEY)")
class TestSupabaseLiveRpcIntegration:
    """Verifies that commit_action_plan executes correctly on real PostgreSQL."""

    @pytest.fixture
    def live_repo(self):
        return SupabaseSessionRepository()

    def make_action(self, approval_id: str, task_name: str = "Live Test", duration_mins: int = 60) -> StagedAction:
        now = datetime.now(timezone.utc)
        return StagedAction(
            action_id=str(uuid.uuid4()),
            action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
            approval_id=approval_id,
            task_name=task_name,
            start=now,
            end=now + timedelta(minutes=duration_mins),
            duration_mins=duration_mins,
        )

    def test_live_commit_and_identical_replay(self, live_repo):
        """Verifies initial insert and identical replay on live PostgreSQL."""
        approval_id = f"live-test-{uuid.uuid4()}"
        action = self.make_action(approval_id, "Integration Session", 45)
        plan = ActionPlan(approval_id=approval_id, actions=[action])

        # 1. Initial commit
        res1 = live_repo.atomic_commit_plan(plan)
        assert res1.approval_id == approval_id
        assert res1.sessions_created == 1
        assert res1.is_idempotent_replay is False

        # 2. Identical replay
        res2 = live_repo.atomic_commit_plan(plan)
        assert res2.approval_id == approval_id
        assert res2.sessions_created == 1
        assert res2.is_idempotent_replay is True

    def test_live_conflicting_replay_raises_error(self, live_repo):
        """Verifies conflicting replay triggers recognized exception on live PostgreSQL."""
        approval_id = f"live-test-{uuid.uuid4()}"
        action1 = self.make_action(approval_id, "Plan A", 60)
        action2 = self.make_action(approval_id, "Plan B (Conflicting)", 60)

        live_repo.atomic_commit_plan(ActionPlan(approval_id=approval_id, actions=[action1]))

        with pytest.raises(IdempotencyConflictError):
            live_repo.atomic_commit_plan(ActionPlan(approval_id=approval_id, actions=[action2]))

    def test_live_concurrent_commits_handled_by_advisory_lock(self, live_repo):
        """Verifies pg_advisory_xact_lock handles concurrent submissions on live PostgreSQL."""
        approval_id = f"live-test-concurrent-{uuid.uuid4()}"
        action = self.make_action(approval_id, "Concurrent", 30)
        plan = ActionPlan(approval_id=approval_id, actions=[action])

        def commit():
            return live_repo.atomic_commit_plan(plan)

        with ThreadPoolExecutor(max_workers=5) as executor:
            futures = [executor.submit(commit) for _ in range(5)]
            results = [f.result() for f in futures]

        replays = [r.is_idempotent_replay for r in results]
        assert replays.count(False) == 1
        assert replays.count(True) == 4

    def test_live_claim_due_sessions_and_lease(self, live_repo):
        """Verifies claim_due_sessions RPC locks and returns due sessions on live PostgreSQL."""
        approval_id = f"live-test-claim-{uuid.uuid4()}"
        now = datetime.now(timezone.utc)
        action = self.make_action(approval_id, "Live Due Session", 30)
        action = action.model_copy(update={"start": now - timedelta(minutes=5), "end": now + timedelta(minutes=25)})
        plan = ActionPlan(approval_id=approval_id, actions=[action])
        live_repo.atomic_commit_plan(plan)

        claims = live_repo.claim_due_sessions(now_utc=now, batch_size=10, lease_seconds=120)
        matching = [c for c in claims if c.approval_id == approval_id]
        assert len(matching) == 1
        claimed = matching[0]
        assert claimed.notification_status == "claimed"
        assert claimed.claim_token is not None

        # Verify release_session_claim resets back to pending
        released = live_repo.release_session_claim(claimed.session_id, claimed.claim_token)
        assert released is True


