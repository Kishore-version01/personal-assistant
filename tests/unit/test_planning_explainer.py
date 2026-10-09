"""Unit tests for Conversational Explainer & Trade-off Reasoner (Phase 2.4)."""

from datetime import datetime, timezone
import json
import pytest

from local.agent.reasoning.explainer import (
    ExplanationError,
    ScheduleExplanation,
    explain_schedule,
)
from local.agent.reasoning.models import ExtractedPlanningIntent
from local.llm.models import (
    LLMProviderError,
    LLMRequest,
    LLMResponse,
)
from shared.schemas.planning import (
    ApprovalStatus,
    ConstraintType,
    PriorityLevel,
    ProposedSession,
    ScheduleConstraint,
    ScheduleGoal,
    ScheduleProposal,
    TimeOfDayPreference,
)


# =============================================================================
# Test Doubles / Fixtures
# =============================================================================

class FakeExplainerProvider:
    """Mock LLMProvider recording requests and returning deterministic responses."""

    def __init__(self, responses: list[str | Exception] | None = None, response_text: str | None = None):
        self.recorded_requests: list[LLMRequest] = []
        if responses is not None:
            self._responses = list(responses)
        elif response_text is not None:
            self._responses = [response_text]
        else:
            self._responses = []

    def generate(self, request: LLMRequest) -> LLMResponse:
        self.recorded_requests.append(request)
        if not self._responses:
            raise RuntimeError("FakeExplainerProvider ran out of mock responses.")
        item = self._responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return LLMResponse(text=item)


@pytest.fixture
def ref_time() -> datetime:
    return datetime(2026, 10, 9, 8, 0, 0, tzinfo=timezone.utc)


@pytest.fixture
def feasible_proposal(ref_time: datetime) -> tuple[ScheduleProposal, ExtractedPlanningIntent]:
    s1 = ProposedSession(
        task_name="Maths",
        start=ref_time,
        end=ref_time + timedelta_mins(120),
        duration_mins=120,
    )
    proposal = ScheduleProposal(
        sessions=[s1],
        allocated_mins=120,
        target_mins=120,
        is_feasible=True,
        warnings=[],
        explanation="",
        status=ApprovalStatus.PENDING_APPROVAL,
    )
    goal = ScheduleGoal(
        task_name="Maths",
        target_duration_mins=120,
        priority=PriorityLevel.HIGH,
        preferred_time_of_day=TimeOfDayPreference.MORNING,
    )
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[])
    return proposal, intent


@pytest.fixture
def infeasible_proposal(ref_time: datetime) -> tuple[ScheduleProposal, ExtractedPlanningIntent]:
    s1 = ProposedSession(
        task_name="Maths",
        start=ref_time,
        end=ref_time + timedelta_mins(120),
        duration_mins=120,
    )
    proposal = ScheduleProposal(
        sessions=[s1],
        allocated_mins=120,
        target_mins=240,
        is_feasible=False,
        warnings=["Could not fully schedule 'Maths'. Shortfall of 120 mins due to 10 PM cutoff."],
        explanation="",
        status=ApprovalStatus.PENDING_APPROVAL,
    )
    goal = ScheduleGoal(
        task_name="Maths",
        target_duration_mins=240,
        priority=PriorityLevel.HIGH,
        preferred_time_of_day=TimeOfDayPreference.EVENING,
    )
    constraint = ScheduleConstraint(
        constraint_type=ConstraintType.CUTOFF_TIME,
        parameters={"cutoff": "22:00"},
    )
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[constraint])
    return proposal, intent


def timedelta_mins(minutes: int):
    from datetime import timedelta
    return timedelta(minutes=minutes)


# =============================================================================
# 1. Feasible Proposals
# =============================================================================

def test_explain_feasible_single_session(feasible_proposal):
    """Feasible plan produces conversational summary and details with empty suggestions."""
    proposal, intent = feasible_proposal
    response_json = json.dumps({
        "summary": "I've scheduled your 2-hour Maths study session for this morning.",
        "details": "Your session runs from 08:00 to 10:00 UTC, meeting your morning preference.",
        "suggestions": [],
    })
    provider = FakeExplainerProvider(response_text=response_json)

    explanation = explain_schedule(proposal, intent, provider)

    assert explanation.is_feasible is True
    assert explanation.shortfall_mins == 0
    assert "2-hour Maths study session" in explanation.summary
    assert "08:00 to 10:00" in explanation.details
    assert explanation.suggestions == []
    assert explanation.is_fallback is False


