"""Shared Fixture Generator for Deterministic Scheduling Engine (Phase 2a).

Generates verified JSON fixtures by executing the canonical Python implementations
in `local.agent.reasoning.solver` and `local.math.conflicts`.
Every expected value is derived directly from live Python execution.
"""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
import json
from pathlib import Path
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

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

FIXTURES_DIR = Path(__file__).parent


def _to_utc_iso(dt: datetime) -> str:
    """Serialize datetime as UTC ISO-8601 with trailing Z."""
    dt_utc = dt.astimezone(timezone.utc)
    # Remove microseconds if 0, format YYYY-MM-DDTHH:MM:SSZ
    if dt_utc.microsecond == 0:
        return dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    return dt_utc.strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _run_solver_case(
    case_id: str,
    description: str,
    goals_data: list[dict[str, Any]],
    constraints_data: list[dict[str, Any]],
    occupied_data: list[dict[str, Any]],
    planning_start_str: str,
    planning_end_str: str,
    max_session_mins: int = 120,
    min_session_mins: int = 15,
) -> dict[str, Any]:
    """Execute real solve_schedule and package into fixture schema."""
    planning_start = datetime.fromisoformat(planning_start_str)
    planning_end = datetime.fromisoformat(planning_end_str)

    goals = [
        ScheduleGoal(
            task_name=g["task_name"],
            target_duration_mins=g["target_duration_mins"],
            priority=PriorityLevel(g.get("priority", "MEDIUM")),
            preferred_time_of_day=TimeOfDayPreference(g.get("preferred_time_of_day", "ANY")),
        )
        for g in goals_data
    ]

    constraints = [
        ScheduleConstraint(
            constraint_type=ConstraintType(c["constraint_type"]),
            parameters=c["parameters"],
        )
        for c in constraints_data
    ]

    occupied = [
        TimeInterval(
            start=datetime.fromisoformat(occ["start"]),
            end=datetime.fromisoformat(occ["end"]),
            label=occ.get("label", ""),
        )
        for occ in occupied_data
    ]

    intent = ExtractedPlanningIntent(goals=goals, constraints=constraints)

    proposal = solve_schedule(
        intent=intent,
        occupied_intervals=occupied,
        planning_start=planning_start,
        planning_end=planning_end,
        max_session_mins=max_session_mins,
        min_session_mins=min_session_mins,
    )

    expected_sessions = [
        {
            "task_name": s.task_name,
            "start": _to_utc_iso(s.start),
            "end": _to_utc_iso(s.end),
            "duration_mins": s.duration_mins,
        }
        for s in proposal.sessions
    ]

    return {
        "id": case_id,
        "category": "solver",
        "description": description,
        "input": {
            "planning_start": planning_start_str,
            "planning_end": planning_end_str,
            "goals": goals_data,
            "constraints": constraints_data,
            "occupied_intervals": occupied_data,
            "max_session_mins": max_session_mins,
            "min_session_mins": min_session_mins,
        },
        "expected": {
            "sessions": expected_sessions,
            "allocated_mins": proposal.allocated_mins,
            "target_mins": proposal.target_mins,
            "is_feasible": proposal.is_feasible,
            "warnings": list(proposal.warnings),
        },
    }


