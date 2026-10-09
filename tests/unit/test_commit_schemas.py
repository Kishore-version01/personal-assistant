"""Unit tests for Database Schema, Persistence Contracts & Idempotency (Phase 3.1)."""

from datetime import datetime, timezone, timedelta
from pathlib import Path
import uuid
import pytest
from pydantic import ValidationError

from local.agent.reasoning.staging import (
    ActionPlan,
    StagedAction,
    StagedActionType,
)
from shared.schemas.commit import (
    CommitPlanRequest,
    CommitPlanResponse,
    CommitResult,
)


# =============================================================================
# Fixtures
# =============================================================================

@pytest.fixture
def ref_time() -> datetime:
    return datetime(2026, 10, 10, 10, 0, 0, tzinfo=timezone.utc)


@pytest.fixture
def sample_approval_id() -> str:
    return str(uuid.uuid4())


@pytest.fixture
def sample_staged_action(sample_approval_id: str, ref_time: datetime) -> StagedAction:
    return StagedAction(
        action_id=str(uuid.uuid4()),
        action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=sample_approval_id,
        task_name="Study Algorithms",
        start=ref_time,
        end=ref_time + timedelta(minutes=90),
        duration_mins=90,
    )


@pytest.fixture
def sample_action_plan(sample_approval_id: str, sample_staged_action: StagedAction) -> ActionPlan:
    return ActionPlan(
        approval_id=sample_approval_id,
        actions=[sample_staged_action],
    )


# =============================================================================
# 1. CommitPlanRequest Tests
# =============================================================================

def test_commit_plan_request_valid_single_action(sample_approval_id: str, sample_staged_action: StagedAction):
    """CommitPlanRequest constructs successfully with one valid action."""
    req = CommitPlanRequest(
        approval_id=sample_approval_id,
        actions=[sample_staged_action],
    )
    assert req.approval_id == sample_approval_id
    assert len(req.actions) == 1
    assert req.actions[0] == sample_staged_action


def test_commit_plan_request_valid_multiple_actions(sample_approval_id: str, ref_time: datetime):
    """CommitPlanRequest constructs successfully with multiple valid actions."""
    a1 = StagedAction(
        action_id=str(uuid.uuid4()),
        action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=sample_approval_id,
        task_name="A1",
        start=ref_time,
        end=ref_time + timedelta(minutes=60),
        duration_mins=60,
    )
    a2 = StagedAction(
        action_id=str(uuid.uuid4()),
        action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=sample_approval_id,
        task_name="A2",
        start=ref_time + timedelta(minutes=90),
        end=ref_time + timedelta(minutes=150),
        duration_mins=60,
    )
    req = CommitPlanRequest(approval_id=sample_approval_id, actions=[a1, a2])
    assert len(req.actions) == 2


def test_commit_plan_request_empty_approval_id_rejected(sample_staged_action: StagedAction):
    """Empty approval_id raises ValidationError."""
    with pytest.raises(ValidationError, match="approval_id must be a non-empty string"):
        CommitPlanRequest(approval_id="", actions=[sample_staged_action])


def test_commit_plan_request_whitespace_approval_id_rejected(sample_staged_action: StagedAction):
    """Whitespace-only approval_id raises ValidationError."""
    with pytest.raises(ValidationError, match="approval_id must be a non-empty string"):
        CommitPlanRequest(approval_id="   ", actions=[sample_staged_action])


def test_commit_plan_request_empty_actions_list_rejected(sample_approval_id: str):
    """Empty actions list raises ValidationError."""
    with pytest.raises(ValidationError, match="actions list must contain at least one StagedAction"):
        CommitPlanRequest(approval_id=sample_approval_id, actions=[])