def test_explain_feasible_multiple_sessions(ref_time: datetime):
    """Multiple sessions across the day are detailed clearly."""
    s1 = ProposedSession(task_name="Maths", start=ref_time, end=ref_time + timedelta_mins(90), duration_mins=90)
    s2 = ProposedSession(task_name="Physics", start=ref_time + timedelta_mins(120), end=ref_time + timedelta_mins(210), duration_mins=90)
    proposal = ScheduleProposal(
        sessions=[s1, s2],
        allocated_mins=180,
        target_mins=180,
        is_feasible=True,
    )
    intent = ExtractedPlanningIntent(
        goals=[
            ScheduleGoal(task_name="Maths", target_duration_mins=90, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY),
            ScheduleGoal(task_name="Physics", target_duration_mins=90, priority=PriorityLevel.MEDIUM, preferred_time_of_day=TimeOfDayPreference.ANY),
        ],
        constraints=[],
    )
    response_json = json.dumps({
        "summary": "Both Maths and Physics are scheduled for 90 minutes each.",
        "details": "Maths is scheduled first from 08:00 to 09:30, followed by Physics from 10:00 to 11:30.",
        "suggestions": [],
    })
    provider = FakeExplainerProvider(response_text=response_json)

    explanation = explain_schedule(proposal, intent, provider)

    assert explanation.is_feasible is True
    assert "Both Maths and Physics" in explanation.summary
    assert len(explanation.suggestions) == 0


def test_explain_feasible_with_warnings(ref_time: datetime):
    """Warnings present on proposal are included in prompt facts."""
    s1 = ProposedSession(task_name="Maths", start=ref_time, end=ref_time + timedelta_mins(60), duration_mins=60)
    proposal = ScheduleProposal(
        sessions=[s1],
        allocated_mins=60,
        target_mins=60,
        is_feasible=True,
        warnings=["Preferred evening availability was insufficient; session was scheduled in morning."],
    )
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.EVENING)],
        constraints=[],
    )
    response_json = json.dumps({
        "summary": "Scheduled 1 hour of Maths.",
        "details": "Note: Maths was scheduled in the morning because evening slots were full.",
        "suggestions": [],
    })
    provider = FakeExplainerProvider(response_text=response_json)

    explanation = explain_schedule(proposal, intent, provider)

    # Verify facts sent to LLM included warning
    prompt_sent = provider.recorded_requests[0].prompt
    assert "Preferred evening availability was insufficient" in prompt_sent
    assert "Note: Maths was scheduled in the morning" in explanation.details


# =============================================================================
# 2. Infeasible Proposals & Shortfall Facts
# =============================================================================

def test_explain_infeasible_shortfall(infeasible_proposal):
    """Infeasible plan communicates requested target, achieved allocation, and shortfall."""
    proposal, intent = infeasible_proposal
    response_json = json.dumps({
        "summary": "You requested 240 minutes, but only 120 minutes could be scheduled.",
        "details": "There is a 120-minute shortfall because sessions could not be placed past the 10 PM cutoff.",
        "suggestions": ["Extend the cutoff time beyond 10 PM", "Reduce the target duration to 120 minutes"],
    })
    provider = FakeExplainerProvider(response_text=response_json)

    explanation = explain_schedule(proposal, intent, provider)

    assert explanation.is_feasible is False
    assert explanation.shortfall_mins == 120
    assert "120-minute shortfall" in explanation.details
    assert len(explanation.suggestions) == 2


def test_explain_facts_include_exact_numerical_values(infeasible_proposal):
    """Deterministic prompt contains authoritative numbers (no AI arithmetic)."""
    proposal, intent = infeasible_proposal
    provider = FakeExplainerProvider(response_text=json.dumps({"summary": "S", "details": "D", "suggestions": []}))

    explain_schedule(proposal, intent, provider)

    prompt = provider.recorded_requests[0].prompt
    assert '"target_mins": 240' in prompt
    assert '"allocated_mins": 120' in prompt
    assert '"shortfall_mins": 120' in prompt
    assert '"is_feasible": false' in prompt