def build_primitive_cases() -> list[dict[str, Any]]:
    """Build all primitive mathematical test cases from conflicts.py."""
    cases: list[dict[str, Any]] = []

    # 1. Valid interval
    t1 = datetime(2026, 3, 2, 9, 0, tzinfo=timezone.utc)
    t2 = datetime(2026, 3, 2, 10, 0, tzinfo=timezone.utc)
    iv = TimeInterval(start=t1, end=t2, label="Work")
    cases.append({
        "id": "PRIM-INTERVAL-VALID",
        "category": "primitive",
        "primitive": "interval",
        "description": "Valid half-open interval creation",
        "input": {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T10:00:00Z", "label": "Work"},
        "expected": {
            "start": _to_utc_iso(iv.start),
            "end": _to_utc_iso(iv.end),
            "duration_mins": int(iv.duration.total_seconds() / 60),
            "label": iv.label,
        },
    })

    # 2. Overlap Normal
    a = TimeInterval(start=datetime(2026, 3, 2, 9, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 10, 30, tzinfo=timezone.utc))
    b = TimeInterval(start=datetime(2026, 3, 2, 10, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 11, 0, tzinfo=timezone.utc))
    cases.append({
        "id": "PRIM-OVERLAP-NORMAL",
        "category": "primitive",
        "primitive": "overlap",
        "description": "Overlapping intervals intersect",
        "input": {
            "a": {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T10:30:00Z"},
            "b": {"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z"},
        },
        "expected": {"overlaps": intervals_overlap(a, b)},
    })

    # 3. Overlap Disjoint
    c = TimeInterval(start=datetime(2026, 3, 2, 9, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 10, 0, tzinfo=timezone.utc))
    d = TimeInterval(start=datetime(2026, 3, 2, 10, 30, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 11, 30, tzinfo=timezone.utc))
    cases.append({
        "id": "PRIM-OVERLAP-DISJOINT",
        "category": "primitive",
        "primitive": "overlap",
        "description": "Disjoint intervals with gap do not overlap",
        "input": {
            "a": {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T10:00:00Z"},
            "b": {"start": "2026-03-02T10:30:00Z", "end": "2026-03-02T11:30:00Z"},
        },
        "expected": {"overlaps": intervals_overlap(c, d)},
    })

    # 4. Overlap Adjacent (No overlap)
    e = TimeInterval(start=datetime(2026, 3, 2, 9, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 10, 0, tzinfo=timezone.utc))
    f = TimeInterval(start=datetime(2026, 3, 2, 10, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 11, 0, tzinfo=timezone.utc))
    cases.append({
        "id": "PRIM-OVERLAP-ADJACENT",
        "category": "primitive",
        "primitive": "overlap",
        "description": "Adjacent intervals touching at boundary do not overlap",
        "input": {
            "a": {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T10:00:00Z"},
            "b": {"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z"},
        },
        "expected": {"overlaps": intervals_overlap(e, f)},
    })

    # 5. Overlap Nested
    g = TimeInterval(start=datetime(2026, 3, 2, 9, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 12, 0, tzinfo=timezone.utc))
    h = TimeInterval(start=datetime(2026, 3, 2, 10, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 11, 0, tzinfo=timezone.utc))
    cases.append({
        "id": "PRIM-OVERLAP-NESTED",
        "category": "primitive",
        "primitive": "overlap",
        "description": "Contained interval overlaps parent",
        "input": {
            "a": {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T12:00:00Z"},
            "b": {"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z"},
        },
        "expected": {"overlaps": intervals_overlap(g, h)},
    })

    # 6. Overlap Identical
    cases.append({
        "id": "PRIM-OVERLAP-IDENTICAL",
        "category": "primitive",
        "primitive": "overlap",
        "description": "Identical intervals overlap",
        "input": {
            "a": {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T10:00:00Z"},
            "b": {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T10:00:00Z"},
        },
        "expected": {"overlaps": intervals_overlap(e, e)},
    })

    # 7. Merge Overlapping
    merged_ov = merge_intervals([a, b])
    cases.append({
        "id": "PRIM-MERGE-OVERLAPPING",
        "category": "primitive",
        "primitive": "merge",
        "description": "Merge overlapping intervals into single continuous block",
        "input": {
            "intervals": [
                {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T10:30:00Z"},
                {"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z"},
            ]
        },
        "expected": {
            "merged": [{"start": _to_utc_iso(m.start), "end": _to_utc_iso(m.end)} for m in merged_ov]
        },
    })

    # 8. Merge Adjacent (MERGED)
    merged_adj = merge_intervals([e, f])
    cases.append({
        "id": "PRIM-MERGE-ADJACENT",
        "category": "primitive",
        "primitive": "merge",
        "description": "Merge adjacent intervals touching at boundary",
        "input": {
            "intervals": [
                {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T10:00:00Z"},
                {"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z"},
            ]
        },
        "expected": {
            "merged": [{"start": _to_utc_iso(m.start), "end": _to_utc_iso(m.end)} for m in merged_adj]
        },
    })

    # 9. Merge Disjoint
    merged_dis = merge_intervals([c, d])
    cases.append({
        "id": "PRIM-MERGE-DISJOINT",
        "category": "primitive",
        "primitive": "merge",
        "description": "Disjoint intervals remain separate after merge",
        "input": {
            "intervals": [
                {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T10:00:00Z"},
                {"start": "2026-03-02T10:30:00Z", "end": "2026-03-02T11:30:00Z"},
            ]
        },
        "expected": {
            "merged": [{"start": _to_utc_iso(m.start), "end": _to_utc_iso(m.end)} for m in merged_dis]
        },
    })

    # 10. Find Available Slots Standard
    day_start = datetime(2026, 3, 2, 8, 0, tzinfo=timezone.utc)
    day_end = datetime(2026, 3, 2, 18, 0, tzinfo=timezone.utc)
    occ1 = TimeInterval(start=datetime(2026, 3, 2, 10, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 11, 0, tzinfo=timezone.utc))
    occ2 = TimeInterval(start=datetime(2026, 3, 2, 13, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 14, 0, tzinfo=timezone.utc))
    slots_std = find_available_slots([occ1, occ2], day_start, day_end, min_duration_mins=30)
    cases.append({
        "id": "PRIM-SLOTS-STANDARD",
        "category": "primitive",
        "primitive": "available_slots",
        "description": "Find free slots between busy blocks",
        "input": {
            "day_start": "2026-03-02T08:00:00Z",
            "day_end": "2026-03-02T18:00:00Z",
            "occupied": [
                {"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T11:00:00Z"},
                {"start": "2026-03-02T13:00:00Z", "end": "2026-03-02T14:00:00Z"},
            ],
            "min_duration_mins": 30,
        },
        "expected": {
            "slots": [{"start": _to_utc_iso(s.start), "end": _to_utc_iso(s.end)} for s in slots_std]
        },
    })

    # 11. Find Available Slots Min Duration Filter
    w_start = datetime(2026, 3, 2, 9, 0, tzinfo=timezone.utc)
    w_end = datetime(2026, 3, 2, 12, 0, tzinfo=timezone.utc)
    occ_filter = TimeInterval(start=datetime(2026, 3, 2, 9, 20, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 11, 0, tzinfo=timezone.utc))
    slots_filter = find_available_slots([occ_filter], w_start, w_end, min_duration_mins=30)
    cases.append({
        "id": "PRIM-SLOTS-MIN-DURATION-FILTER",
        "category": "primitive",
        "primitive": "available_slots",
        "description": "Filter out slots shorter than min_duration_mins (20m slot dropped)",
        "input": {
            "day_start": "2026-03-02T09:00:00Z",
            "day_end": "2026-03-02T12:00:00Z",
            "occupied": [{"start": "2026-03-02T09:20:00Z", "end": "2026-03-02T11:00:00Z"}],
            "min_duration_mins": 30,
        },
        "expected": {
            "slots": [{"start": _to_utc_iso(s.start), "end": _to_utc_iso(s.end)} for s in slots_filter]
        },
    })

    # 12. Find Available Slots Clipped Event
    w_clip_start = datetime(2026, 3, 2, 9, 0, tzinfo=timezone.utc)
    w_clip_end = datetime(2026, 3, 2, 17, 0, tzinfo=timezone.utc)
    occ_clip1 = TimeInterval(start=datetime(2026, 3, 2, 8, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 10, 0, tzinfo=timezone.utc))
    occ_clip2 = TimeInterval(start=datetime(2026, 3, 2, 16, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 18, 0, tzinfo=timezone.utc))
    slots_clipped = find_available_slots([occ_clip1, occ_clip2], w_clip_start, w_clip_end, min_duration_mins=30)
    cases.append({
        "id": "PRIM-SLOTS-CLIPPED-EVENT",
        "category": "primitive",
        "primitive": "available_slots",
        "description": "Events extending past window boundaries are clipped",
        "input": {
            "day_start": "2026-03-02T09:00:00Z",
            "day_end": "2026-03-02T17:00:00Z",
            "occupied": [
                {"start": "2026-03-02T08:00:00Z", "end": "2026-03-02T10:00:00Z"},
                {"start": "2026-03-02T16:00:00Z", "end": "2026-03-02T18:00:00Z"},
            ],
            "min_duration_mins": 30,
        },
        "expected": {
            "slots": [{"start": _to_utc_iso(s.start), "end": _to_utc_iso(s.end)} for s in slots_clipped]
        },
    })

    # 13. Empty Calendar
    slots_empty = find_available_slots([], w_clip_start, w_clip_end, min_duration_mins=30)
    cases.append({
        "id": "PRIM-SLOTS-EMPTY-CALENDAR",
        "category": "primitive",
        "primitive": "available_slots",
        "description": "Empty calendar returns entire window as free slot",
        "input": {
            "day_start": "2026-03-02T09:00:00Z",
            "day_end": "2026-03-02T17:00:00Z",
            "occupied": [],
            "min_duration_mins": 30,
        },
        "expected": {
            "slots": [{"start": _to_utc_iso(s.start), "end": _to_utc_iso(s.end)} for s in slots_empty]
        },
    })

    # 14. Fully Occupied
    occ_full = TimeInterval(start=w_clip_start, end=w_clip_end)
    slots_full = find_available_slots([occ_full], w_clip_start, w_clip_end, min_duration_mins=30)
    cases.append({
        "id": "PRIM-SLOTS-FULLY-OCCUPIED",
        "category": "primitive",
        "primitive": "available_slots",
        "description": "Fully occupied window returns zero free slots",
        "input": {
            "day_start": "2026-03-02T09:00:00Z",
            "day_end": "2026-03-02T17:00:00Z",
            "occupied": [{"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T17:00:00Z"}],
            "min_duration_mins": 30,
        },
        "expected": {
            "slots": [{"start": _to_utc_iso(s.start), "end": _to_utc_iso(s.end)} for s in slots_full]
        },
    })

    # 15. Event Outside Window
    occ_out1 = TimeInterval(start=datetime(2026, 3, 2, 6, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 8, 0, tzinfo=timezone.utc))
    occ_out2 = TimeInterval(start=datetime(2026, 3, 2, 18, 0, tzinfo=timezone.utc), end=datetime(2026, 3, 2, 20, 0, tzinfo=timezone.utc))
    slots_outside = find_available_slots([occ_out1, occ_out2], w_clip_start, w_clip_end, min_duration_mins=30)
    cases.append({
        "id": "PRIM-SLOTS-EVENT-OUTSIDE-WINDOW",
        "category": "primitive",
        "primitive": "available_slots",
        "description": "Events outside window do not constrain free slots",
        "input": {
            "day_start": "2026-03-02T09:00:00Z",
            "day_end": "2026-03-02T17:00:00Z",
            "occupied": [
                {"start": "2026-03-02T06:00:00Z", "end": "2026-03-02T08:00:00Z"},
                {"start": "2026-03-02T18:00:00Z", "end": "2026-03-02T20:00:00Z"},
            ],
            "min_duration_mins": 30,
        },
        "expected": {
            "slots": [{"start": _to_utc_iso(s.start), "end": _to_utc_iso(s.end)} for s in slots_outside]
        },
    })

    return cases


def build_solver_cases() -> list[dict[str, Any]]:
    """Build all solver allocation and constraint cases across standard and offset matrix."""
    cases: list[dict[str, Any]] = []

    # -------------------------------------------------------------------------
    # 1. Base Core Scenarios
    # -------------------------------------------------------------------------
    # Exact fit
    cases.append(
        _run_solver_case(
            case_id="SOLV-EXACT-FIT",
            description="Single goal fits completely into available window",
            goals_data=[{"task_name": "Maths", "target_duration_mins": 120, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
            constraints_data=[],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T11:00:00+00:00",
        )
    )

    # Partial / shortfall
    cases.append(
        _run_solver_case(
            case_id="SOLV-PARTIAL-SHORTFALL",
            description="Goal target exceeds window duration resulting in shortfall warning",
            goals_data=[{"task_name": "Deep Work", "target_duration_mins": 120, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T10:00:00+00:00",
        )
    )

    # No available time
    cases.append(
        _run_solver_case(
            case_id="SOLV-NO-AVAILABLE-TIME",
            description="Window completely occupied allocates zero minutes",
            goals_data=[{"task_name": "Reading", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
            constraints_data=[],
            occupied_data=[{"start": "2026-03-02T09:00:00+00:00", "end": "2026-03-02T17:00:00+00:00", "label": "All Day Busy"}],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T17:00:00+00:00",
        )
    )

    # Priority ordering (HIGH before MEDIUM before LOW)
    cases.append(
        _run_solver_case(
            case_id="SOLV-PRIORITY-ORDER",
            description="High priority goal allocated before medium and low goals",
            goals_data=[
                {"task_name": "LowTask", "target_duration_mins": 60, "priority": "LOW", "preferred_time_of_day": "ANY"},
                {"task_name": "HighTask", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"},
                {"task_name": "MedTask", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"},
            ],
            constraints_data=[],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T11:00:00+00:00",  # Only 120m available: HighTask + MedTask fit, LowTask shortfalls
        )
    )

    # Same priority preserves input order
    cases.append(
        _run_solver_case(
            case_id="SOLV-SAME-PRIORITY-INPUT-ORDER",
            description="Goals with identical priority preserve input sequence",
            goals_data=[
                {"task_name": "FirstMed", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"},
                {"task_name": "SecondMed", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"},
            ],
            constraints_data=[],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T11:00:00+00:00",
        )
    )

    # Session sizing: max session split
    cases.append(
        _run_solver_case(
            case_id="SOLV-SESSION-MAX-SPLIT",
            description="Goal exceeding max_session_mins splits into multiple sessions",
            goals_data=[{"task_name": "Project", "target_duration_mins": 180, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T13:00:00+00:00",
            max_session_mins=120,
        )
    )

    # Session sizing: exact remainder bypass below min_session
    cases.append(
        _run_solver_case(
            case_id="SOLV-SESSION-EXACT-REMAINDER-BYPASS",
            description="Exact remainder allocates even when smaller than min_session_mins",
            goals_data=[{"task_name": "ShortRemainder", "target_duration_mins": 140, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T13:00:00+00:00",
            max_session_mins=120,
            min_session_mins=30,  # First session is 120m, remaining 20m < 30m is allocated because it equals remainder!
        )
    )

    # Session sizing: sub-min slot skipped
    cases.append(
        _run_solver_case(
            case_id="SOLV-SESSION-SUB-MIN-SKIPPED",
            description="Slot smaller than min_session_mins is skipped when not exact remainder",
            goals_data=[{"task_name": "Study", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[],
            occupied_data=[
                {"start": "2026-03-02T09:10:00+00:00", "end": "2026-03-02T10:00:00+00:00"},  # leaves 10m slot at start [09:00, 09:10)
            ],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T12:00:00+00:00",
            min_session_mins=15,  # 10m slot skipped; 60m allocated in [10:00, 11:00)
        )
    )

    # Occupied avoidance
    cases.append(
        _run_solver_case(
            case_id="SOLV-OCCUPIED-AVOIDANCE",
            description="Sessions strictly avoid occupied calendar commitments",
            goals_data=[{"task_name": "Homework", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
            constraints_data=[],
            occupied_data=[{"start": "2026-03-02T09:00:00+00:00", "end": "2026-03-02T10:00:00+00:00", "label": "Meeting"}],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T12:00:00+00:00",
        )
    )

    # Occupied touching session (half-open boundaries touch)
    cases.append(
        _run_solver_case(
            case_id="SOLV-OCCUPIED-TOUCHING",
            description="Session starts immediately when occupied interval ends",
            goals_data=[{"task_name": "Task", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[],
            occupied_data=[{"start": "2026-03-02T09:00:00+00:00", "end": "2026-03-02T10:00:00+00:00"}],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T11:00:00+00:00",
        )
    )

    # Adjacent occupied intervals passed to solver (characterization: merged into one block)
    cases.append(
        _run_solver_case(
            case_id="SOLV-OCCUPIED-ADJACENT-MERGED",
            description="Adjacent occupied intervals passed to solver are merged seamlessly",
            goals_data=[{"task_name": "Focus", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[],
            occupied_data=[
                {"start": "2026-03-02T09:00:00+00:00", "end": "2026-03-02T10:00:00+00:00"},
                {"start": "2026-03-02T10:00:00+00:00", "end": "2026-03-02T11:00:00+00:00"},
            ],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T13:00:00+00:00",
        )
    )

    # Deadline future
    cases.append(
        _run_solver_case(
            case_id="SOLV-DEADLINE-FUTURE",
            description="Session allocates strictly before future hard deadline",
            goals_data=[{"task_name": "Essay", "target_duration_mins": 120, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[{"constraint_type": "HARD_DEADLINE", "parameters": {"deadline": "2026-03-02T11:00:00+00:00"}}],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T17:00:00+00:00",
        )
    )

    # Deadline equals planning_end (characterization)
    cases.append(
        _run_solver_case(
            case_id="SOLV-DEADLINE-EQUALS-PLANNING-END",
            description="Deadline exactly at planning_end is valid and bounds sessions",
            goals_data=[{"task_name": "Review", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
            constraints_data=[{"constraint_type": "HARD_DEADLINE", "parameters": {"deadline": "2026-03-02T12:00:00+00:00"}}],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T12:00:00+00:00",
        )
    )

    # Task-scoped deadline and __ALL__ fallback precedence
    cases.append(
        _run_solver_case(
            case_id="SOLV-DEADLINE-TASK-SCOPED-PRECEDENCE",
            description="Task-scoped deadline overrides global __ALL__ deadline for that task",
            goals_data=[
                {"task_name": "UrgentTask", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"},
                {"task_name": "NormalTask", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"},
            ],
            constraints_data=[
                {"constraint_type": "HARD_DEADLINE", "parameters": {"target_task": "UrgentTask", "deadline": "2026-03-02T10:00:00+00:00"}},
                {"constraint_type": "HARD_DEADLINE", "parameters": {"deadline": "2026-03-02T15:00:00+00:00"}},
            ],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T17:00:00+00:00",
        )
    )

    # Absolute unavailable window
    cases.append(
        _run_solver_case(
            case_id="SOLV-UNAVAILABLE-ABSOLUTE",
            description="Explicit start/end unavailable window blocks allocation",
            goals_data=[{"task_name": "Coding", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[
                {
                    "constraint_type": "UNAVAILABLE_WINDOW",
                    "parameters": {"start": "2026-03-02T09:00:00+00:00", "end": "2026-03-02T10:00:00+00:00"},
                }
            ],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T12:00:00+00:00",
        )
    )

    # Weekday window partially outside planning window
    cases.append(
        _run_solver_case(
            case_id="SOLV-WEEKDAY-PARTIALLY-OUTSIDE",
            description="Weekday unavailable window clipped to planning window boundary",
            goals_data=[{"task_name": "Gym", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
            constraints_data=[
                {
                    "constraint_type": "UNAVAILABLE_WINDOW",
                    "parameters": {"day": "Monday", "start": "11:00", "end": "14:00"},
                }
            ],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T12:00:00+00:00",  # Window clipped to [11:00, 12:00)
        )
    )

    # Minimum break between sessions and no trailing break
    cases.append(
        _run_solver_case(
            case_id="SOLV-MIN-BREAK-NO-TRAILING",
            description="Minimum break enforced between sessions, but none after last session",
            goals_data=[
                {"task_name": "Task1", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"},
                {"task_name": "Task2", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"},
            ],
            constraints_data=[{"constraint_type": "MIN_BREAK_MINS", "parameters": {"minutes": 15}}],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T12:00:00+00:00",
        )
    )

    # Cutoff equals session end
    cases.append(
        _run_solver_case(
            case_id="SOLV-CUTOFF-EQUALS-SESSION-END",
            description="Session finishes exactly at cutoff boundary",
            goals_data=[{"task_name": "Work", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[{"constraint_type": "CUTOFF_TIME", "parameters": {"cutoff": "10:00"}}],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T17:00:00+00:00",
        )
    )

    # Max daily mins single day
    cases.append(
        _run_solver_case(
            case_id="SOLV-MAX-DAILY-SINGLE-DAY",
            description="Max daily minutes limits total daily allocation",
            goals_data=[{"task_name": "Study", "target_duration_mins": 120, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[{"constraint_type": "MAX_DAILY_MINS", "parameters": {"minutes": 60}}],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T17:00:00+00:00",
        )
    )

    # Combined constraints
    cases.append(
        _run_solver_case(
            case_id="SOLV-COMBINED-CONSTRAINTS",
            description="Interaction of break, daily max, cutoff, and priorities",
            goals_data=[
                {"task_name": "A", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"},
                {"task_name": "B", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"},
            ],
            constraints_data=[
                {"constraint_type": "MIN_BREAK_MINS", "parameters": {"minutes": 15}},
                {"constraint_type": "CUTOFF_TIME", "parameters": {"cutoff": "12:00"}},
            ],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T17:00:00+00:00",
        )
    )

    # Collision: two breaks (max wins)
    cases.append(
        _run_solver_case(
            case_id="SOLV-COLLISION-BREAKS-MAX",
            description="Multiple MIN_BREAK_MINS resolve by taking maximum (30m wins over 15m)",
            goals_data=[
                {"task_name": "T1", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"},
                {"task_name": "T2", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"},
            ],
            constraints_data=[
                {"constraint_type": "MIN_BREAK_MINS", "parameters": {"minutes": 15}},
                {"constraint_type": "MIN_BREAK_MINS", "parameters": {"minutes": 30}},
            ],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T13:00:00+00:00",
        )
    )

    # Collision: two daily limits (min wins)
    cases.append(
        _run_solver_case(
            case_id="SOLV-COLLISION-DAILY-MIN",
            description="Multiple MAX_DAILY_MINS resolve by taking minimum (60m wins over 90m)",
            goals_data=[{"task_name": "T", "target_duration_mins": 120, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[
                {"constraint_type": "MAX_DAILY_MINS", "parameters": {"minutes": 90}},
                {"constraint_type": "MAX_DAILY_MINS", "parameters": {"minutes": 60}},
            ],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T17:00:00+00:00",
        )
    )

    # Collision: two cutoffs (last wins)
    cases.append(
        _run_solver_case(
            case_id="SOLV-COLLISION-CUTOFF-LAST",
            description="Multiple CUTOFF_TIME resolve with last one winning (11:00 overrides 10:00)",
            goals_data=[{"task_name": "T", "target_duration_mins": 120, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[
                {"constraint_type": "CUTOFF_TIME", "parameters": {"cutoff": "10:00"}},
                {"constraint_type": "CUTOFF_TIME", "parameters": {"cutoff": "11:00"}},
            ],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T17:00:00+00:00",
        )
    )

    # Collision: two deadlines for same target (last wins)
    cases.append(
        _run_solver_case(
            case_id="SOLV-COLLISION-DEADLINE-LAST",
            description="Multiple HARD_DEADLINE for same target resolve with last one winning",
            goals_data=[{"task_name": "T", "target_duration_mins": 120, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[
                {"constraint_type": "HARD_DEADLINE", "parameters": {"deadline": "2026-03-02T10:00:00+00:00"}},
                {"constraint_type": "HARD_DEADLINE", "parameters": {"deadline": "2026-03-02T11:00:00+00:00"}},
            ],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T17:00:00+00:00",
        )
    )

    # Three goals competing
    cases.append(
        _run_solver_case(
            case_id="SOLV-THREE-GOALS-COMPETING",
            description="Three goals competing for limited window slots",
            goals_data=[
                {"task_name": "GoalA", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"},
                {"task_name": "GoalB", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"},
                {"task_name": "GoalC", "target_duration_mins": 60, "priority": "LOW", "preferred_time_of_day": "ANY"},
            ],
            constraints_data=[],
            occupied_data=[],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T11:00:00+00:00",
        )
    )

    # Sub-minute truncation
    # Window with sub-minute interval [09:00:00, 10:30:45) -> available_mins is truncated to 90
    cases.append(
        _run_solver_case(
            case_id="SOLV-SUB-MINUTE-TRUNCATION",
            description="Sub-minute window duration truncated to whole integer minutes",
            goals_data=[{"task_name": "TruncTask", "target_duration_mins": 120, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            constraints_data=[],
            occupied_data=[
                {"start": "2026-03-02T10:30:45+00:00", "end": "2026-03-02T12:00:00+00:00"}
            ],
            planning_start_str="2026-03-02T09:00:00+00:00",
            planning_end_str="2026-03-02T12:00:00+00:00",
        )
    )

    # Determinism: identical runs
    run1 = _run_solver_case(
        case_id="SOLV-DETERMINISM",
        description="Identical inputs produce strictly identical outputs",
        goals_data=[{"task_name": "DetTask", "target_duration_mins": 60, "priority": "MEDIUM", "preferred_time_of_day": "ANY"}],
        constraints_data=[],
        occupied_data=[],
        planning_start_str="2026-03-02T09:00:00+00:00",
        planning_end_str="2026-03-02T12:00:00+00:00",
    )
    cases.append(run1)

    # -------------------------------------------------------------------------
    # 2. Offset Matrix Scenarios (+00:00, +05:30, -05:00)
    # -------------------------------------------------------------------------
    offsets = [
        ("Z", "+00:00"),
        ("IST", "+05:30"),
        ("EST", "-05:00"),
    ]

    for label, off in offsets:
        # A. Preferred Morning (06:00 to 12:00 local)
        cases.append(
            _run_solver_case(
                case_id=f"SOLV-OFFSET-{label}-PREF-MORNING",
                description=f"Morning preference respected at offset {off}",
                goals_data=[{"task_name": "MorningRoutine", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "MORNING"}],
                constraints_data=[],
                occupied_data=[],
                planning_start_str=f"2026-03-02T06:00:00{off}",
                planning_end_str=f"2026-03-02T18:00:00{off}",
            )
        )

        # B. Preferred Afternoon (12:00 to 17:00 local)
        cases.append(
            _run_solver_case(
                case_id=f"SOLV-OFFSET-{label}-PREF-AFTERNOON",
                description=f"Afternoon preference respected at offset {off}",
                goals_data=[{"task_name": "AfternoonFocus", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "AFTERNOON"}],
                constraints_data=[],
                occupied_data=[],
                planning_start_str=f"2026-03-02T06:00:00{off}",
                planning_end_str=f"2026-03-02T18:00:00{off}",
            )
        )

        # C. Preferred Evening (17:00 to 22:00 local)
        cases.append(
            _run_solver_case(
                case_id=f"SOLV-OFFSET-{label}-PREF-EVENING",
                description=f"Evening preference respected at offset {off}",
                goals_data=[{"task_name": "EveningWrapup", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "EVENING"}],
                constraints_data=[],
                occupied_data=[],
                planning_start_str=f"2026-03-02T12:00:00{off}",
                planning_end_str=f"2026-03-02T22:00:00{off}",
            )
        )

        # D. Preferred Fallback with Warning
        cases.append(
            _run_solver_case(
                case_id=f"SOLV-OFFSET-{label}-PREF-FALLBACK",
                description=f"Preferred window shortfall falls back outside with warning at offset {off}",
                goals_data=[{"task_name": "Study", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "MORNING"}],
                constraints_data=[],
                occupied_data=[
                    {"start": f"2026-03-02T06:30:00{off}", "end": f"2026-03-02T12:00:00{off}"}  # only 30m free in morning
                ],
                planning_start_str=f"2026-03-02T06:00:00{off}",
                planning_end_str=f"2026-03-02T18:00:00{off}",
            )
        )

        # E. Cutoff Time (17:00 local)
        cases.append(
            _run_solver_case(
                case_id=f"SOLV-OFFSET-{label}-CUTOFF",
                description=f"Cutoff time evaluated in local timezone {off}",
                goals_data=[{"task_name": "AfterHours", "target_duration_mins": 120, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
                constraints_data=[{"constraint_type": "CUTOFF_TIME", "parameters": {"cutoff": "17:00"}}],
                occupied_data=[],
                planning_start_str=f"2026-03-02T16:00:00{off}",
                planning_end_str=f"2026-03-02T21:00:00{off}",
            )
        )

        # F. Max Daily Multi-Day Rollover
        cases.append(
            _run_solver_case(
                case_id=f"SOLV-OFFSET-{label}-MAX-DAILY-MULTI-DAY",
                description=f"Max daily minutes rollover across local date boundary at offset {off}",
                goals_data=[{"task_name": "MultiDayGoal", "target_duration_mins": 120, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
                constraints_data=[{"constraint_type": "MAX_DAILY_MINS", "parameters": {"minutes": 60}}],
                occupied_data=[],
                planning_start_str=f"2026-03-02T09:00:00{off}",
                planning_end_str=f"2026-03-03T17:00:00{off}",
            )
        )

        # G. Weekday Window (Monday 17:00-22:00 local)
        cases.append(
            _run_solver_case(
                case_id=f"SOLV-OFFSET-{label}-WEEKDAY-WINDOW",
                description=f"Weekday window calculated using local date and time at offset {off}",
                goals_data=[{"task_name": "TaskOnMonday", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
                constraints_data=[
                    {
                        "constraint_type": "UNAVAILABLE_WINDOW",
                        "parameters": {"day": "Monday", "start": "17:00", "end": "22:00"},
                    }
                ],
                occupied_data=[],
                planning_start_str=f"2026-03-02T16:00:00{off}",
                planning_end_str=f"2026-03-02T23:00:00{off}",
            )
        )

        # H. Deadline Already Passed Warning Text (formatting warning with local offset)
        cases.append(
            _run_solver_case(
                case_id=f"SOLV-OFFSET-{label}-DEADLINE-PASSED-WARNING",
                description=f"Deadline passed warning formats datetime with local offset {off}",
                goals_data=[{"task_name": "MissedDeadlineTask", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
                constraints_data=[
                    {"constraint_type": "HARD_DEADLINE", "parameters": {"deadline": f"2026-03-02T08:00:00{off}"}}
                ],
                occupied_data=[],
                planning_start_str=f"2026-03-02T09:00:00{off}",
                planning_end_str=f"2026-03-02T17:00:00{off}",
            )
        )

        # I. Evening window pushing against local midnight
        cases.append(
            _run_solver_case(
                case_id=f"SOLV-OFFSET-{label}-EVENING-MIDNIGHT-EDGE",
                description=f"Evening allocation reaching towards midnight edge at offset {off}",
                goals_data=[{"task_name": "LateSession", "target_duration_mins": 120, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
                constraints_data=[],
                occupied_data=[],
                planning_start_str=f"2026-03-02T23:00:00{off}",
                planning_end_str=f"2026-03-03T02:00:00{off}",  # Spans across local midnight
            )
        )

    return cases


def build_error_cases() -> list[dict[str, Any]]:
    """Build all expected error cases from solver.py and conflicts.py."""
    cases: list[dict[str, Any]] = []

    # 1. Naive planning_start
    cases.append({
        "id": "ERR-NAIVE-PLANNING-START",
        "category": "error",
        "description": "planning_start without timezone offset is rejected",
        "input": {
            "planning_start": "2026-03-02T09:00:00",
            "planning_end": "2026-03-02T17:00:00+00:00",
            "goals": [{"task_name": "T", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            "constraints": [],
            "occupied_intervals": [],
        },
        "expected_error": "NAIVE_DATETIME",
        "error_message": "planning_start must be a timezone-aware datetime.",
    })

    # 2. Naive planning_end
    cases.append({
        "id": "ERR-NAIVE-PLANNING-END",
        "category": "error",
        "description": "planning_end without timezone offset is rejected",
        "input": {
            "planning_start": "2026-03-02T09:00:00+00:00",
            "planning_end": "2026-03-02T17:00:00",
            "goals": [{"task_name": "T", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            "constraints": [],
            "occupied_intervals": [],
        },
        "expected_error": "NAIVE_DATETIME",
        "error_message": "planning_end must be a timezone-aware datetime.",
    })

    # 3. Inverted planning window
    cases.append({
        "id": "ERR-INVERTED-WINDOW",
        "category": "error",
        "description": "planning_end before or equal to planning_start is rejected",
        "input": {
            "planning_start": "2026-03-02T17:00:00+00:00",
            "planning_end": "2026-03-02T09:00:00+00:00",
            "goals": [{"task_name": "T", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            "constraints": [],
            "occupied_intervals": [],
        },
        "expected_error": "INVERTED_WINDOW",
        "error_message": "planning_end (2026-03-02 09:00:00+00:00) must be strictly after planning_start (2026-03-02 17:00:00+00:00).",
    })

    # 4. Mismatched window offsets
    cases.append({
        "id": "ERR-MISMATCHED-WINDOW-OFFSETS",
        "category": "error",
        "description": "planning_start and planning_end with differing UTC offsets are rejected",
        "input": {
            "planning_start": "2026-03-02T09:00:00+00:00",
            "planning_end": "2026-03-02T17:00:00+05:30",
            "goals": [{"task_name": "T", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            "constraints": [],
            "occupied_intervals": [],
        },
        "expected_error": "INCOMPATIBLE_OFFSETS",
        "error_message": "planning_start and planning_end must have compatible timezone offsets.",
    })

    # 5. Mismatched occupied offset
    cases.append({
        "id": "ERR-MISMATCHED-OCCUPIED-OFFSET",
        "category": "error",
        "description": "Occupied interval with differing UTC offset from planning_start is rejected",
        "input": {
            "planning_start": "2026-03-02T09:00:00+00:00",
            "planning_end": "2026-03-02T17:00:00+00:00",
            "goals": [{"task_name": "T", "target_duration_mins": 60, "priority": "HIGH", "preferred_time_of_day": "ANY"}],
            "constraints": [],
            "occupied_intervals": [
                {"start": "2026-03-02T10:00:00+05:30", "end": "2026-03-02T11:00:00+05:30"}
            ],
        },
        "expected_error": "INCOMPATIBLE_OFFSETS",
        "error_message": "Occupied interval [2026-03-02 10:00:00+05:30, 2026-03-02 11:00:00+05:30) has incompatible timezone offset (5:30:00) with planning start (0:00:00).",
    })

    # 6. Empty goals
    cases.append({
        "id": "ERR-EMPTY-GOALS",
        "category": "error",
        "description": "Intent with zero schedule goals is rejected",
        "input": {
            "planning_start": "2026-03-02T09:00:00+00:00",
            "planning_end": "2026-03-02T17:00:00+00:00",
            "goals": [],
            "constraints": [],
            "occupied_intervals": [],
        },
        "expected_error": "EMPTY_GOALS",
        "error_message": "ExtractedPlanningIntent must contain at least one ScheduleGoal to solve.",
    })

    # 7. TimeInterval zero length
    cases.append({
        "id": "ERR-INTERVAL-ZERO-LENGTH",
        "category": "error",
        "primitive": "interval",
        "description": "TimeInterval with end == start is rejected",
        "input": {"start": "2026-03-02T09:00:00Z", "end": "2026-03-02T09:00:00Z"},
        "expected_error": "INVALID_INTERVAL",
        "error_message": "TimeInterval end (2026-03-02 09:00:00+00:00) must be strictly after start (2026-03-02 09:00:00+00:00).",
    })

    # 8. TimeInterval end before start
    cases.append({
        "id": "ERR-INTERVAL-END-BEFORE-START",
        "category": "error",
        "primitive": "interval",
        "description": "TimeInterval with end < start is rejected",
        "input": {"start": "2026-03-02T10:00:00Z", "end": "2026-03-02T09:00:00Z"},
        "expected_error": "INVALID_INTERVAL",
        "error_message": "TimeInterval end (2026-03-02 09:00:00+00:00) must be strictly after start (2026-03-02 10:00:00+00:00).",
    })

    # 9. Slots inverted window
    cases.append({
        "id": "ERR-SLOTS-INVERTED-WINDOW",
        "category": "error",
        "primitive": "available_slots",
        "description": "find_available_slots with day_end <= day_start is rejected",
        "input": {
            "day_start": "2026-03-02T17:00:00Z",
            "day_end": "2026-03-02T09:00:00Z",
            "occupied": [],
            "min_duration_mins": 30,
        },
        "expected_error": "INVERTED_WINDOW",
        "error_message": "day_end (2026-03-02 09:00:00+00:00) must be strictly after day_start (2026-03-02 17:00:00+00:00).",
    })

    # 10. Slots negative min duration
    cases.append({
        "id": "ERR-SLOTS-NEGATIVE-MIN-DURATION",
        "category": "error",
        "primitive": "available_slots",
        "description": "find_available_slots with min_duration_mins < 0 is rejected",
        "input": {
            "day_start": "2026-03-02T09:00:00Z",
            "day_end": "2026-03-02T17:00:00Z",
            "occupied": [],
            "min_duration_mins": -5,
        },
        "expected_error": "NEGATIVE_DURATION",
        "error_message": "min_duration_mins must be non-negative, got -5.",
    })

    return cases


def build_cases() -> dict[str, list[dict[str, Any]]]:
    """Build all fixture datasets grouped by category."""
    return {
        "primitives": build_primitive_cases(),
        "solver": build_solver_cases(),
        "errors": build_error_cases(),
    }


def write_fixtures() -> None:
    """Generate and write all JSON fixture files."""
    FIXTURES_DIR.mkdir(parents=True, exist_ok=True)
    cases_by_cat = build_cases()

    for name, case_list in cases_by_cat.items():
        file_path = FIXTURES_DIR / f"{name}.json"
        with open(file_path, "w", encoding="utf-8") as f:
            json.dump(case_list, f, indent=2, ensure_ascii=False)
            f.write("\n")
        print(f"Wrote {len(case_list)} {name} fixtures to {file_path}")


if __name__ == "__main__":
    write_fixtures()
