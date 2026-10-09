"""Deterministic hybrid scheduling solver.

Receives extracted planning intents, occupied intervals, and a planning window.
Performs deterministic greedy allocation with strict priority, session boundaries,
minimum breaks, daily limits, cutoffs, and deadlines.
Guarantees zero overlap, half-open interval semantics, and timezone safety.
Contains zero AI/LLM logic and zero external database/API calls.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, time, timedelta
import logging
from typing import Any

from local.agent.reasoning.models import ExtractedPlanningIntent
from local.math.conflicts import (
    TimeInterval,
    find_available_slots,
    find_conflicts,
    intervals_overlap,
    merge_intervals,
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

logger = logging.getLogger("local.agent.reasoning.solver")

# Solver Constants & Defaults
DEFAULT_MAX_SESSION_MINS: int = 120
DEFAULT_MIN_SESSION_MINS: int = 15

# Time of day boundaries (solver conventions)
MORNING_START_TIME: time = time(6, 0)
MORNING_END_TIME: time = time(12, 0)

AFTERNOON_START_TIME: time = time(12, 0)
AFTERNOON_END_TIME: time = time(17, 0)

EVENING_START_TIME: time = time(17, 0)
EVENING_END_TIME: time = time(22, 0)

_PRIORITY_WEIGHTS: dict[PriorityLevel, int] = {
    PriorityLevel.HIGH: 0,
    PriorityLevel.MEDIUM: 1,
    PriorityLevel.LOW: 2,
}


def _validate_tz_aware(dt: datetime, name: str) -> None:
    """Ensure datetime is timezone-aware."""
    if dt.tzinfo is None or dt.tzinfo.utcoffset(dt) is None:
        raise ValueError(f"{name} must be a timezone-aware datetime.")


def _parse_time_str(val: str) -> time | None:
    """Parse HH:MM string to time object."""
    try:
        parts = val.strip().split(":")
        h = int(parts[0])
        m = int(parts[1]) if len(parts) > 1 else 0
        return time(h, m)
    except Exception:
        return None


def _get_time_of_day_range(pref: TimeOfDayPreference) -> tuple[time, time] | None:
    """Map TimeOfDayPreference to concrete time boundaries."""
    if pref == TimeOfDayPreference.MORNING:
        return (MORNING_START_TIME, MORNING_END_TIME)
    elif pref == TimeOfDayPreference.AFTERNOON:
        return (AFTERNOON_START_TIME, AFTERNOON_END_TIME)
    elif pref == TimeOfDayPreference.EVENING:
        return (EVENING_START_TIME, EVENING_END_TIME)
    return None


def _parse_unavailable_windows(
    constraints: list[ScheduleConstraint],
    planning_start: datetime,
    planning_end: datetime,
) -> list[TimeInterval]:
    """Convert UNAVAILABLE_WINDOW constraints into concrete TimeIntervals."""
    unavailable: list[TimeInterval] = []
    tz = planning_start.tzinfo

    for c in constraints:
        if c.constraint_type != ConstraintType.UNAVAILABLE_WINDOW:
            continue
        params = c.parameters

        # Case A: Explicit start and end datetimes
        start_raw = params.get("resolved_start") or params.get("start")
        end_raw = params.get("resolved_end") or params.get("end")

        if start_raw and end_raw:
            try:
                s_dt = datetime.fromisoformat(str(start_raw)) if isinstance(start_raw, str) else start_raw
                e_dt = datetime.fromisoformat(str(end_raw)) if isinstance(end_raw, str) else end_raw
                if isinstance(s_dt, datetime) and isinstance(e_dt, datetime):
                    _validate_tz_aware(s_dt, "unavailable_start")
                    _validate_tz_aware(e_dt, "unavailable_end")
                    if e_dt > s_dt and intervals_overlap(
                        TimeInterval(start=s_dt, end=e_dt),
                        TimeInterval(start=planning_start, end=planning_end),
                    ):
                        clipped_start = max(s_dt, planning_start)
                        clipped_end = min(e_dt, planning_end)
                        if clipped_end > clipped_start:
                            unavailable.append(
                                TimeInterval(start=clipped_start, end=clipped_end, label="Unavailable window")
                            )
                        continue
            except Exception:
                pass

        # Case B: Weekday window (e.g. day="Friday", window="evening" or start="18:00", end="21:00")
        day_str = params.get("day")
        if isinstance(day_str, str):
            day_lower = day_str.strip().lower()
            weekdays = {
                "monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3,
                "friday": 4, "saturday": 5, "sunday": 6,
            }
            target_wd = weekdays.get(day_lower)
            if target_wd is not None:
                w_start = time(17, 0)
                w_end = time(22, 0)
                if params.get("start") and params.get("end"):
                    s_t = _parse_time_str(str(params["start"]))
                    e_t = _parse_time_str(str(params["end"]))
                    if s_t and e_t:
                        w_start, w_end = s_t, e_t

                # Walk days in planning window
                curr_date = planning_start.date()
                end_date = planning_end.date()
                while curr_date <= end_date:
                    if curr_date.weekday() == target_wd:
                        s_dt = datetime.combine(curr_date, w_start, tzinfo=tz)
                        e_dt = datetime.combine(curr_date, w_end, tzinfo=tz)
                        clipped_start = max(s_dt, planning_start)
                        clipped_end = min(e_dt, planning_end)
                        if clipped_end > clipped_start:
                            unavailable.append(
                                TimeInterval(start=clipped_start, end=clipped_end, label=f"Unavailable {day_str}")
                            )
                    curr_date += timedelta(days=1)

    return unavailable


def _verify_safety_invariants(
    sessions: list[ProposedSession],
    occupied_intervals: list[TimeInterval],
    planning_start: datetime,
    planning_end: datetime,
    min_break_mins: int = 0,
    max_daily_mins: int | None = None,
    cutoff_time: time | None = None,
    deadlines: dict[str, datetime] | None = None,
) -> None:
    """Validate mathematical correctness and boundary guarantees for generated sessions."""
    # 1. Half-open planning window containment & duration equality
    for s in sessions:
        if s.start < planning_start or s.end > planning_end:
            raise ValueError(
                f"Invariant violation: Session {s.task_name} [{s.start}, {s.end}) "
                f"falls outside planning window [{planning_start}, {planning_end})."
            )
        expected_mins = int((s.end - s.start).total_seconds() / 60)
        if s.duration_mins != expected_mins:
            raise ValueError(
                f"Invariant violation: Session duration mismatch {s.duration_mins} != {expected_mins}."
            )

    # 2. No session-to-session overlap
    session_intervals = [
        TimeInterval(start=s.start, end=s.end, label=s.task_name) for s in sessions
    ]
    conflicts = find_conflicts(session_intervals)
    if conflicts:
        raise ValueError(f"Invariant violation: Generated sessions overlap: {conflicts}")

    # 3. No session-to-occupied overlap
    for s_iv in session_intervals:
        for occ in occupied_intervals:
            if intervals_overlap(s_iv, occ):
                raise ValueError(
                    f"Invariant violation: Session [{s_iv.start}, {s_iv.end}) "
                    f"overlaps occupied interval [{occ.start}, {occ.end})."
                )

    # 4. Break buffer guarantee
    if min_break_mins > 0 and len(sessions) > 1:
        sorted_s = sorted(sessions, key=lambda s: s.start)
        min_break_delta = timedelta(minutes=min_break_mins)
        for i in range(len(sorted_s) - 1):
            gap = sorted_s[i + 1].start - sorted_s[i].end
            if gap < min_break_delta:
                raise ValueError(
                    f"Invariant violation: Minimum break violated between {sorted_s[i].task_name} "
                    f"and {sorted_s[i+1].task_name} (gap {gap} < {min_break_delta})."
                )

    # 5. Cutoff guarantee
    if cutoff_time is not None:
        for s in sessions:
            cutoff_dt = datetime.combine(s.start.date(), cutoff_time, tzinfo=s.start.tzinfo)
            if s.end > cutoff_dt:
                raise ValueError(
                    f"Invariant violation: Session ends at {s.end}, which exceeds cutoff {cutoff_dt}."
                )

    # 6. Daily maximum guarantee
    if max_daily_mins is not None:
        daily_sums: dict[date, int] = defaultdict(int)
        for s in sessions:
            daily_sums[s.start.date()] += s.duration_mins
        for d, total in daily_sums.items():
            if total > max_daily_mins:
                raise ValueError(
                    f"Invariant violation: Daily maximum exceeded on {d}: {total} > {max_daily_mins}."
                )

    # 7. Deadline guarantee
    if deadlines:
        for s in sessions:
            deadline_dt = deadlines.get(s.task_name) or deadlines.get("__ALL__")
            if deadline_dt and s.end > deadline_dt:
                raise ValueError(
                    f"Invariant violation: Session for '{s.task_name}' ends at {s.end}, "
                    f"exceeding deadline {deadline_dt}."
                )


def solve_schedule(
    intent: ExtractedPlanningIntent,
    occupied_intervals: list[TimeInterval],
    planning_start: datetime,
    planning_end: datetime,
    max_session_mins: int = DEFAULT_MAX_SESSION_MINS,
    min_session_mins: int = DEFAULT_MIN_SESSION_MINS,
) -> ScheduleProposal:
    """Deterministically allocate time for extracted planning goals into available intervals.

    Args:
        intent: Validated extracted planning intent containing goals and constraints.
        occupied_intervals: Existing calendar commitments or busy blocks.
        planning_start: Timezone-aware window start.
        planning_end: Timezone-aware window end.
        max_session_mins: Maximum duration for a single continuous session.
        min_session_mins: Minimum duration threshold for scheduling a session.

    Returns:
        ScheduleProposal containing allocated sessions and feasibility status.

    Raises:
        ValueError: On naive/incompatible datetimes, inverted windows, or invalid parameters.
    """
    # 1. Timezone and window validation
    _validate_tz_aware(planning_start, "planning_start")
    _validate_tz_aware(planning_end, "planning_end")

    if planning_end <= planning_start:
        raise ValueError(
            f"planning_end ({planning_end}) must be strictly after planning_start ({planning_start})."
        )

    # Validate compatibility across planning window and occupied intervals
    if planning_start.utcoffset() != planning_end.utcoffset():
        raise ValueError("planning_start and planning_end must have compatible timezone offsets.")

    for occ in occupied_intervals:
        _validate_tz_aware(occ.start, "occupied_interval.start")
        _validate_tz_aware(occ.end, "occupied_interval.end")
        if occ.start.utcoffset() != planning_start.utcoffset():
            raise ValueError(
                f"Occupied interval [{occ.start}, {occ.end}) has incompatible timezone "
                f"offset ({occ.start.utcoffset()}) with planning start ({planning_start.utcoffset()})."
            )

    if not intent.goals:
        raise ValueError("ExtractedPlanningIntent must contain at least one ScheduleGoal to solve.")

    warnings: list[str] = []

    # 2. Extract and organize constraints
    min_break_mins = 0
    max_daily_mins: int | None = None
    cutoff_time: time | None = None
    deadlines: dict[str, datetime] = {}

    for c in intent.constraints:
        params = c.parameters
        if c.constraint_type == ConstraintType.MIN_BREAK_MINS:
            b_val = params.get("minutes")
            if isinstance(b_val, int) and b_val > 0:
                min_break_mins = max(min_break_mins, b_val)

        elif c.constraint_type == ConstraintType.MAX_DAILY_MINS:
            d_val = params.get("minutes")
            if isinstance(d_val, int) and d_val > 0:
                max_daily_mins = d_val if max_daily_mins is None else min(max_daily_mins, d_val)

        elif c.constraint_type == ConstraintType.CUTOFF_TIME:
            c_val = params.get("cutoff") or params.get("time")
            if isinstance(c_val, str):
                parsed_c = _parse_time_str(c_val)
                if parsed_c:
                    cutoff_time = parsed_c

        elif c.constraint_type == ConstraintType.HARD_DEADLINE:
            dl_raw = params.get("resolved_deadline") or params.get("deadline")
            target_t = params.get("target_task") or "__ALL__"
            if dl_raw:
                try:
                    dl_dt = datetime.fromisoformat(str(dl_raw)) if isinstance(dl_raw, str) else dl_raw
                    if isinstance(dl_dt, datetime):
                        _validate_tz_aware(dl_dt, "deadline")
                        deadlines[target_t] = dl_dt
                except Exception:
                    pass

    # 3. Combine occupied intervals with UNAVAILABLE_WINDOW constraints
    unavailable_intervals = _parse_unavailable_windows(intent.constraints, planning_start, planning_end)
    all_occupied_list = list(occupied_intervals) + unavailable_intervals

    # Clip all occupied blocks to the planning window and merge
    clipped_occupied: list[TimeInterval] = []
    for occ in all_occupied_list:
        if occ.end <= planning_start or occ.start >= planning_end:
            continue
        c_start = max(occ.start, planning_start)
        c_end = min(occ.end, planning_end)
        if c_end > c_start:
            clipped_occupied.append(TimeInterval(start=c_start, end=c_end, label=occ.label))

    merged_occupied = merge_intervals(clipped_occupied)

    # 4. Sort goals by priority (HIGH -> MEDIUM -> LOW), preserving order on tie
    indexed_goals = sorted(
        enumerate(intent.goals),
        key=lambda pair: (_PRIORITY_WEIGHTS.get(pair[1].priority, 1), pair[0]),
    )
    sorted_goals = [g for _, g in indexed_goals]

    total_target_mins = sum(g.target_duration_mins for g in sorted_goals)
    allocated_sessions: list[ProposedSession] = []
    daily_allocated_mins: dict[date, int] = defaultdict(int)

    # Buffer used by scheduled sessions to prevent overlaps and enforce breaks
    busy_blocks: list[TimeInterval] = list(merged_occupied)

    # 5. Greedy allocation per goal
    for goal in sorted_goals:
        remaining_goal_mins = goal.target_duration_mins
        task_deadline = deadlines.get(goal.task_name) or deadlines.get("__ALL__")

        if task_deadline and task_deadline <= planning_start:
            warnings.append(
                f"Deadline {task_deadline.isoformat()} for '{goal.task_name}' is on or before "
                f"planning start ({planning_start.isoformat()}). No time could be allocated."
            )
            continue

        effective_goal_end = min(planning_end, task_deadline) if task_deadline else planning_end

        # Helper to attempt allocation across a list of candidate free intervals
        def _allocate_from_slots(candidate_slots: list[TimeInterval]) -> None:
            nonlocal remaining_goal_mins
            for slot in candidate_slots:
                if remaining_goal_mins <= 0:
                    break

                curr_start = slot.start
                while curr_start < slot.end and remaining_goal_mins > 0:
                    curr_date = curr_start.date()
                    next_day_dt = datetime.combine(curr_date + timedelta(days=1), time(0, 0), tzinfo=curr_start.tzinfo)

                    # Apply Cutoff Time Constraint
                    if cutoff_time is not None:
                        cutoff_dt = datetime.combine(curr_date, cutoff_time, tzinfo=curr_start.tzinfo)
                        if curr_start >= cutoff_dt:
                            # Advance to next day start
                            curr_start = next_day_dt
                            continue
                        day_cutoff = min(next_day_dt, cutoff_dt)
                    else:
                        day_cutoff = next_day_dt

                    max_end = min(slot.end, day_cutoff)

                    if curr_start >= max_end:
                        curr_start = next_day_dt
                        continue

                    # Apply Daily Maximum Constraint
                    if max_daily_mins is not None:
                        day_rem = max_daily_mins - daily_allocated_mins[curr_date]
                        if day_rem <= 0:
                            # Daily limit reached for this date, advance to next day
                            curr_start = next_day_dt
                            continue
                    else:
                        day_rem = remaining_goal_mins

                    available_mins = int((max_end - curr_start).total_seconds() / 60)
                    if available_mins <= 0:
                        curr_start = next_day_dt
                        continue

                    # Determine session duration
                    session_duration = min(
                        available_mins,
                        remaining_goal_mins,
                        day_rem,
                        max_session_mins,
                    )

                    # Minimum session size check:
                    # Allocate if duration >= min_session_mins, or if it is the exact remaining target
                    is_exact_remainder = (session_duration == remaining_goal_mins)
                    if session_duration < min_session_mins and not is_exact_remainder:
                        # Cannot fit meaningful session in this slot remnant on this day, advance
                        curr_start = next_day_dt
                        continue

                    if session_duration <= 0:
                        curr_start = next_day_dt
                        continue

                    session_end = curr_start + timedelta(minutes=session_duration)
                    session = ProposedSession(
                        task_name=goal.task_name,
                        start=curr_start,
                        end=session_end,
                        duration_mins=session_duration,
                    )
                    allocated_sessions.append(session)

                    remaining_goal_mins -= session_duration
                    daily_allocated_mins[curr_date] += session_duration

                    # Add busy block for this session + minimum break buffer to block future allocations
                    break_delta = timedelta(minutes=min_break_mins) if min_break_mins > 0 else timedelta(0)
                    block_end = min(planning_end, session_end + break_delta)
                    busy_blocks.append(
                        TimeInterval(
                            start=curr_start,
                            end=block_end,
                            label=f"Session {goal.task_name} + break",
                        )
                    )

                    # Advance curr_start past the session plus break
                    curr_start = session_end + break_delta

        # Find current free slots for this goal up to its effective deadline
        current_free_slots = find_available_slots(
            occupied=busy_blocks,
            day_start=planning_start,
            day_end=effective_goal_end,
            min_duration_mins=0,
        )

        time_range = _get_time_of_day_range(goal.preferred_time_of_day)

        if time_range is not None:
            # Partition free slots into preferred and non-preferred sub-slots
            pref_slots: list[TimeInterval] = []
            non_pref_slots: list[TimeInterval] = []

            for slot in current_free_slots:
                # Sub-window on slot date matching preferred hours
                t_start_dt = datetime.combine(slot.start.date(), time_range[0], tzinfo=slot.start.tzinfo)
                t_end_dt = datetime.combine(slot.start.date(), time_range[1], tzinfo=slot.start.tzinfo)

                inter_start = max(slot.start, t_start_dt)
                inter_end = min(slot.end, t_end_dt)

                if inter_start < inter_end:
                    # Preferred portion
                    pref_slots.append(TimeInterval(start=inter_start, end=inter_end))
                    # Portions before and after preferred window
                    if slot.start < inter_start:
                        non_pref_slots.append(TimeInterval(start=slot.start, end=inter_start))
                    if inter_end < slot.end:
                        non_pref_slots.append(TimeInterval(start=inter_end, end=slot.end))
                else:
                    non_pref_slots.append(slot)

            # Phase A: Allocate from preferred time slots
            _allocate_from_slots(pref_slots)

            # Phase B: Fall back to non-preferred time slots if target not satisfied
            if remaining_goal_mins > 0:
                allocated_before = goal.target_duration_mins - remaining_goal_mins
                # Re-compute free non-preferred slots reflecting new busy blocks
                refreshed_free = find_available_slots(
                    occupied=busy_blocks,
                    day_start=planning_start,
                    day_end=effective_goal_end,
                    min_duration_mins=0,
                )
                _allocate_from_slots(refreshed_free)
                allocated_after = goal.target_duration_mins - remaining_goal_mins
                if allocated_after > allocated_before:
                    warnings.append(
                        f"Preferred {goal.preferred_time_of_day.value.lower()} availability was insufficient for "
                        f"'{goal.task_name}'; some time was allocated outside the preferred period."
                    )
        else:
            # TimeOfDayPreference.ANY: allocate directly in chronological order
            _allocate_from_slots(current_free_slots)

        if remaining_goal_mins > 0:
            warnings.append(
                f"Could not fully schedule '{goal.task_name}'. Requested {goal.target_duration_mins} mins, "
                f"allocated {goal.target_duration_mins - remaining_goal_mins} mins "
                f"(shortfall of {remaining_goal_mins} mins)."
            )

    # Sort all allocated sessions chronologically
    sorted_sessions = sorted(allocated_sessions, key=lambda s: s.start)
    allocated_mins = sum(s.duration_mins for s in sorted_sessions)
    is_feasible = (allocated_mins == total_target_mins)

    if not is_feasible:
        shortfall = total_target_mins - allocated_mins
        warnings.append(
            f"Schedule proposal is infeasible: requested {total_target_mins} mins total, "
            f"allocated {allocated_mins} mins (overall shortfall of {shortfall} mins)."
        )

    # 6. Verify safety invariants before returning
    _verify_safety_invariants(
        sessions=sorted_sessions,
        occupied_intervals=all_occupied_list,
        planning_start=planning_start,
        planning_end=planning_end,
        min_break_mins=min_break_mins,
        max_daily_mins=max_daily_mins,
        cutoff_time=cutoff_time,
        deadlines=deadlines,
    )

    return ScheduleProposal(
        sessions=sorted_sessions,
        allocated_mins=allocated_mins,
        target_mins=total_target_mins,
        is_feasible=is_feasible,
        warnings=warnings,
        explanation="",
        status=ApprovalStatus.PENDING_APPROVAL,
    )
