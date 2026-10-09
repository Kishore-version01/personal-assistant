"""AI Goal & Constraint Extractor module.

Extracts structured goals and constraints from natural language requests using
an LLMProvider, validates with Pydantic domain models, and performs deterministic
relative-date resolution without generating schedules.
"""

from __future__ import annotations

from datetime import datetime
import json
import logging
import re
from typing import Any

from local.agent.reasoning.models import ExtractedPlanningIntent
from local.llm.models import LLMProviderError, LLMRequest
from local.llm.provider import LLMProvider
from local.math.datetime_utils import parse_target_datetime
from shared.schemas.planning import (
    ConstraintType,
    PriorityLevel,
    ScheduleConstraint,
    ScheduleGoal,
    TimeOfDayPreference,
)

logger = logging.getLogger("local.agent.reasoning.extractor")


class PlanningExtractionError(Exception):
    """Raised when LLM model output cannot be parsed into a valid planning intent."""
    pass


def _strip_markdown_fences(text: str) -> str:
    """Remove markdown code fences (```json ... ```) if present."""
    s = text.strip()
    if s.startswith("```json"):
        s = s[7:]
    elif s.startswith("```"):
        s = s[3:]
    if s.endswith("```"):
        s = s[:-3]
    return s.strip()


def _build_extraction_prompt(query: str, reference_time: datetime | None = None) -> str:
    """Build initial information extraction prompt for the language model."""
    ref_info = ""
    if reference_time:
        ref_info = (
            f"Reference context: current anchor datetime is {reference_time.isoformat()} "
            f"({reference_time.strftime('%A')}). "
            f"Do NOT invent absolute timestamps or sessions. "
        )

    return (
        "You are a strict personal planning information extractor.\n"
        "Your task is to identify and extract ONLY the goals, durations, constraints, "
        "and preferences explicitly stated or unambiguously implied in the user request.\n\n"
        "CRITICAL RULES:\n"
        "1. Extract ONLY what is explicitly mentioned. Do NOT invent times, dates, deadlines, "
        "durations, priorities, or constraints.\n"
        "2. Do NOT allocate sessions, solve schedules, or pick start/end times.\n"
        "3. Convert all task durations to strict integer minutes (e.g., '8 hours' -> 480, "
        "'90 mins' -> 90, 'two hours' -> 120).\n"
        "4. Neutral defaults when not explicitly specified by user:\n"
        "   - priority: 'MEDIUM'\n"
        "   - preferred_time_of_day: 'ANY'\n"
        "5. Supported constraint types:\n"
        "   - UNAVAILABLE_WINDOW (e.g. {'window': 'Friday evening'} or {'start': '18:00', 'end': '21:00'})\n"
        "   - HARD_DEADLINE (e.g. {'deadline': 'Friday', 'target_task': 'Maths'})\n"
        "   - MAX_DAILY_MINS (e.g. {'minutes': 120})\n"
        "   - MIN_BREAK_MINS (e.g. {'minutes': 15})\n"
        "   - CUTOFF_TIME (e.g. {'cutoff': '22:00'})\n"
        f"{ref_info}\n"
        "Return ONLY a valid JSON object matching the following structure with NO markdown fences, "
        "no explanation, and no surrounding text:\n"
        "{\n"
        '  "goals": [\n'
        "    {\n"
        '      "task_name": "string",\n'
        '      "target_duration_mins": integer,\n'
        '      "priority": "HIGH" | "MEDIUM" | "LOW",\n'
        '      "preferred_time_of_day": "MORNING" | "AFTERNOON" | "EVENING" | "ANY"\n'
        "    }\n"
        "  ],\n"
        '  "constraints": [\n'
        "    {\n"
        '      "constraint_type": "UNAVAILABLE_WINDOW" | "HARD_DEADLINE" | "MAX_DAILY_MINS" | "MIN_BREAK_MINS" | "CUTOFF_TIME",\n'
        '      "parameters": { ... }\n'
        "    }\n"
        "  ]\n"
        "}\n\n"
        f"User request: {query}"
    )


def _build_correction_prompt(query: str, error_message: str) -> str:
    """Build retry correction prompt following an initial malformed response."""
    return (
        f"Your previous response failed validation with the following error:\n{error_message}\n\n"
        "Please re-extract goals and constraints from the user request and return ONLY a valid "
        "JSON object strictly adhering to the schema (no markdown, no quotes outside JSON, "
        "no commentary):\n"
        "{\n"
        '  "goals": [{"task_name": "...", "target_duration_mins": <int>, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],\n'
        '  "constraints": [{"constraint_type": "...", "parameters": {...}}]\n'
        "}\n\n"
        f"User request: {query}"
    )