def test_commit_plan_request_mismatched_action_approval_id_rejected(sample_approval_id: str, ref_time: datetime):
    """Action whose approval_id differs from request approval_id raises ValidationError."""
    foreign_action = StagedAction(
        action_id=str(uuid.uuid4()),
        action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id="different-approval-id",
        task_name="T",
        start=ref_time,
        end=ref_time + timedelta(minutes=60),
        duration_mins=60,
    )
    with pytest.raises(ValidationError, match="mismatched approval_id"):
        CommitPlanRequest(approval_id=sample_approval_id, actions=[foreign_action])


def test_commit_plan_request_second_action_mismatched_approval_id_rejected(sample_approval_id: str, sample_staged_action: StagedAction, ref_time: datetime):
    """Second action with mismatched approval_id is caught and identified by index."""
    foreign_action = StagedAction(
        action_id=str(uuid.uuid4()),
        action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id="foreign-id",
        task_name="T2",
        start=ref_time + timedelta(minutes=120),
        end=ref_time + timedelta(minutes=180),
        duration_mins=60,
    )
    with pytest.raises(ValidationError, match="Action at index 1 has mismatched approval_id"):
        CommitPlanRequest(approval_id=sample_approval_id, actions=[sample_staged_action, foreign_action])


def test_commit_plan_request_is_frozen(sample_approval_id: str, sample_staged_action: StagedAction):
    """CommitPlanRequest model is immutable."""
    req = CommitPlanRequest(approval_id=sample_approval_id, actions=[sample_staged_action])
    with pytest.raises(ValidationError):
        req.approval_id = "mutated"  # type: ignore
    with pytest.raises(ValidationError):
        req.actions = []  # type: ignore


def test_commit_plan_request_extra_fields_forbidden(sample_approval_id: str, sample_staged_action: StagedAction):
    """Extra fields are strictly forbidden."""
    with pytest.raises(ValidationError):
        CommitPlanRequest(
            approval_id=sample_approval_id,
            actions=[sample_staged_action],
            extra="disallowed",  # type: ignore
        )


def test_commit_plan_request_serialization_roundtrip_dict(sample_approval_id: str, sample_staged_action: StagedAction):
    """CommitPlanRequest serializes to dict and validates back identically."""
    req = CommitPlanRequest(approval_id=sample_approval_id, actions=[sample_staged_action])
    data = req.model_dump()
    reconstructed = CommitPlanRequest.model_validate(data)
    assert reconstructed == req


def test_commit_plan_request_serialization_roundtrip_json(sample_approval_id: str, sample_staged_action: StagedAction):
    """CommitPlanRequest serializes to JSON string and validates back identically."""
    req = CommitPlanRequest(approval_id=sample_approval_id, actions=[sample_staged_action])
    json_str = req.model_dump_json()
    reconstructed = CommitPlanRequest.model_validate_json(json_str)
    assert reconstructed == req


# =============================================================================
# 2. ActionPlan to CommitPlanRequest Conversion Tests
# =============================================================================

def test_from_action_plan_conversion_preserves_approval_id(sample_action_plan: ActionPlan):
    """from_action_plan preserves approval_id."""
    req = CommitPlanRequest.from_action_plan(sample_action_plan)
    assert req.approval_id == sample_action_plan.approval_id


def test_from_action_plan_conversion_preserves_actions(sample_action_plan: ActionPlan):
    """from_action_plan preserves all constituent actions."""
    req = CommitPlanRequest.from_action_plan(sample_action_plan)
    assert len(req.actions) == len(sample_action_plan.actions)
    assert req.actions == sample_action_plan.actions


def test_from_action_plan_conversion_preserves_order(sample_approval_id: str, ref_time: datetime):
    """from_action_plan preserves exact session ordering."""
    a1 = StagedAction(
        action_id=str(uuid.uuid4()), action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=sample_approval_id, task_name="First", start=ref_time,
        end=ref_time + timedelta(minutes=30), duration_mins=30,
    )
    a2 = StagedAction(
        action_id=str(uuid.uuid4()), action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=sample_approval_id, task_name="Second", start=ref_time + timedelta(minutes=45),
        end=ref_time + timedelta(minutes=75), duration_mins=30,
    )
    plan = ActionPlan(approval_id=sample_approval_id, actions=[a1, a2])
    req = CommitPlanRequest.from_action_plan(plan)
    assert [a.task_name for a in req.actions] == ["First", "Second"]


