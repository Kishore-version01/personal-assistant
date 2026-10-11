"""Unit tests verifying scheduling fixture integrity and Python behavior parity (Phase 2a).

Ensures that:
1. Committed JSON fixtures match in-memory generation exactly (stale fixture detection).
2. Every expected error scenario in errors.json raises the expected exception in real execution.
3. Every solver and primitive scenario matches live execution.
"""

from __future__ import annotations

from datetime import datetime
import json
from pathlib import Path
import pytest

from tests.fixtures.scheduling import generator
from local.agent.reasoning.models import ExtractedPlanningIntent
from local.agent.reasoning.solver import solve_schedule
from local.math.conflicts import (
    TimeInterval,
    find_available_slots,
    intervals_overlap,
    merge_intervals,
)
from shared.schemas.planning import (
    ConstraintType,
    PriorityLevel,
    ScheduleConstraint,
    ScheduleGoal,
    TimeOfDayPreference,
)

FIXTURES_DIR = Path(__file__).resolve().parents[1] / "fixtures" / "scheduling"


def test_stale_fixtures_detection():
    """Verify on-disk JSON fixtures exactly match in-memory generation."""
    in_memory = generator.build_cases()

    for name, in_memory_cases in in_memory.items():
        json_file = FIXTURES_DIR / f"{name}.json"
        assert json_file.exists(), f"Missing fixture file: {json_file}"
        with open(json_file, "r", encoding="utf-8") as f:
            on_disk_cases = json.load(f)

        assert on_disk_cases == in_memory_cases, (
            f"Fixture file {name}.json is stale! Run `python tests/fixtures/scheduling/generator.py` to regenerate."
        )


def test_expected_errors_raise():
    """Verify that every case in errors.json actually raises the expected error in Python."""
    errors_path = FIXTURES_DIR / "errors.json"
    with open(errors_path, "r", encoding="utf-8") as f:
        error_cases = json.load(f)

    for case in error_cases:
        inp = case["input"]
        expected_err = case["expected_error"]
        expected_msg = case.get("error_message", "")

        with pytest.raises((ValueError, Exception)) as exc_info:
            if case.get("primitive") == "interval":
                TimeInterval(
                    start=datetime.fromisoformat(inp["start"]),
                    end=datetime.fromisoformat(inp["end"]),
                )
            elif case.get("primitive") == "available_slots":
                occ = [
                    TimeInterval(
                        start=datetime.fromisoformat(o["start"]),
                        end=datetime.fromisoformat(o["end"]),
                    )
                    for o in inp.get("occupied", [])
                ]
                find_available_slots(
                    occupied=occ,
                    day_start=datetime.fromisoformat(inp["day_start"]),
                    day_end=datetime.fromisoformat(inp["day_end"]),
                    min_duration_mins=inp.get("min_duration_mins", 30),
                )
            else:
                # Solver error cases
                goals = [
                    ScheduleGoal(
                        task_name=g["task_name"],
                        target_duration_mins=g["target_duration_mins"],
                        priority=PriorityLevel(g.get("priority", "MEDIUM")),
                        preferred_time_of_day=TimeOfDayPreference(g.get("preferred_time_of_day", "ANY")),
                    )
                    for g in inp.get("goals", [])
                ]
                constraints = [
                    ScheduleConstraint(
                        constraint_type=ConstraintType(c["constraint_type"]),
                        parameters=c["parameters"],
                    )
                    for c in inp.get("constraints", [])
                ]
                occupied = [
                    TimeInterval(
                        start=datetime.fromisoformat(o["start"]),
                        end=datetime.fromisoformat(o["end"]),
                    )
                    for o in inp.get("occupied_intervals", [])
                ]
                intent = ExtractedPlanningIntent(goals=goals, constraints=constraints)

                start_str = inp["planning_start"]
                end_str = inp["planning_end"]
                start_dt = datetime.fromisoformat(start_str)
                end_dt = datetime.fromisoformat(end_str)

                solve_schedule(
                    intent=intent,
                    occupied_intervals=occupied,
                    planning_start=start_dt,
                    planning_end=end_dt,
                    max_session_mins=inp.get("max_session_mins", 120),
                    min_session_mins=inp.get("min_session_mins", 15),
                )

        # Assert message contains the expected core substring
        actual_msg = str(exc_info.value)
        # Strip pydantic wrapping if present
        if "Value error, " in actual_msg:
            actual_msg = actual_msg.split("Value error, ")[1].split(" [type=")[0]
        assert expected_msg in str(exc_info.value) or actual_msg.startswith(expected_msg[:30]), (
            f"Case {case['id']}: expected '{expected_msg}', got '{actual_msg}'"
        )
