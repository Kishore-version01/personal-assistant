"""Unit tests for Dual-Mode Session Repository (Phase 3.2)."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta
import uuid
import pytest

from cloud.db.base import (
    IdempotencyConflictError,
    RepositoryError,
    SessionRepository,
    compute_plan_fingerprint,
)
from cloud.db.in_memory_session_repo import InMemorySessionRepository
from cloud.db.session_repo import create_session_repository
from cloud.db.supabase_session_repo import SupabaseSessionRepository
from local.agent.reasoning.staging import (
    ActionPlan,
    StagedAction,
    StagedActionType,
)
from shared.schemas.commit import CommitResult


# =============================================================================
# Fixtures & Test Doubles
# =============================================================================

@pytest.fixture
def ref_time() -> datetime:
    return datetime(2026, 10, 10, 9, 0, 0, tzinfo=timezone.utc)


@pytest.fixture
def sample_approval_id() -> str:
    return str(uuid.uuid4())


def make_action(
    approval_id: str,
    task_name: str = "Maths Study",
    start: datetime | None = None,
    duration_mins: int = 60,
) -> StagedAction:
    if start is None:
        start = datetime(2026, 10, 10, 9, 0, 0, tzinfo=timezone.utc)
    return StagedAction(
        action_id=str(uuid.uuid4()),
        action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=approval_id,
        task_name=task_name,
        start=start,
        end=start + timedelta(minutes=duration_mins),
        duration_mins=duration_mins,
    )


class MockRpcResponse:
    def __init__(self, data):
        self.data = data


class MockRpcCaller:
    def __init__(self, response_data=None, side_effect=None):
        self.response_data = response_data
        self.side_effect = side_effect
        self.recorded_params = None

    def execute(self):
        if self.side_effect:
            raise self.side_effect
        return MockRpcResponse(self.response_data)


class MockTableQuery:
    def __init__(self, data=None, side_effect=None):
        self._data = data
        self._side_effect = side_effect
        self._selected = None
        self._filtered_col = None
        self._filtered_val = None

    def select(self, cols):
        self._selected = cols
        return self

    def eq(self, col, val):
        self._filtered_col = col
        self._filtered_val = val
        return self

    def execute(self):
        if self._side_effect:
            raise self._side_effect
        return MockRpcResponse(self._data)


class MockSupabaseClient:
    def __init__(self, rpc_handler=None, table_handler=None):
        self.rpc_handler = rpc_handler
        self.table_handler = table_handler
        self.last_rpc_name = None
        self.last_rpc_params = None

    def rpc(self, fn_name, params):
        self.last_rpc_name = fn_name
        self.last_rpc_params = params
        if callable(self.rpc_handler):
            return self.rpc_handler(fn_name, params)
        return self.rpc_handler

    def table(self, table_name):
        if callable(self.table_handler):
            return self.table_handler(table_name)
        return self.table_handler


# =============================================================================
# 1. New Commits (In-Memory)
# =============================================================================

def test_in_memory_commit_single_session_plan(sample_approval_id: str, ref_time: datetime):
    """Single session plan persists successfully with correct count and replay=False."""
    repo = InMemorySessionRepository()
    action = make_action(sample_approval_id, "Algebra", ref_time, 90)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[action])

    result = repo.atomic_commit_plan(plan)

    assert isinstance(result, CommitResult)
    assert result.approval_id == sample_approval_id
    assert result.sessions_created == 1
    assert result.is_idempotent_replay is False


def test_in_memory_commit_multi_session_plan(sample_approval_id: str, ref_time: datetime):
    """Multi-session plan commits all sessions atomically."""
    repo = InMemorySessionRepository()
    a1 = make_action(sample_approval_id, "Part 1", ref_time, 60)
    a2 = make_action(sample_approval_id, "Part 2", ref_time + timedelta(minutes=90), 60)
    a3 = make_action(sample_approval_id, "Part 3", ref_time + timedelta(minutes=180), 60)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[a1, a2, a3])

    result = repo.atomic_commit_plan(plan)

    assert result.sessions_created == 3
    assert result.is_idempotent_replay is False


def test_in_memory_persists_correct_session_fields(sample_approval_id: str, ref_time: datetime):
    """Stored session records faithfully reflect source action fields."""
    repo = InMemorySessionRepository()
    action = make_action(sample_approval_id, "Physics Lab", ref_time, 45)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[action])

    repo.atomic_commit_plan(plan)
    stored = repo.get_stored_sessions(sample_approval_id)

    assert len(stored) == 1
    record = stored[0]
    assert record["approval_id"] == sample_approval_id
    assert record["task_name"] == "Physics Lab"
    assert record["start_time"] == ref_time
    assert record["end_time"] == ref_time + timedelta(minutes=45)
    assert record["duration_mins"] == 45
    assert record["notification_status"] == "pending"
    assert record["id"] != action.action_id  # Database generates its own session ID


def test_in_memory_get_by_approval_id_after_commit(sample_approval_id: str, ref_time: datetime):
    """get_by_approval_id retrieves committed plan result."""
    repo = InMemorySessionRepository()
    action = make_action(sample_approval_id, "Coding", ref_time, 60)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[action])

    repo.atomic_commit_plan(plan)
    fetched = repo.get_by_approval_id(sample_approval_id)

    assert fetched is not None
    assert fetched.approval_id == sample_approval_id
    assert fetched.sessions_created == 1
    assert fetched.is_idempotent_replay is True


def test_in_memory_get_by_approval_id_not_found(sample_approval_id: str):
    """get_by_approval_id returns None when approval_id was not committed."""
    repo = InMemorySessionRepository()
    assert repo.get_by_approval_id(sample_approval_id) is None


# =============================================================================
# 2. New Commits (Supabase Mock)
# =============================================================================

def test_supabase_commit_single_session_success(sample_approval_id: str, ref_time: datetime):
    """Supabase repository calls RPC commit_action_plan and returns CommitResult."""
    rpc_caller = MockRpcCaller(response_data={
        "approval_id": sample_approval_id,
        "sessions_created": 1,
        "is_idempotent_replay": False,
    })
    client = MockSupabaseClient(rpc_handler=rpc_caller)
    repo = SupabaseSessionRepository(client=client)

    action = make_action(sample_approval_id, "Test", ref_time, 60)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[action])

    result = repo.atomic_commit_plan(plan)

    assert client.last_rpc_name == "commit_action_plan"
    assert client.last_rpc_params["p_approval_id"] == sample_approval_id
    assert len(client.last_rpc_params["p_sessions"]) == 1
    assert result.sessions_created == 1
    assert result.is_idempotent_replay is False


def test_supabase_commit_multi_session_success(sample_approval_id: str, ref_time: datetime):
    """Supabase repository sends multi-session payload cleanly."""
    rpc_caller = MockRpcCaller(response_data={
        "approval_id": sample_approval_id,
        "sessions_created": 2,
        "is_idempotent_replay": False,
    })
    client = MockSupabaseClient(rpc_handler=rpc_caller)
    repo = SupabaseSessionRepository(client=client)

    a1 = make_action(sample_approval_id, "S1", ref_time, 60)
    a2 = make_action(sample_approval_id, "S2", ref_time + timedelta(minutes=90), 60)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[a1, a2])

    result = repo.atomic_commit_plan(plan)

    assert len(client.last_rpc_params["p_sessions"]) == 2
    assert result.sessions_created == 2


def test_supabase_get_by_approval_id_found(sample_approval_id: str):
    """Supabase get_by_approval_id returns CommitResult when record exists."""
    table_query = MockTableQuery(data=[{"approval_id": sample_approval_id, "total_sessions": 2}])
    client = MockSupabaseClient(table_handler=table_query)
    repo = SupabaseSessionRepository(client=client)

    result = repo.get_by_approval_id(sample_approval_id)

    assert result is not None
    assert result.approval_id == sample_approval_id
    assert result.sessions_created == 2
    assert result.is_idempotent_replay is True


def test_supabase_get_by_approval_id_not_found(sample_approval_id: str):
    """Supabase get_by_approval_id returns None when table query returns empty."""
    table_query = MockTableQuery(data=[])
    client = MockSupabaseClient(table_handler=table_query)
    repo = SupabaseSessionRepository(client=client)

    assert repo.get_by_approval_id(sample_approval_id) is None


# =============================================================================
# 3. Idempotency & Conflict Handling
# =============================================================================

def test_in_memory_identical_replay_returns_existing_count_and_replay_flag(sample_approval_id: str, ref_time: datetime):
    """Re-submitting an identical plan returns the existing count with is_idempotent_replay=True."""
    repo = InMemorySessionRepository()
    action = make_action(sample_approval_id, "Reading", ref_time, 60)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[action])

    res1 = repo.atomic_commit_plan(plan)
    assert res1.is_idempotent_replay is False

    res2 = repo.atomic_commit_plan(plan)
    assert res2.is_idempotent_replay is True
    assert res2.sessions_created == 1


def test_in_memory_identical_replay_does_not_insert_duplicate_sessions(sample_approval_id: str, ref_time: datetime):
    """Identical replay does not add rows to internal sessions store."""
    repo = InMemorySessionRepository()
    action = make_action(sample_approval_id, "Reading", ref_time, 60)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[action])

    repo.atomic_commit_plan(plan)
    count_before = len(repo.get_stored_sessions(sample_approval_id))

    repo.atomic_commit_plan(plan)
    count_after = len(repo.get_stored_sessions(sample_approval_id))

    assert count_before == 1
    assert count_after == 1


def test_in_memory_conflict_different_task_name_raises(sample_approval_id: str, ref_time: datetime):
    """Same approval_id with changed task name raises IdempotencyConflictError."""
    repo = InMemorySessionRepository()
    a1 = make_action(sample_approval_id, "Maths", ref_time, 60)
    a2 = make_action(sample_approval_id, "Physics", ref_time, 60)

    repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[a1]))

    with pytest.raises(IdempotencyConflictError, match="different logical actions"):
        repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[a2]))


def test_in_memory_conflict_different_timestamps_raises(sample_approval_id: str, ref_time: datetime):
    """Same approval_id with shifted timestamps raises IdempotencyConflictError."""
    repo = InMemorySessionRepository()
    a1 = make_action(sample_approval_id, "Maths", ref_time, 60)
    a2 = make_action(sample_approval_id, "Maths", ref_time + timedelta(minutes=15), 60)

    repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[a1]))

    with pytest.raises(IdempotencyConflictError, match="different logical actions"):
        repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[a2]))


def test_in_memory_conflict_different_duration_raises(sample_approval_id: str, ref_time: datetime):
    """Same approval_id with changed duration raises IdempotencyConflictError."""
    repo = InMemorySessionRepository()
    a1 = make_action(sample_approval_id, "Maths", ref_time, 60)
    a2 = make_action(sample_approval_id, "Maths", ref_time, 120)

    repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[a1]))

    with pytest.raises(IdempotencyConflictError, match="different logical actions"):
        repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[a2]))


def test_in_memory_conflict_different_session_count_raises(sample_approval_id: str, ref_time: datetime):
    """Same approval_id with different number of sessions raises IdempotencyConflictError."""
    repo = InMemorySessionRepository()
    a1 = make_action(sample_approval_id, "S1", ref_time, 60)
    a2 = make_action(sample_approval_id, "S2", ref_time + timedelta(minutes=90), 60)

    repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[a1]))

    with pytest.raises(IdempotencyConflictError, match="different logical actions"):
        repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[a1, a2]))


def test_in_memory_conflict_different_ordering_raises(sample_approval_id: str, ref_time: datetime):
    """Same approval_id with swapped session ordering raises IdempotencyConflictError."""
    repo = InMemorySessionRepository()
    a1 = make_action(sample_approval_id, "First", ref_time, 30)
    a2 = make_action(sample_approval_id, "Second", ref_time + timedelta(minutes=45), 30)

    repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[a1, a2]))

    with pytest.raises(IdempotencyConflictError, match="different logical actions"):
        repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[a2, a1]))


def test_in_memory_independent_approval_ids_do_not_interfere(ref_time: datetime):
    """Different approval_id plans commit independently without interference."""
    repo = InMemorySessionRepository()
    id1, id2 = str(uuid.uuid4()), str(uuid.uuid4())
    a1 = make_action(id1, "Task 1", ref_time, 60)
    a2 = make_action(id2, "Task 2", ref_time, 60)

    r1 = repo.atomic_commit_plan(ActionPlan(approval_id=id1, actions=[a1]))
    r2 = repo.atomic_commit_plan(ActionPlan(approval_id=id2, actions=[a2]))

    assert r1.is_idempotent_replay is False
    assert r2.is_idempotent_replay is False
    assert repo.get_by_approval_id(id1) is not None
    assert repo.get_by_approval_id(id2) is not None


def test_supabase_identical_replay_flag_true(sample_approval_id: str, ref_time: datetime):
    """Supabase repository returns is_idempotent_replay=True on replay."""
    rpc_caller = MockRpcCaller(response_data={
        "approval_id": sample_approval_id,
        "sessions_created": 1,
        "is_idempotent_replay": True,
    })
    client = MockSupabaseClient(rpc_handler=rpc_caller)
    repo = SupabaseSessionRepository(client=client)

    action = make_action(sample_approval_id, "Task", ref_time, 60)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[action])

    result = repo.atomic_commit_plan(plan)

    assert result.is_idempotent_replay is True


def test_supabase_conflicting_replay_raises_idempotency_conflict_error(sample_approval_id: str, ref_time: datetime):
    """Supabase repository maps database IDEMPOTENCY_CONFLICT exception to IdempotencyConflictError."""
    rpc_caller = MockRpcCaller(side_effect=Exception(
        "PostgREST error: IDEMPOTENCY_CONFLICT: approval_id already exists with different payload"
    ))
    client = MockSupabaseClient(rpc_handler=rpc_caller)
    repo = SupabaseSessionRepository(client=client)

    action = make_action(sample_approval_id, "Task", ref_time, 60)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[action])

    with pytest.raises(IdempotencyConflictError, match="different logical actions"):
        repo.atomic_commit_plan(plan)



# =============================================================================
# 4. Atomicity & Rollback
# =============================================================================

def test_in_memory_failure_before_commit_rolls_back_cleanly(sample_approval_id: str, ref_time: datetime):
    """If an action invariant fails, no plan or session rows remain committed."""
    repo = InMemorySessionRepository()
    valid_action = make_action(sample_approval_id, "Valid", ref_time, 60)
    corrupt_action = StagedAction.model_construct(
        action_id=str(uuid.uuid4()),
        action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=sample_approval_id,
        task_name="Invalid",
        start=ref_time,
        end=ref_time + timedelta(minutes=60),
        duration_mins=-10,  # Invalid duration
    )
    plan = ActionPlan.model_construct(
        approval_id=sample_approval_id, actions=[valid_action, corrupt_action]
    )

    with pytest.raises(RepositoryError, match="non-positive duration"):
        repo.atomic_commit_plan(plan)

    assert repo.get_by_approval_id(sample_approval_id) is None
    assert len(repo.get_stored_sessions(sample_approval_id)) == 0


def test_in_memory_failure_end_before_start_leaves_no_partial_records(sample_approval_id: str, ref_time: datetime):
    """Invalid end timestamp triggers rollback without leaving records."""
    repo = InMemorySessionRepository()
    corrupt_action = StagedAction.model_construct(
        action_id=str(uuid.uuid4()),
        action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=sample_approval_id,
        task_name="Invalid Time",
        start=ref_time,
        end=ref_time - timedelta(minutes=60),  # end < start
        duration_mins=60,
    )
    plan = ActionPlan.model_construct(
        approval_id=sample_approval_id, actions=[corrupt_action]
    )

    with pytest.raises(RepositoryError, match="end time must be strictly after start time"):
        repo.atomic_commit_plan(plan)

    assert repo.get_by_approval_id(sample_approval_id) is None


def test_supabase_delegates_to_single_rpc_call(sample_approval_id: str, ref_time: datetime):
    """Supabase repository executes exactly one RPC call, preserving atomicity."""
    rpc_caller = MockRpcCaller(response_data={
        "approval_id": sample_approval_id,
        "sessions_created": 1,
        "is_idempotent_replay": False,
    })
    client = MockSupabaseClient(rpc_handler=rpc_caller)
    repo = SupabaseSessionRepository(client=client)

    action = make_action(sample_approval_id, "T", ref_time, 60)
    repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[action]))

    assert client.last_rpc_name == "commit_action_plan"


def test_supabase_rpc_failure_not_treated_as_success(sample_approval_id: str, ref_time: datetime):
    """Database RPC failures raise RepositoryError and are never treated as success."""
    rpc_caller = MockRpcCaller(side_effect=RuntimeError("Connection terminated unexpectedly"))
    client = MockSupabaseClient(rpc_handler=rpc_caller)
    repo = SupabaseSessionRepository(client=client)

    action = make_action(sample_approval_id, "T", ref_time, 60)
    with pytest.raises(RepositoryError, match="Supabase RPC commit_action_plan failed"):
        repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[action]))


# =============================================================================
# 5. Concurrency & Thread-Safety
# =============================================================================

def test_in_memory_concurrent_identical_commits_no_duplicates(sample_approval_id: str, ref_time: datetime):
    """Concurrent submissions of the same plan produce exactly 1 plan record without duplicates."""
    repo = InMemorySessionRepository()
    action = make_action(sample_approval_id, "Concurrent", ref_time, 60)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[action])

    def do_commit():
        return repo.atomic_commit_plan(plan)

    with ThreadPoolExecutor(max_workers=8) as executor:
        futures = [executor.submit(do_commit) for _ in range(8)]
        results = [f.result() for f in futures]

    assert len(results) == 8
    # Exactly one was initial commit, remainder were idempotent replays
    replays = [r.is_idempotent_replay for r in results]
    assert replays.count(False) == 1
    assert replays.count(True) == 7

    # Repository state has exactly one plan and one session
    assert len(repo.get_stored_sessions(sample_approval_id)) == 1


def test_in_memory_concurrent_conflicting_commits_prevent_corruption(sample_approval_id: str, ref_time: datetime):
    """Concurrent conflicting commits allow exactly one winner while raising conflict for others."""
    repo = InMemorySessionRepository()
    plan_a = ActionPlan(approval_id=sample_approval_id, actions=[make_action(sample_approval_id, "Plan A", ref_time, 60)])
    plan_b = ActionPlan(approval_id=sample_approval_id, actions=[make_action(sample_approval_id, "Plan B", ref_time, 60)])

    results = []
    errors = []

    def commit_variant(plan):
        try:
            res = repo.atomic_commit_plan(plan)
            results.append(res)
        except Exception as e:
            errors.append(e)

    with ThreadPoolExecutor(max_workers=4) as executor:
        f1 = executor.submit(commit_variant, plan_a)
        f2 = executor.submit(commit_variant, plan_b)
        f1.result()
        f2.result()

    # Exactly one succeeded and one raised IdempotencyConflictError
    assert len(results) == 1
    assert len(errors) == 1
    assert isinstance(errors[0], IdempotencyConflictError)


# =============================================================================
# 6. Isolation & State Integrity
# =============================================================================

def test_in_memory_mutating_stored_sessions_copy_does_not_mutate_repo(sample_approval_id: str, ref_time: datetime):
    """Mutating the session list copy returned by get_stored_sessions does not alter repository state."""
    repo = InMemorySessionRepository()
    action = make_action(sample_approval_id, "Protected", ref_time, 60)
    repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[action]))

    sessions_copy = repo.get_stored_sessions(sample_approval_id)
    sessions_copy[0]["task_name"] = "Hacked"

    internal_sessions = repo.get_stored_sessions(sample_approval_id)
    assert internal_sessions[0]["task_name"] == "Protected"


def test_in_memory_distinct_repo_instances_do_not_share_state(sample_approval_id: str, ref_time: datetime):
    """Distinct InMemorySessionRepository instances have independent memory stores."""
    repo1 = InMemorySessionRepository()
    repo2 = InMemorySessionRepository()

    action = make_action(sample_approval_id, "T", ref_time, 60)
    repo1.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[action]))

    assert repo1.get_by_approval_id(sample_approval_id) is not None
    assert repo2.get_by_approval_id(sample_approval_id) is None


# =============================================================================
# 7. Fingerprint Semantics
# =============================================================================

def test_fingerprint_deterministic_output(sample_approval_id: str, ref_time: datetime):
    """Fingerprint computation produces identical hashes on repeated calls."""
    action = make_action(sample_approval_id, "Task", ref_time, 60)
    plan = ActionPlan(approval_id=sample_approval_id, actions=[action])

    fp1 = compute_plan_fingerprint(plan)
    fp2 = compute_plan_fingerprint(plan)

    assert fp1 == fp2
    assert len(fp1) == 64  # SHA-256 hex digest length


def test_fingerprint_ignores_action_id(sample_approval_id: str, ref_time: datetime):
    """Random action_id values do not affect the fingerprint."""
    a1 = StagedAction(
        action_id=str(uuid.uuid4()), action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=sample_approval_id, task_name="Task", start=ref_time,
        end=ref_time + timedelta(minutes=60), duration_mins=60,
    )
    a2 = StagedAction(
        action_id=str(uuid.uuid4()), action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=sample_approval_id, task_name="Task", start=ref_time,
        end=ref_time + timedelta(minutes=60), duration_mins=60,
    )

    plan1 = ActionPlan(approval_id=sample_approval_id, actions=[a1])
    plan2 = ActionPlan(approval_id=sample_approval_id, actions=[a2])

    assert compute_plan_fingerprint(plan1) == compute_plan_fingerprint(plan2)


def test_fingerprint_normalizes_timezones_utc_equivalent(sample_approval_id: str):
    """Equivalent timezone instants produce identical fingerprints."""
    # 09:00 UTC == 14:30 Asia/Kolkata (+05:30)
    utc_start = datetime(2026, 10, 10, 9, 0, 0, tzinfo=timezone.utc)
    kolkata_tz = timezone(timedelta(hours=5, minutes=30))
    kolkata_start = datetime(2026, 10, 10, 14, 30, 0, tzinfo=kolkata_tz)

    a1 = make_action(sample_approval_id, "T", utc_start, 60)
    a2 = make_action(sample_approval_id, "T", kolkata_start, 60)

    plan1 = ActionPlan(approval_id=sample_approval_id, actions=[a1])
    plan2 = ActionPlan(approval_id=sample_approval_id, actions=[a2])

    assert compute_plan_fingerprint(plan1) == compute_plan_fingerprint(plan2)


def test_fingerprint_differs_on_task_name_change(sample_approval_id: str, ref_time: datetime):
    """Altering task_name alters the fingerprint."""
    p1 = ActionPlan(approval_id=sample_approval_id, actions=[make_action(sample_approval_id, "Task A", ref_time, 60)])
    p2 = ActionPlan(approval_id=sample_approval_id, actions=[make_action(sample_approval_id, "Task B", ref_time, 60)])

    assert compute_plan_fingerprint(p1) != compute_plan_fingerprint(p2)


def test_fingerprint_differs_on_timestamp_change(sample_approval_id: str, ref_time: datetime):
    """Altering start time alters the fingerprint."""
    p1 = ActionPlan(approval_id=sample_approval_id, actions=[make_action(sample_approval_id, "Task", ref_time, 60)])
    p2 = ActionPlan(approval_id=sample_approval_id, actions=[make_action(sample_approval_id, "Task", ref_time + timedelta(minutes=1), 60)])

    assert compute_plan_fingerprint(p1) != compute_plan_fingerprint(p2)


def test_fingerprint_differs_on_duration_change(sample_approval_id: str, ref_time: datetime):
    """Altering duration alters the fingerprint."""
    p1 = ActionPlan(approval_id=sample_approval_id, actions=[make_action(sample_approval_id, "Task", ref_time, 60)])
    p2 = ActionPlan(approval_id=sample_approval_id, actions=[make_action(sample_approval_id, "Task", ref_time, 90)])

    assert compute_plan_fingerprint(p1) != compute_plan_fingerprint(p2)


def test_fingerprint_differs_on_action_ordering(sample_approval_id: str, ref_time: datetime):
    """Swapping action order alters the fingerprint."""
    a1 = make_action(sample_approval_id, "First", ref_time, 30)
    a2 = make_action(sample_approval_id, "Second", ref_time + timedelta(minutes=45), 30)

    p1 = ActionPlan(approval_id=sample_approval_id, actions=[a1, a2])
    p2 = ActionPlan(approval_id=sample_approval_id, actions=[a2, a1])

    assert compute_plan_fingerprint(p1) != compute_plan_fingerprint(p2)


def test_fingerprint_differs_on_session_count(sample_approval_id: str, ref_time: datetime):
    """Adding an additional session alters the fingerprint."""
    a1 = make_action(sample_approval_id, "S1", ref_time, 30)
    a2 = make_action(sample_approval_id, "S2", ref_time + timedelta(minutes=45), 30)

    p1 = ActionPlan(approval_id=sample_approval_id, actions=[a1])
    p2 = ActionPlan(approval_id=sample_approval_id, actions=[a1, a2])

    assert compute_plan_fingerprint(p1) != compute_plan_fingerprint(p2)


# =============================================================================
# 8. Error Handling & Validation
# =============================================================================

def test_in_memory_invalid_plan_type_raises_repository_error():
    """Non-ActionPlan input raises RepositoryError."""
    repo = InMemorySessionRepository()
    with pytest.raises(RepositoryError, match="ActionPlan instance is required"):
        repo.atomic_commit_plan("invalid_plan")  # type: ignore


def test_in_memory_empty_approval_id_raises_repository_error():
    """Empty approval_id raises RepositoryError."""
    repo = InMemorySessionRepository()
    with pytest.raises(RepositoryError, match="approval_id must be a non-empty string"):
        repo.get_by_approval_id("   ")


def test_supabase_invalid_plan_raises_repository_error():
    """Non-ActionPlan input to Supabase repo raises RepositoryError."""
    client = MockSupabaseClient()
    repo = SupabaseSessionRepository(client=client)
    with pytest.raises(RepositoryError, match="ActionPlan instance is required"):
        repo.atomic_commit_plan(None)  # type: ignore


def test_supabase_unexpected_rpc_response_raises_repository_error(sample_approval_id: str, ref_time: datetime):
    """Non-dict data in RPC response raises RepositoryError."""
    rpc_caller = MockRpcCaller(response_data="unexpected_string_response")
    client = MockSupabaseClient(rpc_handler=rpc_caller)
    repo = SupabaseSessionRepository(client=client)

    action = make_action(sample_approval_id, "T", ref_time, 60)
    with pytest.raises(RepositoryError, match="Unexpected RPC response format"):
        repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[action]))


def test_supabase_missing_env_vars_raises_repository_error(monkeypatch):
    """Missing SUPABASE_URL and SUPABASE_KEY raises RepositoryError without client."""
    monkeypatch.delenv("SUPABASE_URL", raising=False)
    monkeypatch.delenv("SUPABASE_KEY", raising=False)

    with pytest.raises(RepositoryError, match="Supabase configuration missing"):
        SupabaseSessionRepository()


def test_supabase_sanitizes_credentials_in_error_messages(sample_approval_id: str, ref_time: datetime):
    """Exception sanitization strips JWT tokens and URL credentials."""
    secret_jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotLeakThisSignature"
    leaking_msg = f"Failed to connect using token {secret_jwt} on https://admin:password123@supabase.co"

    rpc_caller = MockRpcCaller(side_effect=RuntimeError(leaking_msg))
    client = MockSupabaseClient(rpc_handler=rpc_caller)
    repo = SupabaseSessionRepository(client=client)

    action = make_action(sample_approval_id, "T", ref_time, 60)
    with pytest.raises(RepositoryError) as exc_info:
        repo.atomic_commit_plan(ActionPlan(approval_id=sample_approval_id, actions=[action]))

    error_text = str(exc_info.value)
    assert secret_jwt not in error_text
    assert "[REDACTED_JWT]" in error_text
    assert "password123" not in error_text
    assert "[REDACTED_CREDS]" in error_text


def test_create_session_repository_factory():
    """Factory correctly creates in_memory and supabase repository instances."""
    in_mem = create_session_repository(mode="in_memory")
    assert isinstance(in_mem, InMemorySessionRepository)

    client = MockSupabaseClient()
    supa = create_session_repository(mode="supabase", client=client)
    assert isinstance(supa, SupabaseSessionRepository)

    with pytest.raises(ValueError, match="Unsupported repository mode"):
        create_session_repository(mode="invalid_mode")  # type: ignore


def test_exception_hierarchy():
    """IdempotencyConflictError derives from RepositoryError."""
    assert issubclass(IdempotencyConflictError, RepositoryError)
    assert issubclass(RepositoryError, Exception)