def test_explain_facts_no_hallucinated_evening_sessions(ref_time: datetime):
    """When goal preferred evening but was allocated in morning, prompt facts show actual morning session."""
    morning_session = ProposedSession(
        task_name="Maths",
        start=ref_time,  # 08:00 UTC (morning)
        end=ref_time + timedelta_mins(60),
        duration_mins=60,
    )
    proposal = ScheduleProposal(
        sessions=[morning_session],
        allocated_mins=60,
        target_mins=60,
        is_feasible=True,
        warnings=["Scheduled outside preferred evening window."],
    )
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Maths", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.EVENING)],
        constraints=[],
    )
    provider = FakeExplainerProvider(response_text=json.dumps({"summary": "S", "details": "D", "suggestions": []}))

    explain_schedule(proposal, intent, provider)

    prompt = provider.recorded_requests[0].prompt
    # Facts show 08:00 start, not 18:00
    assert "08:00" in prompt


# =============================================================================
# 3. Trade-off Suggestions
# =============================================================================

def test_explain_suggestions_returned_as_strings(infeasible_proposal):
    """Suggestions are returned as a list of descriptive strings."""
    proposal, intent = infeasible_proposal
    response_json = json.dumps({
        "summary": "Shortfall of 120 mins.",
        "details": "Details here.",
        "suggestions": [
            "Consider extending your cutoff past 10 PM.",
            "Consider reducing Maths target from 4 hours to 2 hours.",
        ],
    })
    provider = FakeExplainerProvider(response_text=response_json)

    explanation = explain_schedule(proposal, intent, provider)

    assert len(explanation.suggestions) == 2
    assert isinstance(explanation.suggestions[0], str)
    assert "cutoff" in explanation.suggestions[0]


def test_explain_suggestions_do_not_modify_proposal(infeasible_proposal):
    """Generating suggestions does not mutate the proposal state."""
    proposal, intent = infeasible_proposal
    initial_allocated = proposal.allocated_mins
    initial_target = proposal.target_mins

    provider = FakeExplainerProvider(response_text=json.dumps({
        "summary": "Shortfall",
        "details": "Details",
        "suggestions": ["Reduce duration"],
    }))
    explain_schedule(proposal, intent, provider)

    assert proposal.allocated_mins == initial_allocated
    assert proposal.target_mins == initial_target
    assert proposal.status == ApprovalStatus.PENDING_APPROVAL


def test_explain_suggestions_do_not_modify_goals_or_constraints(infeasible_proposal):
    """Generating suggestions does not mutate the intent goals or constraints."""
    proposal, intent = infeasible_proposal
    initial_goal_duration = intent.goals[0].target_duration_mins

    provider = FakeExplainerProvider(response_text=json.dumps({
        "summary": "S", "details": "D", "suggestions": ["Adjust cutoff"]
    }))
    explain_schedule(proposal, intent, provider)

    assert intent.goals[0].target_duration_mins == initial_goal_duration


# =============================================================================
# 4. Retries & Error Boundaries
# =============================================================================

def test_explain_retry_on_first_malformed_json_succeeds_on_second(feasible_proposal):
    """Malformed JSON on attempt 1 triggers retry with correction, succeeding on attempt 2."""
    proposal, intent = feasible_proposal
    malformed = "Here is the explanation: {not valid json..."
    valid = json.dumps({
        "summary": "Successfully scheduled Maths.",
        "details": "Session is from 08:00 to 10:00.",
        "suggestions": [],
    })
    provider = FakeExplainerProvider(responses=[malformed, valid])

    explanation = explain_schedule(proposal, intent, provider)

    assert len(provider.recorded_requests) == 2
    assert "Successfully scheduled Maths" in explanation.summary
    assert "previous explanation response failed validation" in provider.recorded_requests[1].prompt