def _resolve_relative_constraints(
    constraints: list[ScheduleConstraint],
    reference_time: datetime | None,
) -> list[ScheduleConstraint]:
    """Deterministically resolve relative date expressions in constraint parameters."""
    if not reference_time:
        return constraints

    resolved_list: list[ScheduleConstraint] = []
    for c in constraints:
        params = dict(c.parameters)
        # Check for semantic date expressions in parameters
        for key in ("deadline", "by", "until", "target_date"):
            val = params.get(key)
            if isinstance(val, str) and val.strip():
                resolved_dt = parse_target_datetime(val, reference_time)
                if resolved_dt:
                    params[f"resolved_{key}"] = resolved_dt.isoformat()

        resolved_list.append(
            ScheduleConstraint(
                constraint_type=c.constraint_type,
                parameters=params,
            )
        )
    return resolved_list


def _parse_and_validate_intent(
    raw_text: str,
    query: str,
    reference_time: datetime | None = None,
) -> ExtractedPlanningIntent:
    """Parse raw LLM output into validated ExtractedPlanningIntent."""
    cleaned = _strip_markdown_fences(raw_text)
    data = json.loads(cleaned)

    if not isinstance(data, dict):
        raise ValueError("Model output root must be a JSON object dictionary.")

    raw_goals = data.get("goals", [])
    if not isinstance(raw_goals, list):
        raise ValueError("'goals' field must be a list.")

    raw_constraints = data.get("constraints", [])
    if not isinstance(raw_constraints, list):
        raise ValueError("'constraints' field must be a list.")

    validated_goals: list[ScheduleGoal] = []
    for g in raw_goals:
        if not isinstance(g, dict):
            raise ValueError("Each goal must be a dictionary object.")
        # Apply neutral application-level defaults if missing
        goal_dict = dict(g)
        if "priority" not in goal_dict or goal_dict["priority"] is None:
            goal_dict["priority"] = PriorityLevel.MEDIUM
        if "preferred_time_of_day" not in goal_dict or goal_dict["preferred_time_of_day"] is None:
            goal_dict["preferred_time_of_day"] = TimeOfDayPreference.ANY

        validated_goals.append(ScheduleGoal.model_validate(goal_dict))

    validated_constraints: list[ScheduleConstraint] = []
    for c in raw_constraints:
        if not isinstance(c, dict):
            raise ValueError("Each constraint must be a dictionary object.")
        validated_constraints.append(ScheduleConstraint.model_validate(c))

    # Resolve relative dates deterministically using local datetime mathematics
    resolved_constraints = _resolve_relative_constraints(validated_constraints, reference_time)

    return ExtractedPlanningIntent(
        goals=validated_goals,
        constraints=resolved_constraints,
        source_text=query,
    )


def extract_planning_intent(
    query: str,
    provider: LLMProvider,
    reference_time: datetime | None = None,
) -> ExtractedPlanningIntent:
    """Extract planning goals and constraints from user query using LLMProvider.

    Args:
        query: User input string.
        provider: Provider implementing LLMProvider protocol.
        reference_time: Reference anchor timestamp for relative date resolution.

    Returns:
        ExtractedPlanningIntent containing validated goals and constraints.

    Raises:
        PlanningExtractionError: If model output cannot be parsed/validated after retries.
        LLMProviderError: If the underlying LLM provider fails or experiences an outage.
    """
    if query is None or not isinstance(query, str) or not query.strip():
        return ExtractedPlanningIntent(goals=[], constraints=[], source_text=query or "")

    # Attempt 1: Standard extraction
    prompt = _build_extraction_prompt(query, reference_time)
    response = provider.generate(LLMRequest(prompt=prompt, temperature=0.1))

    last_error: str = ""
    try:
        return _parse_and_validate_intent(response.text, query, reference_time)
    except (json.JSONDecodeError, ValueError, Exception) as e:
        last_error = f"{type(e).__name__}: {e}"
        logger.warning(f"Initial planning extraction failed ({last_error}). Retrying with correction.")

    # Attempt 2: Retry with correction instruction
    correction_prompt = _build_correction_prompt(query, last_error)
    retry_response = provider.generate(LLMRequest(prompt=correction_prompt, temperature=0.0))

    try:
        return _parse_and_validate_intent(retry_response.text, query, reference_time)
    except Exception as e:
        raise PlanningExtractionError(
            f"Failed to extract planning intent after 2 attempts. Last error: {e}"
        ) from e
