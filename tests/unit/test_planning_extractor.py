"""Unit tests for AI Goal & Constraint Extractor and LLM Provider Abstraction (Phase 2.2)."""

from datetime import datetime, timezone
import json
import pytest
import httpx

from local.agent.reasoning import (
    ExtractedPlanningIntent,
    PlanningExtractionError,
    extract_planning_intent,
)
from local.llm import (
    GeminiLLMProvider,
    LLMProvider,
    LLMProviderError,
    LLMRequest,
    LLMResponse,
)
from shared.schemas.planning import (
    ConstraintType,
    PriorityLevel,
    ScheduleConstraint,
    ScheduleGoal,
    TimeOfDayPreference,
)


# =============================================================================
# Test Doubles / Fixtures
# =============================================================================

class FakeLLMProvider:
    """Deterministic mock provider simulating LLM generation without network calls."""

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
            raise RuntimeError("FakeLLMProvider ran out of mock responses.")
        item = self._responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return LLMResponse(text=item)


@pytest.fixture
def ref_time() -> datetime:
    """Fixed reference time: Thursday, Oct 8, 2026 at 12:00:00 UTC."""
    return datetime(2026, 10, 8, 12, 0, 0, tzinfo=timezone.utc)


# =============================================================================
# 1. Basic Goal Extraction Semantics
# =============================================================================