def test_explain_retry_on_first_schema_invalid_output_succeeds_on_second(feasible_proposal):
    """Schema invalid output (missing summary) triggers retry and succeeds on attempt 2."""
    proposal, intent = feasible_proposal
    invalid_schema = json.dumps({"summary": "", "details": "Valid details", "suggestions": []})
    valid = json.dumps({"summary": "Valid summary", "details": "Valid details", "suggestions": []})
    provider = FakeExplainerProvider(responses=[invalid_schema, valid])

    explanation = explain_schedule(proposal, intent, provider)

    assert len(provider.recorded_requests) == 2
    assert explanation.summary == "Valid summary"


def test_explain_retry_exhaustion_triggers_fallback_by_default(feasible_proposal):
    """Two consecutive malformed responses trigger deterministic fallback when allow_fallback=True."""
    proposal, intent = feasible_proposal
    provider = FakeExplainerProvider(responses=["invalid 1", "invalid 2"])

    explanation = explain_schedule(proposal, intent, provider, allow_fallback=True)

    assert explanation.is_fallback is True
    assert "Successfully scheduled all 120 requested minutes" in explanation.summary


def test_explain_retry_exhaustion_raises_explanation_error_when_fallback_disabled(feasible_proposal):
    """Two consecutive malformed responses raise ExplanationError when allow_fallback=False."""
    proposal, intent = feasible_proposal
    provider = FakeExplainerProvider(responses=["invalid 1", "invalid 2"])

    with pytest.raises(ExplanationError, match="Failed to generate schedule explanation after 2 attempts"):
        explain_schedule(proposal, intent, provider, allow_fallback=False)


def test_explain_provider_failure_triggers_fallback_by_default(feasible_proposal):
    """LLMProviderError triggers deterministic fallback explanation by default."""
    proposal, intent = feasible_proposal
    provider = FakeExplainerProvider(responses=[LLMProviderError("Google API 503 Service Unavailable")])

    explanation = explain_schedule(proposal, intent, provider, allow_fallback=True)

    assert explanation.is_fallback is True
    assert "Successfully scheduled" in explanation.summary


def test_explain_provider_failure_raises_llm_provider_error_when_fallback_disabled(feasible_proposal):
    """LLMProviderError is raised directly when allow_fallback=False."""
    proposal, intent = feasible_proposal
    provider = FakeExplainerProvider(responses=[LLMProviderError("Google API 503")])

    with pytest.raises(LLMProviderError, match="Google API 503"):
        explain_schedule(proposal, intent, provider, allow_fallback=False)


# =============================================================================
# 5. Deterministic Fallback Semantics
# =============================================================================

def test_explain_fallback_feasible_summary_and_details(feasible_proposal):
    """Deterministic fallback for feasible proposal produces exact facts."""
    proposal, intent = feasible_proposal
    provider = FakeExplainerProvider(responses=[LLMProviderError("Offline")])

    explanation = explain_schedule(proposal, intent, provider)

    assert explanation.is_fallback is True
    assert explanation.is_feasible is True
    assert explanation.shortfall_mins == 0
    assert "Successfully scheduled all 120 requested minutes across 1 session(s)." in explanation.summary
    assert "Maths: 120 mins" in explanation.details
    assert explanation.suggestions == []


def test_explain_fallback_infeasible_shortfall_and_suggestions(infeasible_proposal):
    """Deterministic fallback for infeasible proposal includes exact shortfall and grounded suggestions."""
    proposal, intent = infeasible_proposal
    provider = FakeExplainerProvider(responses=[LLMProviderError("Offline")])

    explanation = explain_schedule(proposal, intent, provider)

    assert explanation.is_fallback is True
    assert explanation.is_feasible is False
    assert explanation.shortfall_mins == 120
    assert "Could only schedule 120 of 240 requested minutes (120-minute shortfall)." in explanation.summary
    assert "Shortfall: 120 minutes" in explanation.details
    assert any("cutoff" in s.lower() for s in explanation.suggestions)