def test_from_action_plan_conversion_does_not_mutate_original_plan(sample_action_plan: ActionPlan):
    """Conversion does not alter the original ActionPlan."""
    original_dump = sample_action_plan.model_dump()
    CommitPlanRequest.from_action_plan(sample_action_plan)
    assert sample_action_plan.model_dump() == original_dump


# =============================================================================
# 3. CommitPlanResponse Tests
# =============================================================================

def test_commit_plan_response_first_commit(sample_approval_id: str):
    """First commit reports session creation count and is_idempotent_replay=False."""
    res = CommitPlanResponse(
        approval_id=sample_approval_id,
        sessions_created=3,
        is_idempotent_replay=False,
    )
    assert res.approval_id == sample_approval_id
    assert res.sessions_created == 3
    assert res.is_idempotent_replay is False


def test_commit_plan_response_replay(sample_approval_id: str):
    """Replay commit reports existing session count and is_idempotent_replay=True."""
    res = CommitPlanResponse(
        approval_id=sample_approval_id,
        sessions_created=3,
        is_idempotent_replay=True,
    )
    assert res.is_idempotent_replay is True


def test_commit_plan_response_zero_sessions_allowed(sample_approval_id: str):
    """Zero sessions created is valid when non-negative."""
    res = CommitPlanResponse(
        approval_id=sample_approval_id,
        sessions_created=0,
        is_idempotent_replay=False,
    )
    assert res.sessions_created == 0


def test_commit_plan_response_negative_sessions_rejected(sample_approval_id: str):
    """Negative sessions_created raises ValidationError."""
    with pytest.raises(ValidationError):
        CommitPlanResponse(
            approval_id=sample_approval_id,
            sessions_created=-1,
            is_idempotent_replay=False,
        )


def test_commit_plan_response_empty_approval_id_rejected():
    """Empty approval_id raises ValidationError."""
    with pytest.raises(ValidationError, match="approval_id must be a non-empty string"):
        CommitPlanResponse(
            approval_id="",
            sessions_created=1,
            is_idempotent_replay=False,
        )


def test_commit_plan_response_whitespace_approval_id_rejected():
    """Whitespace approval_id raises ValidationError."""
    with pytest.raises(ValidationError, match="approval_id must be a non-empty string"):
        CommitPlanResponse(
            approval_id="   ",
            sessions_created=1,
            is_idempotent_replay=False,
        )


def test_commit_plan_response_is_frozen(sample_approval_id: str):
    """CommitPlanResponse is immutable."""
    res = CommitPlanResponse(
        approval_id=sample_approval_id,
        sessions_created=1,
        is_idempotent_replay=False,
    )
    with pytest.raises(ValidationError):
        res.sessions_created = 99  # type: ignore


def test_commit_plan_response_extra_fields_forbidden(sample_approval_id: str):
    """Extra fields are forbidden on CommitPlanResponse."""
    with pytest.raises(ValidationError):
        CommitPlanResponse(
            approval_id=sample_approval_id,
            sessions_created=1,
            is_idempotent_replay=False,
            unexpected_field="fail",  # type: ignore
        )


def test_commit_plan_response_serialization_roundtrip(sample_approval_id: str):
    """CommitPlanResponse serializes and deserializes accurately."""
    res = CommitPlanResponse(
        approval_id=sample_approval_id,
        sessions_created=2,
        is_idempotent_replay=True,
    )
    data = res.model_dump()
    reconstructed = CommitPlanResponse.model_validate(data)
    assert reconstructed == res


def test_commit_result_alias_identity():
    """CommitResult is identical to CommitPlanResponse."""
    assert CommitResult is CommitPlanResponse