def test_extract_single_goal_hours():
    """'Plan 8 hours of Maths this week.' extracts 480 mins with neutral defaults."""
    llm_json = json.dumps({
        "goals": [
            {
                "task_name": "Maths",
                "target_duration_mins": 480,
                "priority": "MEDIUM",
                "preferred_time_of_day": "ANY",
            }
        ],
        "constraints": [],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Plan 8 hours of Maths this week.", provider)

    assert len(intent.goals) == 1
    assert intent.goals[0].task_name == "Maths"
    assert intent.goals[0].target_duration_mins == 480
    assert intent.goals[0].priority == PriorityLevel.MEDIUM
    assert intent.goals[0].preferred_time_of_day == TimeOfDayPreference.ANY
    assert len(intent.constraints) == 0


def test_extract_single_goal_minutes():
    """'Schedule 90 minutes of revision.' converts properly to 90 mins."""
    llm_json = json.dumps({
        "goals": [
            {
                "task_name": "revision",
                "target_duration_mins": 90,
                "priority": "MEDIUM",
                "preferred_time_of_day": "ANY",
            }
        ],
        "constraints": [],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Schedule 90 minutes of revision.", provider)

    assert len(intent.goals) == 1
    assert intent.goals[0].task_name == "revision"
    assert intent.goals[0].target_duration_mins == 90


def test_extract_multiple_goals():
    """'Give Maths 4 hours and Physics 3 hours this week.' extracts two goals."""
    llm_json = json.dumps({
        "goals": [
            {"task_name": "Maths", "target_duration_mins": 240, "priority": "MEDIUM", "preferred_time_of_day": "ANY"},
            {"task_name": "Physics", "target_duration_mins": 180, "priority": "MEDIUM", "preferred_time_of_day": "ANY"},
        ],
        "constraints": [],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Give Maths 4 hours and Physics 3 hours this week.", provider)

    assert len(intent.goals) == 2
    assert intent.goals[0].task_name == "Maths"
    assert intent.goals[0].target_duration_mins == 240
    assert intent.goals[1].task_name == "Physics"
    assert intent.goals[1].target_duration_mins == 180


def test_extract_explicit_priority_high():
    """Explicitly requested high priority is preserved."""
    llm_json = json.dumps({
        "goals": [
            {"task_name": "Exam Prep", "target_duration_mins": 300, "priority": "HIGH", "preferred_time_of_day": "ANY"}
        ],
        "constraints": [],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Priority 1: Exam Prep 5 hours", provider)

    assert intent.goals[0].priority == PriorityLevel.HIGH


def test_extract_explicit_time_preference_evening():
    """'Study Maths in the evening.' extracts EVENING preference."""
    llm_json = json.dumps({
        "goals": [
            {"task_name": "Maths", "target_duration_mins": 120, "priority": "MEDIUM", "preferred_time_of_day": "EVENING"}
        ],
        "constraints": [],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Study Maths in the evening for 2 hours.", provider)

    assert intent.goals[0].preferred_time_of_day == TimeOfDayPreference.EVENING


def test_extract_explicit_time_preference_morning():
    """'Do Physics in the morning.' extracts MORNING preference."""
    llm_json = json.dumps({
        "goals": [
            {"task_name": "Physics", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "MORNING"}
        ],
        "constraints": [],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Do Physics in the morning for 1 hour.", provider)

    assert intent.goals[0].preferred_time_of_day == TimeOfDayPreference.MORNING


# =============================================================================
# 2. Constraint Extraction Semantics
# =============================================================================

def test_extract_constraint_unavailable_window():
    """'Don't schedule anything Friday evening.' extracts UNAVAILABLE_WINDOW."""
    llm_json = json.dumps({
        "goals": [],
        "constraints": [
            {
                "constraint_type": "UNAVAILABLE_WINDOW",
                "parameters": {"day": "Friday", "window": "evening"},
            }
        ],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Don't schedule anything Friday evening.", provider)

    assert len(intent.constraints) == 1
    assert intent.constraints[0].constraint_type == ConstraintType.UNAVAILABLE_WINDOW
    assert intent.constraints[0].parameters["day"] == "Friday"


def test_extract_constraint_hard_deadline():
    """'Maths has to be done before Sunday.' extracts HARD_DEADLINE."""
    llm_json = json.dumps({
        "goals": [],
        "constraints": [
            {
                "constraint_type": "HARD_DEADLINE",
                "parameters": {"deadline": "Sunday", "target_task": "Maths"},
            }
        ],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Maths has to be done before Sunday.", provider)

    assert len(intent.constraints) == 1
    assert intent.constraints[0].constraint_type == ConstraintType.HARD_DEADLINE
    assert intent.constraints[0].parameters["deadline"] == "Sunday"


def test_extract_constraint_max_daily_duration():
    """'Don't make me study more than 2 hours a day.' extracts MAX_DAILY_MINS."""
    llm_json = json.dumps({
        "goals": [],
        "constraints": [
            {
                "constraint_type": "MAX_DAILY_MINS",
                "parameters": {"minutes": 120},
            }
        ],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Don't make me study more than 2 hours a day.", provider)

    assert len(intent.constraints) == 1
    assert intent.constraints[0].constraint_type == ConstraintType.MAX_DAILY_MINS
    assert intent.constraints[0].parameters["minutes"] == 120


def test_extract_constraint_min_break():
    """'Give me at least 15 minutes between sessions.' extracts MIN_BREAK_MINS."""
    llm_json = json.dumps({
        "goals": [],
        "constraints": [
            {
                "constraint_type": "MIN_BREAK_MINS",
                "parameters": {"minutes": 15},
            }
        ],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Give me at least 15 minutes between sessions.", provider)

    assert len(intent.constraints) == 1
    assert intent.constraints[0].constraint_type == ConstraintType.MIN_BREAK_MINS
    assert intent.constraints[0].parameters["minutes"] == 15


def test_extract_constraint_cutoff_time():
    """'Don't schedule anything after 10 PM.' extracts CUTOFF_TIME."""
    llm_json = json.dumps({
        "goals": [],
        "constraints": [
            {
                "constraint_type": "CUTOFF_TIME",
                "parameters": {"cutoff": "22:00"},
            }
        ],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Don't schedule anything after 10 PM.", provider)

    assert len(intent.constraints) == 1
    assert intent.constraints[0].constraint_type == ConstraintType.CUTOFF_TIME
    assert intent.constraints[0].parameters["cutoff"] == "22:00"


def test_extract_multiple_goals_and_constraints_combined():
    """Realistic multi-goal and multi-constraint prompt extracts both cleanly."""
    llm_json = json.dumps({
        "goals": [
            {"task_name": "Maths", "target_duration_mins": 300, "priority": "HIGH", "preferred_time_of_day": "EVENING"},
            {"task_name": "Gym", "target_duration_mins": 180, "priority": "MEDIUM", "preferred_time_of_day": "MORNING"},
        ],
        "constraints": [
            {"constraint_type": "CUTOFF_TIME", "parameters": {"cutoff": "22:00"}},
            {"constraint_type": "MIN_BREAK_MINS", "parameters": {"minutes": 20}},
        ],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    query = (
        "I need 5 hours of Maths in the evening (high priority) and 3 hours of Gym in the morning. "
        "No sessions after 10 PM and keep at least 20 minutes break between sessions."
    )
    intent = extract_planning_intent(query, provider)

    assert len(intent.goals) == 2
    assert len(intent.constraints) == 2
    assert intent.goals[0].task_name == "Maths"
    assert intent.goals[1].task_name == "Gym"
    assert intent.constraints[0].constraint_type == ConstraintType.CUTOFF_TIME
    assert intent.constraints[1].constraint_type == ConstraintType.MIN_BREAK_MINS


# =============================================================================
# 3. Relative Date Resolution with datetime_utils
# =============================================================================

def test_relative_date_resolution_tomorrow(ref_time: datetime):
    """Relative deadline 'tomorrow at 7 PM' is resolved deterministically against ref_time."""
    llm_json = json.dumps({
        "goals": [{"task_name": "Report", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
        "constraints": [
            {
                "constraint_type": "HARD_DEADLINE",
                "parameters": {"deadline": "tomorrow at 7 PM"},
            }
        ],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Finish Report by tomorrow at 7 PM", provider, reference_time=ref_time)

    assert len(intent.constraints) == 1
    assert "resolved_deadline" in intent.constraints[0].parameters
    assert intent.constraints[0].parameters["resolved_deadline"].startswith("2026-10-09T19:00:00")


def test_relative_date_resolution_next_friday(ref_time: datetime):
    """Relative deadline 'next Friday' is resolved deterministically to upcoming Friday."""
    llm_json = json.dumps({
        "goals": [],
        "constraints": [
            {
                "constraint_type": "HARD_DEADLINE",
                "parameters": {"deadline": "next Friday at 8 AM"},
            }
        ],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Due next Friday at 8 AM", provider, reference_time=ref_time)

    assert "resolved_deadline" in intent.constraints[0].parameters
    # ref_time is Thursday Oct 8, 2026 -> upcoming Friday is Oct 9, 2026 at 08:00
    assert "2026-10-09T08:00:00" in intent.constraints[0].parameters["resolved_deadline"]


def test_relative_date_resolution_next_monday(ref_time: datetime):
    """Relative deadline 'next Monday' is resolved deterministically to Oct 12, 2026."""
    llm_json = json.dumps({
        "goals": [],
        "constraints": [
            {
                "constraint_type": "HARD_DEADLINE",
                "parameters": {"deadline": "next Monday at 9 AM"},
            }
        ],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Due next Monday at 9 AM", provider, reference_time=ref_time)

    assert "resolved_deadline" in intent.constraints[0].parameters
    assert "2026-10-12T09:00:00" in intent.constraints[0].parameters["resolved_deadline"]


def test_extract_two_hours_word_duration():
    """'Set aside two hours for the project' maps to 120 mins."""
    llm_json = json.dumps({
        "goals": [{"task_name": "project", "target_duration_mins": 120, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
        "constraints": [],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Set aside two hours for the project", provider)

    assert len(intent.goals) == 1
    assert intent.goals[0].task_name == "project"
    assert intent.goals[0].target_duration_mins == 120


def test_extract_preserves_source_text():
    """ExtractedPlanningIntent preserves the original query string."""
    query = "Plan 3 hours of Physics"
    llm_json = json.dumps({
        "goals": [{"task_name": "Physics", "target_duration_mins": 180, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
        "constraints": [],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent(query, provider)

    assert intent.source_text == query


def test_gemini_provider_reads_from_env_var(monkeypatch):
    """GeminiLLMProvider picks up GEMINI_API_KEY from environment variables."""
    monkeypatch.setenv("GEMINI_API_KEY", "env-api-key-999")
    provider = GeminiLLMProvider()
    assert provider._api_key == "env-api-key-999"


def test_gemini_provider_custom_model_override():
    """Request-level model override takes precedence over default model_name."""
    def mock_handler(request: httpx.Request) -> httpx.Response:
        assert "gemini-2.0-pro" in str(request.url)
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "{}"}]}}]})

    mock_client = httpx.Client(transport=httpx.MockTransport(mock_handler))
    provider = GeminiLLMProvider(api_key="key", model_name="gemini-1.5-flash", http_client=mock_client)

    response = provider.generate(LLMRequest(prompt="Test", model="gemini-2.0-pro"))
    assert response.text == "{}"


def test_unresolved_relative_date_preserves_original_parameters(ref_time: datetime):
    """Unresolvable or custom date strings leave original parameters intact."""
    llm_json = json.dumps({
        "goals": [],
        "constraints": [
            {
                "constraint_type": "HARD_DEADLINE",
                "parameters": {"deadline": "whenever convenient"},
            }
        ],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("Deadline whenever convenient", provider, reference_time=ref_time)

    assert intent.constraints[0].parameters["deadline"] == "whenever convenient"
    assert "resolved_deadline" not in intent.constraints[0].parameters


# =============================================================================
# 4. Neutral Defaults & Missing Information
# =============================================================================

def test_missing_priority_and_time_preference_gets_neutral_defaults():
    """Omitted priority and time-of-day get neutral defaults (MEDIUM, ANY)."""
    llm_json = json.dumps({
        "goals": [
            {"task_name": "Coding", "target_duration_mins": 120}  # priority & time omitted
        ],
        "constraints": [],
    })
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("2 hours of coding", provider)

    assert intent.goals[0].priority == PriorityLevel.MEDIUM
    assert intent.goals[0].preferred_time_of_day == TimeOfDayPreference.ANY


def test_markdown_wrapped_json_handled_cleanly():
    """Model output wrapped in ```json ... ``` markdown fences is parsed correctly."""
    raw = "```json\n{\"goals\": [{\"task_name\": \"Maths\", \"target_duration_mins\": 60, \"priority\": \"MEDIUM\", \"preferred_time_of_day\": \"ANY\"}], \"constraints\": []}\n```"
    provider = FakeLLMProvider(response_text=raw)
    intent = extract_planning_intent("1 hour Maths", provider)

    assert len(intent.goals) == 1
    assert intent.goals[0].task_name == "Maths"


def test_empty_query_returns_empty_intent():
    """Empty query string returns empty intent with zero provider calls."""
    provider = FakeLLMProvider(response_text="{}")
    intent = extract_planning_intent("", provider)

    assert intent.goals == []
    assert intent.constraints == []
    assert len(provider.recorded_requests) == 0


def test_whitespace_query_returns_empty_intent():
    """Whitespace-only query returns empty intent with zero provider calls."""
    provider = FakeLLMProvider(response_text="{}")
    intent = extract_planning_intent("   \t  \n  ", provider)

    assert intent.goals == []
    assert intent.constraints == []
    assert len(provider.recorded_requests) == 0


def test_unclear_query_with_no_planning_returns_empty_intent():
    """Unclear non-planning query returning empty goals/constraints is handled cleanly."""
    llm_json = json.dumps({"goals": [], "constraints": []})
    provider = FakeLLMProvider(response_text=llm_json)
    intent = extract_planning_intent("I don't know what to do today.", provider)

    assert intent.goals == []
    assert intent.constraints == []


# =============================================================================
# 5. Retry Behavior & Error Boundaries
# =============================================================================

def test_retry_on_first_malformed_json_succeeds_on_second():
    """When attempt 1 returns invalid JSON, attempt 2 with correction succeeds."""
    malformed = "Here is your extraction: {invalid json..."
    valid = json.dumps({
        "goals": [{"task_name": "Maths", "target_duration_mins": 120, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
        "constraints": [],
    })
    provider = FakeLLMProvider(responses=[malformed, valid])
    intent = extract_planning_intent("2 hours of Maths", provider)

    assert len(provider.recorded_requests) == 2
    assert len(intent.goals) == 1
    assert intent.goals[0].task_name == "Maths"
    # Verify retry prompt contains correction notice
    assert "previous response failed validation" in provider.recorded_requests[1].prompt


def test_retry_on_first_schema_validation_error_succeeds_on_second():
    """When attempt 1 returns invalid schema values, attempt 2 succeeds."""
    invalid_schema = json.dumps({
        "goals": [{"task_name": "", "target_duration_mins": -50}],  # empty name and negative duration
        "constraints": [],
    })
    valid = json.dumps({
        "goals": [{"task_name": "Maths", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
        "constraints": [],
    })
    provider = FakeLLMProvider(responses=[invalid_schema, valid])
    intent = extract_planning_intent("1 hour Maths", provider)

    assert len(provider.recorded_requests) == 2
    assert len(intent.goals) == 1
    assert intent.goals[0].task_name == "Maths"


def test_retry_exhaustion_raises_planning_extraction_error():
    """Two consecutive malformed responses exhaust retries and raise PlanningExtractionError."""
    malformed1 = "Not JSON attempt 1"
    malformed2 = "Not JSON attempt 2"
    provider = FakeLLMProvider(responses=[malformed1, malformed2])

    with pytest.raises(PlanningExtractionError, match="Failed to extract planning intent after 2 attempts"):
        extract_planning_intent("Plan my study", provider)

    assert len(provider.recorded_requests) == 2


def test_retry_exhaustion_on_persistent_schema_invalid_output():
    """Two consecutive schema-invalid responses raise PlanningExtractionError."""
    invalid1 = json.dumps({"goals": [{"task_name": "", "target_duration_mins": 0}], "constraints": []})
    invalid2 = json.dumps({"goals": [{"task_name": "   ", "target_duration_mins": -10}], "constraints": []})
    provider = FakeLLMProvider(responses=[invalid1, invalid2])

    with pytest.raises(PlanningExtractionError, match="Failed to extract planning intent after 2 attempts"):
        extract_planning_intent("Plan my study", provider)

    assert len(provider.recorded_requests) == 2


def test_provider_outage_raises_llm_provider_error_directly():
    """Provider failure (e.g. network outage) raises LLMProviderError without being masked."""
    provider_error = LLMProviderError("Network connection reset by peer")
    provider = FakeLLMProvider(responses=[provider_error])

    with pytest.raises(LLMProviderError, match="Network connection reset by peer"):
        extract_planning_intent("Plan 4 hours of study", provider)

    assert len(provider.recorded_requests) == 1


# =============================================================================
# 6. ExtractedPlanningIntent Contract Validation
# =============================================================================

def test_extracted_planning_intent_frozen():
    """ExtractedPlanningIntent instances are immutable against modification."""
    goal = ScheduleGoal(
        task_name="Maths",
        target_duration_mins=60,
        priority=PriorityLevel.MEDIUM,
        preferred_time_of_day=TimeOfDayPreference.ANY,
    )
    intent = ExtractedPlanningIntent(goals=[goal], constraints=[], source_text="test")

    with pytest.raises(Exception):
        intent.goals = []  # type: ignore


def test_extracted_planning_intent_contains_no_solver_artifacts():
    """ExtractedPlanningIntent schema forbids sessions, timestamps, or execution artifacts."""
    goal = ScheduleGoal(
        task_name="Maths",
        target_duration_mins=60,
        priority=PriorityLevel.MEDIUM,
        preferred_time_of_day=TimeOfDayPreference.ANY,
    )
    # Extra unexpected fields (e.g. sessions) are rejected by extra='forbid'
    with pytest.raises(Exception):
        ExtractedPlanningIntent(
            goals=[goal],
            constraints=[],
            source_text="test",
            sessions=[],  # type: ignore
        )


# =============================================================================
# 7. GeminiLLMProvider Unit Tests (Offline with Mock HTTP Client)
# =============================================================================

def test_gemini_provider_missing_api_key_raises_error(monkeypatch):
    """GeminiLLMProvider raises LLMProviderError when GEMINI_API_KEY is not set."""
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    provider = GeminiLLMProvider(api_key=None)

    with pytest.raises(LLMProviderError, match="GEMINI_API_KEY is not configured"):
        provider.generate(LLMRequest(prompt="Hello"))


def test_gemini_provider_success_with_mock_client():
    """GeminiLLMProvider formats request and parses successful Gemini response."""
    def mock_handler(request: httpx.Request) -> httpx.Response:
        assert "generateContent" in str(request.url)
        payload = json.loads(request.content)
        assert payload["contents"][0]["parts"][0]["text"] == "Plan 2 hours"
        response_body = {
            "candidates": [
                {
                    "content": {
                        "parts": [{"text": '{"goals": [], "constraints": []}'}]
                    }
                }
            ]
        }
        return httpx.Response(200, json=response_body)

    mock_client = httpx.Client(transport=httpx.MockTransport(mock_handler))
    provider = GeminiLLMProvider(api_key="test-key-12345", http_client=mock_client)

    response = provider.generate(LLMRequest(prompt="Plan 2 hours"))
    assert response.text == '{"goals": [], "constraints": []}'


def test_gemini_provider_http_error_mapped_to_llm_provider_error():
    """Non-200 HTTP responses are converted to LLMProviderError without leaking keys."""
    def mock_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, text="API key not valid")

    mock_client = httpx.Client(transport=httpx.MockTransport(mock_handler))
    provider = GeminiLLMProvider(api_key="test-key-secret", http_client=mock_client)

    with pytest.raises(LLMProviderError, match="HTTP status 403"):
        provider.generate(LLMRequest(prompt="Plan"))


def test_gemini_provider_timeout_mapped_to_llm_provider_error():
    """Timeout exceptions are wrapped into LLMProviderError."""
    def mock_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("Timeout reading from server")

    mock_client = httpx.Client(transport=httpx.MockTransport(mock_handler))
    provider = GeminiLLMProvider(api_key="test-key", http_client=mock_client)

    with pytest.raises(LLMProviderError, match="timed out"):
        provider.generate(LLMRequest(prompt="Plan"))


def test_gemini_provider_empty_candidates_mapped_to_llm_provider_error():
    """Responses with empty candidate list raise LLMProviderError."""
    def mock_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"candidates": []})

    mock_client = httpx.Client(transport=httpx.MockTransport(mock_handler))
    provider = GeminiLLMProvider(api_key="test-key", http_client=mock_client)

    with pytest.raises(LLMProviderError, match="no candidates"):
        provider.generate(LLMRequest(prompt="Plan"))