def test_explain_fallback_infeasible_grounded_in_actual_cutoff_constraint(ref_time: datetime):
    """Infeasible plan with CUTOFF_TIME suggests adjusting cutoff."""
    proposal = ScheduleProposal(sessions=[], allocated_mins=0, target_mins=60, is_feasible=False, warnings=["Exceeds cutoff"])
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Study", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)],
        constraints=[ScheduleConstraint(constraint_type=ConstraintType.CUTOFF_TIME, parameters={"cutoff": "20:00"})],
    )
    provider = FakeExplainerProvider(responses=[LLMProviderError("Offline")])

    explanation = explain_schedule(proposal, intent, provider)

    assert any("cutoff time (20:00)" in s for s in explanation.suggestions)


def test_explain_fallback_infeasible_grounded_in_actual_daily_max_constraint(ref_time: datetime):
    """Infeasible plan with MAX_DAILY_MINS suggests increasing daily limit."""
    proposal = ScheduleProposal(sessions=[], allocated_mins=0, target_mins=180, is_feasible=False, warnings=["Exceeds daily max"])
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Study", target_duration_mins=180, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)],
        constraints=[ScheduleConstraint(constraint_type=ConstraintType.MAX_DAILY_MINS, parameters={"minutes": 60})],
    )
    provider = FakeExplainerProvider(responses=[LLMProviderError("Offline")])

    explanation = explain_schedule(proposal, intent, provider)

    assert any("maximum daily study limit (60 mins)" in s for s in explanation.suggestions)


def test_explain_fallback_infeasible_grounded_in_actual_break_constraint(ref_time: datetime):
    """Infeasible plan with MIN_BREAK_MINS suggests reducing break buffer."""
    proposal = ScheduleProposal(sessions=[], allocated_mins=0, target_mins=120, is_feasible=False, warnings=["Cannot satisfy breaks"])
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Study", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)],
        constraints=[ScheduleConstraint(constraint_type=ConstraintType.MIN_BREAK_MINS, parameters={"minutes": 30})],
    )
    provider = FakeExplainerProvider(responses=[LLMProviderError("Offline")])

    explanation = explain_schedule(proposal, intent, provider)

    assert any("minimum break buffer (30 mins)" in s for s in explanation.suggestions)


def test_explain_fallback_infeasible_grounded_in_actual_deadline_constraint(ref_time: datetime):
    """Infeasible plan with HARD_DEADLINE suggests deadline extension."""
    proposal = ScheduleProposal(sessions=[], allocated_mins=0, target_mins=120, is_feasible=False, warnings=["Deadline passed"])
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Study", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)],
        constraints=[ScheduleConstraint(constraint_type=ConstraintType.HARD_DEADLINE, parameters={"deadline": ref_time})],
    )
    provider = FakeExplainerProvider(responses=[LLMProviderError("Offline")])

    explanation = explain_schedule(proposal, intent, provider)

    assert any("hard deadline" in s for s in explanation.suggestions)


def test_explain_fallback_determinism_identical_runs(infeasible_proposal):
    """Fallback produces strictly identical output across multiple runs."""
    proposal, intent = infeasible_proposal
    provider = FakeExplainerProvider(responses=[LLMProviderError("1"), LLMProviderError("2")])

    res1 = explain_schedule(proposal, intent, provider)
    res2 = explain_schedule(proposal, intent, provider)

    assert res1.model_dump() == res2.model_dump()


# =============================================================================
# 6. Immutability & Approval Boundaries
# =============================================================================

def test_explain_proposal_immutability_frozen(feasible_proposal):
    """ScheduleProposal cannot be mutated by the explainer."""
    proposal, intent = feasible_proposal
    provider = FakeExplainerProvider(response_text=json.dumps({"summary": "S", "details": "D", "suggestions": []}))

    explain_schedule(proposal, intent, provider)

    with pytest.raises(Exception):
        proposal.allocated_mins = 999  # type: ignore


def test_explain_proposal_status_strictly_remains_pending_approval(feasible_proposal):
    """Explainer does not modify proposal status; it remains PENDING_APPROVAL."""
    proposal, intent = feasible_proposal
    provider = FakeExplainerProvider(response_text=json.dumps({"summary": "S", "details": "D", "suggestions": []}))

    explain_schedule(proposal, intent, provider)

    assert proposal.status == ApprovalStatus.PENDING_APPROVAL