# =============================================================================
# 4. Idempotency Semantics Tests
# =============================================================================

def test_idempotency_same_approval_id_returns_replay(sample_approval_id: str, sample_staged_action: StagedAction):
    """Simulated persistence registry verifies same approval_id yields idempotent replay."""
    registry: dict[str, list[StagedAction]] = {}

    def commit_plan(request: CommitPlanRequest) -> CommitPlanResponse:
        if request.approval_id in registry:
            return CommitPlanResponse(
                approval_id=request.approval_id,
                sessions_created=len(registry[request.approval_id]),
                is_idempotent_replay=True,
            )
        registry[request.approval_id] = list(request.actions)
        return CommitPlanResponse(
            approval_id=request.approval_id,
            sessions_created=len(request.actions),
            is_idempotent_replay=False,
        )

    req = CommitPlanRequest(approval_id=sample_approval_id, actions=[sample_staged_action])

    # First commit
    res1 = commit_plan(req)
    assert res1.is_idempotent_replay is False
    assert res1.sessions_created == 1
    assert len(registry) == 1

    # Second commit (idempotent replay)
    res2 = commit_plan(req)
    assert res2.is_idempotent_replay is True
    assert res2.sessions_created == 1
    # No duplicate storage
    assert len(registry) == 1
    assert len(registry[sample_approval_id]) == 1


def test_idempotency_different_approval_ids_create_independent_plans(ref_time: datetime):
    """Different approval_id values represent independent plans and both commit."""
    registry: dict[str, list[StagedAction]] = {}

    def commit_plan(request: CommitPlanRequest) -> CommitPlanResponse:
        if request.approval_id in registry:
            return CommitPlanResponse(
                approval_id=request.approval_id,
                sessions_created=len(registry[request.approval_id]),
                is_idempotent_replay=True,
            )
        registry[request.approval_id] = list(request.actions)
        return CommitPlanResponse(
            approval_id=request.approval_id,
            sessions_created=len(request.actions),
            is_idempotent_replay=False,
        )

    id1 = str(uuid.uuid4())
    id2 = str(uuid.uuid4())

    a1 = StagedAction(
        action_id=str(uuid.uuid4()), action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=id1, task_name="T1", start=ref_time,
        end=ref_time + timedelta(minutes=60), duration_mins=60,
    )
    a2 = StagedAction(
        action_id=str(uuid.uuid4()), action_type=StagedActionType.CREATE_SCHEDULED_SESSION,
        approval_id=id2, task_name="T2", start=ref_time,
        end=ref_time + timedelta(minutes=60), duration_mins=60,
    )

    r1 = commit_plan(CommitPlanRequest(approval_id=id1, actions=[a1]))
    r2 = commit_plan(CommitPlanRequest(approval_id=id2, actions=[a2]))

    assert r1.is_idempotent_replay is False
    assert r2.is_idempotent_replay is False
    assert len(registry) == 2


# =============================================================================
# 5. SQL Schema Contract Tests
# =============================================================================

@pytest.fixture
def schema_sql_content() -> str:
    schema_path = Path(__file__).resolve().parents[2] / "cloud" / "db" / "schema.sql"
    assert schema_path.exists(), f"Schema file not found at {schema_path}"
    return schema_path.read_text(encoding="utf-8")


def test_schema_sql_file_exists(schema_sql_content: str):
    """schema.sql exists and is non-empty."""
    assert len(schema_sql_content.strip()) > 0


def test_schema_sql_defines_action_plans_table(schema_sql_content: str):
    """schema.sql defines action_plans table with approval_id primary key."""
    assert "CREATE TABLE IF NOT EXISTS action_plans" in schema_sql_content
    assert "approval_id TEXT PRIMARY KEY" in schema_sql_content
    assert "total_sessions INTEGER NOT NULL CHECK (total_sessions >= 0)" in schema_sql_content
    assert "status TEXT NOT NULL DEFAULT 'EXECUTED'" in schema_sql_content
    assert "CHECK (status IN ('STAGED', 'EXECUTED'))" in schema_sql_content


def test_schema_sql_action_plans_omits_failed_status(schema_sql_content: str):
    """Durable FAILED status is not present in action_plans status constraint."""
    assert "'FAILED'" not in schema_sql_content


def test_schema_sql_defines_scheduled_sessions_table(schema_sql_content: str):
    """schema.sql defines scheduled_sessions table with foreign key to action_plans."""
    assert "CREATE TABLE IF NOT EXISTS scheduled_sessions" in schema_sql_content
    assert "id UUID PRIMARY KEY DEFAULT gen_random_uuid()" in schema_sql_content
    assert "approval_id TEXT NOT NULL" in schema_sql_content
    assert "REFERENCES action_plans(approval_id)" in schema_sql_content
    assert "ON DELETE CASCADE" in schema_sql_content


def test_schema_sql_uses_timestamptz_columns(schema_sql_content: str):
    """schema.sql strictly uses TIMESTAMPTZ for start_time, end_time, and created_at."""
    assert "start_time TIMESTAMPTZ NOT NULL" in schema_sql_content
    assert "end_time TIMESTAMPTZ NOT NULL" in schema_sql_content
    assert "created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()" in schema_sql_content


def test_schema_sql_enforces_positive_duration_and_time_order(schema_sql_content: str):
    """schema.sql enforces duration_mins > 0 and end_time > start_time checks."""
    assert "CHECK (duration_mins > 0)" in schema_sql_content
    assert "CHECK (end_time > start_time)" in schema_sql_content


def test_schema_sql_enforces_notification_status_enum(schema_sql_content: str):
    """schema.sql restricts notification_status to pending, claimed, delivered, failed."""
    assert "notification_status TEXT NOT NULL DEFAULT 'pending'" in schema_sql_content
    for status in ("pending", "claimed", "delivered", "failed"):
        assert f"'{status}'" in schema_sql_content


def test_schema_sql_defines_required_indexes(schema_sql_content: str):
    """schema.sql creates idx_sessions_window, idx_sessions_notification, and idx_sessions_approval_id."""
    assert "CREATE INDEX IF NOT EXISTS idx_sessions_window" in schema_sql_content
    assert "ON scheduled_sessions (start_time, end_time)" in schema_sql_content
    assert "CREATE INDEX IF NOT EXISTS idx_sessions_notification" in schema_sql_content
    assert "ON scheduled_sessions (notification_status, start_time)" in schema_sql_content
    assert "CREATE INDEX IF NOT EXISTS idx_sessions_approval_id" in schema_sql_content
    assert "ON scheduled_sessions (approval_id)" in schema_sql_content


def test_schema_sql_security_boundary_no_credentials_or_ai_fields(schema_sql_content: str):
    """schema.sql contains no AI keys, prompts, responses, or model reasoning columns."""
    forbidden_tokens = ["gemini", "api_key", "prompt", "response", "reasoning", "llm", "secret"]
    lower_sql = schema_sql_content.lower()
    for token in forbidden_tokens:
        assert token not in lower_sql, f"Security violation: found forbidden token '{token}' in schema.sql"


# =============================================================================
# 6. Environment & Offline Isolation Tests
# =============================================================================

def test_offline_execution_no_network_or_env_dependencies(sample_approval_id: str, sample_staged_action: StagedAction, monkeypatch):
    """Commit schemas function completely without external services or environment variables."""
    # Ensure no environment variables are needed
    monkeypatch.delenv("SUPABASE_URL", raising=False)
    monkeypatch.delenv("SUPABASE_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    req = CommitPlanRequest(approval_id=sample_approval_id, actions=[sample_staged_action])
    res = CommitPlanResponse(approval_id=sample_approval_id, sessions_created=1, is_idempotent_replay=False)

    assert req.approval_id == res.approval_id