def test_explain_explanation_model_frozen():
    """ScheduleExplanation instances are immutable."""
    exp = ScheduleExplanation(
        summary="Summary",
        details="Details",
        suggestions=["S1"],
        is_feasible=True,
        shortfall_mins=0,
    )
    with pytest.raises(Exception):
        exp.summary = "New Summary"  # type: ignore


def test_explain_markdown_fences_stripped_cleanly(feasible_proposal):
    """Markdown code fences (```json ... ```) are stripped cleanly."""
    proposal, intent = feasible_proposal
    raw_markdown = (
        "```json\n"
        '{\n  "summary": "Fenced summary",\n  "details": "Fenced details",\n  "suggestions": []\n}\n'
        "```"
    )
    provider = FakeExplainerProvider(response_text=raw_markdown)

    explanation = explain_schedule(proposal, intent, provider)

    assert explanation.summary == "Fenced summary"
    assert explanation.details == "Fenced details"


def test_explain_empty_sessions_infeasible_proposal(ref_time: datetime):
    """Infeasible proposal with 0 sessions is handled cleanly by explainer."""
    proposal = ScheduleProposal(
        sessions=[],
        allocated_mins=0,
        target_mins=120,
        is_feasible=False,
        warnings=["No available windows."],
    )
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Study", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)],
        constraints=[],
    )
    provider = FakeExplainerProvider(response_text=json.dumps({
        "summary": "Could not schedule sessions.",
        "details": "No available slots were found.",
        "suggestions": ["Extend window"],
    }))

    explanation = explain_schedule(proposal, intent, provider)

    assert explanation.is_feasible is False
    assert explanation.shortfall_mins == 120


# =============================================================================
# 7. Additional Granular Constraint & Multi-Scenario Tests
# =============================================================================

def test_explain_feasible_multiple_goals_different_priorities(ref_time: datetime):
    """Multiple goals with varying priorities are captured in facts and explained."""
    s1 = ProposedSession(task_name="Physics", start=ref_time, end=ref_time + timedelta_mins(60), duration_mins=60)
    s2 = ProposedSession(task_name="Chemistry", start=ref_time + timedelta_mins(90), end=ref_time + timedelta_mins(150), duration_mins=60)
    s3 = ProposedSession(task_name="Biology", start=ref_time + timedelta_mins(180), end=ref_time + timedelta_mins(240), duration_mins=60)

    proposal = ScheduleProposal(
        sessions=[s1, s2, s3],
        allocated_mins=180,
        target_mins=180,
        is_feasible=True,
    )
    intent = ExtractedPlanningIntent(
        goals=[
            ScheduleGoal(task_name="Physics", target_duration_mins=60, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.MORNING),
            ScheduleGoal(task_name="Chemistry", target_duration_mins=60, priority=PriorityLevel.MEDIUM, preferred_time_of_day=TimeOfDayPreference.AFTERNOON),
            ScheduleGoal(task_name="Biology", target_duration_mins=60, priority=PriorityLevel.LOW, preferred_time_of_day=TimeOfDayPreference.ANY),
        ],
        constraints=[],
    )
    provider = FakeExplainerProvider(response_text=json.dumps({
        "summary": "All three study subjects have been scheduled.",
        "details": "Physics (High priority) at 08:00, Chemistry (Medium) at 09:30, and Biology (Low) at 11:00.",
        "suggestions": [],
    }))

    explanation = explain_schedule(proposal, intent, provider)

    prompt = provider.recorded_requests[0].prompt
    assert '"priority": "HIGH"' in prompt
    assert '"priority": "MEDIUM"' in prompt
    assert '"priority": "LOW"' in prompt
    assert explanation.is_feasible is True
    assert "Physics (High priority)" in explanation.details


def test_explain_feasible_afternoon_preference_respected(ref_time: datetime):
    """Session scheduled in afternoon matches preferred afternoon time slot."""
    afternoon_start = ref_time.replace(hour=14, minute=0)
    s1 = ProposedSession(
        task_name="Coding",
        start=afternoon_start,
        end=afternoon_start + timedelta_mins(90),
        duration_mins=90,
    )
    proposal = ScheduleProposal(
        sessions=[s1],
        allocated_mins=90,
        target_mins=90,
        is_feasible=True,
    )
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Coding", target_duration_mins=90, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.AFTERNOON)],
        constraints=[],
    )
    provider = FakeExplainerProvider(response_text=json.dumps({
        "summary": "Coding scheduled for this afternoon.",
        "details": "Your 90-minute session is set from 14:00 to 15:30.",
        "suggestions": [],
    }))

    explanation = explain_schedule(proposal, intent, provider)

    assert "14:00" in provider.recorded_requests[0].prompt
    assert "Coding scheduled for this afternoon" in explanation.summary


def test_explain_infeasible_unavailable_window_constraint(ref_time: datetime):
    """Unavailable window constraint is passed in facts and grounded in fallback suggestions."""
    proposal = ScheduleProposal(
        sessions=[],
        allocated_mins=0,
        target_mins=120,
        is_feasible=False,
        warnings=["Blocked by unavailable window."],
    )
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Guitar", target_duration_mins=120, priority=PriorityLevel.MEDIUM, preferred_time_of_day=TimeOfDayPreference.ANY)],
        constraints=[ScheduleConstraint(
            constraint_type=ConstraintType.UNAVAILABLE_WINDOW,
            parameters={"start": ref_time, "end": ref_time + timedelta_mins(300)},
        )],
    )
    provider = FakeExplainerProvider(responses=[LLMProviderError("Network offline")])

    explanation = explain_schedule(proposal, intent, provider)

    assert explanation.is_fallback is True
    assert any("opening up the blocked unavailable window" in s for s in explanation.suggestions)


def test_explain_infeasible_deadline_limitation(ref_time: datetime):
    """Hard deadline limiting the schedule is clearly presented in details."""
    deadline = ref_time + timedelta_mins(60)
    s1 = ProposedSession(task_name="Exam Prep", start=ref_time, end=deadline, duration_mins=60)
    proposal = ScheduleProposal(
        sessions=[s1],
        allocated_mins=60,
        target_mins=180,
        is_feasible=False,
        warnings=["Hard deadline prevented scheduling remaining 120 minutes."],
    )
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Exam Prep", target_duration_mins=180, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)],
        constraints=[ScheduleConstraint(constraint_type=ConstraintType.HARD_DEADLINE, parameters={"deadline": deadline})],
    )
    provider = FakeExplainerProvider(response_text=json.dumps({
        "summary": "Allocated 60 of 180 requested minutes due to deadline.",
        "details": "Sessions could not be scheduled after the strict deadline at 09:00.",
        "suggestions": ["Request an extension on the hard deadline"],
    }))

    explanation = explain_schedule(proposal, intent, provider)

    assert explanation.is_feasible is False
    assert explanation.shortfall_mins == 120
    assert "strict deadline" in explanation.details
    assert len(explanation.suggestions) == 1


def test_explain_infeasible_daily_maximum_limitation(ref_time: datetime):
    """Daily max limit is verified in LLM facts when proposal is truncated by it."""
    proposal = ScheduleProposal(
        sessions=[ProposedSession(task_name="Workout", start=ref_time, end=ref_time + timedelta_mins(60), duration_mins=60)],
        allocated_mins=60,
        target_mins=120,
        is_feasible=False,
        warnings=["Maximum daily limit of 60 mins reached."],
    )
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Workout", target_duration_mins=120, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)],
        constraints=[ScheduleConstraint(constraint_type=ConstraintType.MAX_DAILY_MINS, parameters={"minutes": 60})],
    )
    provider = FakeExplainerProvider(response_text=json.dumps({
        "summary": "Workout capped at 60 mins due to daily limit.",
        "details": "Only 60 minutes out of 120 could be allocated.",
        "suggestions": ["Increase daily workout limit"],
    }))

    explanation = explain_schedule(proposal, intent, provider)

    assert '"constraint_type": "MAX_DAILY_MINS"' in provider.recorded_requests[0].prompt
    assert explanation.shortfall_mins == 60


def test_explain_infeasible_insufficient_preferred_period(ref_time: datetime):
    """Infeasible fallback suggests relaxing preferred time of day when preference is present."""
    proposal = ScheduleProposal(
        sessions=[],
        allocated_mins=0,
        target_mins=180,
        is_feasible=False,
        warnings=["Evening period too short for 180 mins."],
    )
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Study", target_duration_mins=180, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.EVENING)],
        constraints=[],
    )
    provider = FakeExplainerProvider(responses=[LLMProviderError("Timeout")])

    explanation = explain_schedule(proposal, intent, provider)

    assert any("allowing sessions outside your preferred time of day" in s for s in explanation.suggestions)


def test_explain_multi_day_proposal(ref_time: datetime):
    """Multi-day proposal is formatted properly in deterministic fallback details."""
    from datetime import timedelta
    day2 = ref_time + timedelta(days=1)
    s1 = ProposedSession(task_name="Project", start=ref_time, end=ref_time + timedelta_mins(120), duration_mins=120)
    s2 = ProposedSession(task_name="Project", start=day2, end=day2 + timedelta_mins(120), duration_mins=120)

    proposal = ScheduleProposal(
        sessions=[s1, s2],
        allocated_mins=240,
        target_mins=240,
        is_feasible=True,
    )
    intent = ExtractedPlanningIntent(
        goals=[ScheduleGoal(task_name="Project", target_duration_mins=240, priority=PriorityLevel.HIGH, preferred_time_of_day=TimeOfDayPreference.ANY)],
        constraints=[],
    )
    provider = FakeExplainerProvider(responses=[LLMProviderError("Outage")])

    explanation = explain_schedule(proposal, intent, provider)

    assert "across 2 session(s)" in explanation.summary
    assert "2026-10-09" in explanation.details
    assert "2026-10-10" in explanation.details


def test_explain_proposal_sessions_list_unmodified(feasible_proposal):
    """Ensure proposal.sessions instances, count, and order remain completely unmodified."""
    proposal, intent = feasible_proposal
    original_session_count = len(proposal.sessions)
    original_first_session = proposal.sessions[0]

    provider = FakeExplainerProvider(response_text=json.dumps({"summary": "S", "details": "D", "suggestions": []}))
    explain_schedule(proposal, intent, provider)

    assert len(proposal.sessions) == original_session_count
    assert proposal.sessions[0] == original_first_session
    assert proposal.sessions[0].start == original_first_session.start
    assert proposal.sessions[0].duration_mins == original_first_session.duration_mins


def test_explain_is_fallback_flag_truthfulness(feasible_proposal):
    """Verify is_fallback flag is False on success and True on all fallback branches."""
    proposal, intent = feasible_proposal

    # Successful LLM call
    prov_ok = FakeExplainerProvider(response_text=json.dumps({"summary": "S", "details": "D", "suggestions": []}))
    res_ok = explain_schedule(proposal, intent, prov_ok)
    assert res_ok.is_fallback is False

    # Provider error fallback
    prov_err = FakeExplainerProvider(responses=[LLMProviderError("Unavailable")])
    res_err = explain_schedule(proposal, intent, prov_err)
    assert res_err.is_fallback is True

    # Retry exhaustion fallback
    prov_exhaust = FakeExplainerProvider(responses=["bad1", "bad2"])
    res_exhaust = explain_schedule(proposal, intent, prov_exhaust)
    assert res_exhaust.is_fallback is True


def test_explain_request_parameters_passed_to_provider(feasible_proposal):
    """Initial request uses temperature=0.2, and retry uses temperature=0.0."""
    proposal, intent = feasible_proposal
    provider = FakeExplainerProvider(responses=["bad json", json.dumps({"summary": "S", "details": "D", "suggestions": []})])

    explain_schedule(proposal, intent, provider)

    assert len(provider.recorded_requests) == 2
    assert provider.recorded_requests[0].temperature == 0.2
    assert provider.recorded_requests[1].temperature == 0.0


def test_explain_infeasible_empty_suggestions_from_llm(infeasible_proposal):
    """If LLM returns empty suggestions list for infeasible proposal, it is preserved without error."""
    proposal, intent = infeasible_proposal
    provider = FakeExplainerProvider(response_text=json.dumps({
        "summary": "Shortfall of 120 mins.",
        "details": "No slots found.",
        "suggestions": [],
    }))

    explanation = explain_schedule(proposal, intent, provider)

    assert explanation.is_feasible is False
    assert explanation.suggestions == []

