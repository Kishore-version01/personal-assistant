/**
 * Pure Deterministic Hybrid Scheduling Solver (Phase 2b).
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Zero external dependencies: Pure TypeScript, no react-native, expo, SQLite, or network.
 * 2. Explicit Time Contract: Epoch milliseconds and explicit offset in minutes.
 * 3. Exact mathematical parity with local/agent/reasoning/solver.py.
 */

import {
  findAvailableSlotsMs,
  findConflictsMs,
  intervalsOverlapMs,
  mergeIntervalsMs,
} from './conflicts';
import {
  ProposedSessionMs,
  ScheduleConstraint,
  ScheduleGoal,
  ScheduleInputValidationError,
  ScheduleProposalResult,
  SolveScheduleInput,
  TimeIntervalMs,
  TimeOfDayPreference,
} from './types';

export const DEFAULT_MAX_SESSION_MINS = 120;
export const DEFAULT_MIN_SESSION_MINS = 15;

interface ParsedTime {
  hours: number;
  minutes: number;
}

export function parseTimeStr(timeStr: string): ParsedTime | null {
  if (typeof timeStr !== 'string') {
    return null;
  }
  const trimmed = timeStr.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parts = trimmed.split(':');
  if (parts.length < 1 || parts.length > 2) {
    return null;
  }
  if (parts[0].trim().length === 0 || (parts.length > 1 && parts[1].trim().length === 0)) {
    return null;
  }
  const h = Number(parts[0]);
  const m = parts.length > 1 ? Number(parts[1]) : 0;
  if (!Number.isInteger(h) || !Number.isInteger(m)) {
    return null;
  }
  if (h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  return { hours: h, minutes: m };
}

export function formatIsoWithOffset(epochMs: number, offsetMinutes: number): string {
  const localDate = new Date(epochMs + offsetMinutes * 60000);
  const year = localDate.getUTCFullYear();
  const month = String(localDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(localDate.getUTCDate()).padStart(2, '0');
  const hours = String(localDate.getUTCHours()).padStart(2, '0');
  const minutes = String(localDate.getUTCMinutes()).padStart(2, '0');
  const seconds = String(localDate.getUTCSeconds()).padStart(2, '0');

  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMinutes);
  const offH = String(Math.floor(absOffset / 60)).padStart(2, '0');
  const offM = String(absOffset % 60).padStart(2, '0');

  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${sign}${offH}:${offM}`;
}

const TIME_OF_DAY_RANGES: Record<
  Exclude<TimeOfDayPreference, 'ANY'>,
  { start: ParsedTime; end: ParsedTime }
> = {
  MORNING: { start: { hours: 6, minutes: 0 }, end: { hours: 12, minutes: 0 } },
  AFTERNOON: { start: { hours: 12, minutes: 0 }, end: { hours: 17, minutes: 0 } },
  EVENING: { start: { hours: 17, minutes: 0 }, end: { hours: 22, minutes: 0 } },
};

const PRIORITY_WEIGHTS: Record<ScheduleGoal['priority'], number> = {
  HIGH: 0,
  MEDIUM: 1,
  LOW: 2,
};

function validateInput(input: SolveScheduleInput): void {
  if (typeof input !== 'object' || input === null) {
    throw new ScheduleInputValidationError('Input must be a valid object.');
  }

  if (typeof input.planningStartMs !== 'number' || !Number.isFinite(input.planningStartMs)) {
    throw new ScheduleInputValidationError('planningStartMs must be a finite number.');
  }
  if (typeof input.planningEndMs !== 'number' || !Number.isFinite(input.planningEndMs)) {
    throw new ScheduleInputValidationError('planningEndMs must be a finite number.');
  }
  if (
    typeof input.planningStartOffsetMinutes !== 'number' ||
    !Number.isFinite(input.planningStartOffsetMinutes)
  ) {
    throw new ScheduleInputValidationError('planningStartOffsetMinutes must be a finite number.');
  }
  if (
    typeof input.planningEndOffsetMinutes !== 'number' ||
    !Number.isFinite(input.planningEndOffsetMinutes)
  ) {
    throw new ScheduleInputValidationError('planningEndOffsetMinutes must be a finite number.');
  }

  if (input.planningEndMs <= input.planningStartMs) {
    throw new ScheduleInputValidationError(
      `planning_end (${input.planningEndMs}) must be strictly after planning_start (${input.planningStartMs}).`
    );
  }

  if (input.planningStartOffsetMinutes !== input.planningEndOffsetMinutes) {
    throw new ScheduleInputValidationError(
      'planning_start and planning_end must have compatible timezone offsets.'
    );
  }

  if (!Array.isArray(input.goals) || input.goals.length === 0) {
    throw new ScheduleInputValidationError(
      'ExtractedPlanningIntent must contain at least one ScheduleGoal to solve.'
    );
  }

  for (const g of input.goals) {
    if (typeof g.taskName !== 'string' || g.taskName.trim().length === 0) {
      throw new ScheduleInputValidationError('Goal taskName must be a non-empty string.');
    }
    if (
      typeof g.targetDurationMins !== 'number' ||
      typeof g.targetDurationMins === 'boolean' ||
      !Number.isInteger(g.targetDurationMins) ||
      g.targetDurationMins <= 0
    ) {
      throw new ScheduleInputValidationError(
        `Goal targetDurationMins must be a positive integer, got ${g.targetDurationMins}.`
      );
    }
    if (!['HIGH', 'MEDIUM', 'LOW'].includes(g.priority)) {
      throw new ScheduleInputValidationError(`Invalid goal priority: ${g.priority}.`);
    }
    if (!['MORNING', 'AFTERNOON', 'EVENING', 'ANY'].includes(g.preferredTimeOfDay)) {
      throw new ScheduleInputValidationError(
        `Invalid goal preferredTimeOfDay: ${g.preferredTimeOfDay}.`
      );
    }
  }

  if (!Array.isArray(input.constraints)) {
    throw new ScheduleInputValidationError('constraints must be an array.');
  }

  for (const c of input.constraints) {
    if (typeof c !== 'object' || c === null || !('type' in c)) {
      throw new ScheduleInputValidationError('Each constraint must be an object with a type.');
    }
    switch (c.type) {
      case 'MIN_BREAK_MINS':
        if (
          typeof c.minutes !== 'number' ||
          typeof c.minutes === 'boolean' ||
          !Number.isInteger(c.minutes) ||
          c.minutes <= 0
        ) {
          throw new ScheduleInputValidationError(
            `MIN_BREAK_MINS minutes must be a positive integer, got ${c.minutes}.`
          );
        }
        break;
      case 'MAX_DAILY_MINS':
        if (
          typeof c.minutes !== 'number' ||
          typeof c.minutes === 'boolean' ||
          !Number.isInteger(c.minutes) ||
          c.minutes <= 0
        ) {
          throw new ScheduleInputValidationError(
            `MAX_DAILY_MINS minutes must be a positive integer, got ${c.minutes}.`
          );
        }
        break;
      case 'CUTOFF_TIME':
        if (typeof c.cutoff !== 'string' || parseTimeStr(c.cutoff) === null) {
          throw new ScheduleInputValidationError(
            `CUTOFF_TIME cutoff must be a valid HH:MM string, got ${c.cutoff}.`
          );
        }
        break;
      case 'HARD_DEADLINE':
        if (typeof c.deadlineMs !== 'number' || !Number.isFinite(c.deadlineMs)) {
          throw new ScheduleInputValidationError(
            `HARD_DEADLINE deadlineMs must be a finite number, got ${c.deadlineMs}.`
          );
        }
        break;
      case 'UNAVAILABLE_WINDOW':
        if (c.windowType === 'absolute') {
          if (
            typeof c.startMs !== 'number' ||
            typeof c.endMs !== 'number' ||
            !Number.isFinite(c.startMs) ||
            !Number.isFinite(c.endMs) ||
            c.endMs <= c.startMs
          ) {
            throw new ScheduleInputValidationError(
              `UNAVAILABLE_WINDOW absolute startMs and endMs must be finite with endMs > startMs.`
            );
          }
        } else if (c.windowType === 'weekday') {
          if (
            typeof c.weekday !== 'number' ||
            typeof c.weekday === 'boolean' ||
            !Number.isInteger(c.weekday) ||
            c.weekday < 0 ||
            c.weekday > 6
          ) {
            throw new ScheduleInputValidationError(
              `UNAVAILABLE_WINDOW weekday must be an integer between 0 and 6, got ${c.weekday}.`
            );
          }
          const sParsed = parseTimeStr(c.start);
          const eParsed = parseTimeStr(c.end);
          if (!sParsed || !eParsed) {
            throw new ScheduleInputValidationError(
              `UNAVAILABLE_WINDOW weekday start and end must be valid HH:MM strings.`
            );
          }
          const sMin = sParsed.hours * 60 + sParsed.minutes;
          const eMin = eParsed.hours * 60 + eParsed.minutes;
          if (eMin <= sMin) {
            throw new ScheduleInputValidationError(
              `UNAVAILABLE_WINDOW weekday end must be strictly after start, got start=${c.start}, end=${c.end}.`
            );
          }
        } else {
          throw new ScheduleInputValidationError(
            `Unknown UNAVAILABLE_WINDOW windowType: ${(c as any).windowType}.`
          );
        }
        break;
      default:
        throw new ScheduleInputValidationError(
          `Unknown constraint type: ${(c as any).type}.`
        );
    }
  }

  if (typeof input.maxSessionMins !== 'undefined') {
    if (
      typeof input.maxSessionMins !== 'number' ||
      typeof input.maxSessionMins === 'boolean' ||
      !Number.isInteger(input.maxSessionMins) ||
      input.maxSessionMins <= 0
    ) {
      throw new ScheduleInputValidationError(
        `maxSessionMins must be a positive integer, got ${input.maxSessionMins}.`
      );
    }
  }

  if (typeof input.minSessionMins !== 'undefined') {
    if (
      typeof input.minSessionMins !== 'number' ||
      typeof input.minSessionMins === 'boolean' ||
      !Number.isInteger(input.minSessionMins) ||
      input.minSessionMins < 0
    ) {
      throw new ScheduleInputValidationError(
        `minSessionMins must be a non-negative integer, got ${input.minSessionMins}.`
      );
    }
  }
}

function parseUnavailableWindows(
  constraints: ScheduleConstraint[],
  planningStartMs: number,
  planningEndMs: number,
  offsetMinutes: number
): TimeIntervalMs[] {
  const unavailable: TimeIntervalMs[] = [];
  const offsetMs = offsetMinutes * 60000;

  for (const c of constraints) {
    if (c.type !== 'UNAVAILABLE_WINDOW') {
      continue;
    }

    if (c.windowType === 'absolute') {
      if (
        c.endMs > c.startMs &&
        intervalsOverlapMs(
          { startMs: c.startMs, endMs: c.endMs },
          { startMs: planningStartMs, endMs: planningEndMs }
        )
      ) {
        const clippedStart = Math.max(c.startMs, planningStartMs);
        const clippedEnd = Math.min(c.endMs, planningEndMs);
        if (clippedEnd > clippedStart) {
          unavailable.push({
            startMs: clippedStart,
            endMs: clippedEnd,
            label: c.label || 'Unavailable window',
          });
        }
      }
    } else if (c.windowType === 'weekday') {
      const sParsed = parseTimeStr(c.start)!;
      const eParsed = parseTimeStr(c.end)!;
      const sTimeOfDayMs = (sParsed.hours * 60 + sParsed.minutes) * 60000;
      const eTimeOfDayMs = (eParsed.hours * 60 + eParsed.minutes) * 60000;

      const startLocalDay = Math.floor((planningStartMs + offsetMs) / 86400000);
      const endLocalDay = Math.floor((planningEndMs + offsetMs) / 86400000);

      for (let day = startLocalDay; day <= endLocalDay; day++) {
        const dayWeekday = ((day + 3) % 7 + 7) % 7;
        if (dayWeekday === c.weekday) {
          const sDtMs = day * 86400000 + sTimeOfDayMs - offsetMs;
          const eDtMs = day * 86400000 + eTimeOfDayMs - offsetMs;
          const clippedStart = Math.max(sDtMs, planningStartMs);
          const clippedEnd = Math.min(eDtMs, planningEndMs);
          if (clippedEnd > clippedStart) {
            unavailable.push({
              startMs: clippedStart,
              endMs: clippedEnd,
              label: c.label || `Unavailable weekday ${c.weekday}`,
            });
          }
        }
      }
    }
  }

  return unavailable;
}

function verifySafetyInvariants(
  sessions: ProposedSessionMs[],
  allOccupied: TimeIntervalMs[],
  planningStartMs: number,
  planningEndMs: number,
  minBreakMins: number,
  maxDailyMins: number | null,
  cutoffTime: ParsedTime | null,
  deadlines: Map<string, number>,
  offsetMinutes: number
): void {
  const offsetMs = offsetMinutes * 60000;

  // 1. Planning window containment & duration equality
  for (const s of sessions) {
    if (s.startMs < planningStartMs || s.endMs > planningEndMs) {
      throw new Error(
        `Invariant violation: Session ${s.taskName} [${s.startMs}, ${s.endMs}) falls outside planning window [${planningStartMs}, ${planningEndMs}).`
      );
    }
    const expectedMins = Math.floor((s.endMs - s.startMs) / 60000);
    if (s.durationMins !== expectedMins) {
      throw new Error(
        `Invariant violation: Session duration mismatch ${s.durationMins} != ${expectedMins}.`
      );
    }
  }

  // 2. No session-to-session overlap
  const sessionIntervals: TimeIntervalMs[] = sessions.map((s) => ({
    startMs: s.startMs,
    endMs: s.endMs,
    label: s.taskName,
  }));
  const conflicts = findConflictsMs(sessionIntervals);
  if (conflicts.length > 0) {
    throw new Error(`Invariant violation: Generated sessions overlap: ${JSON.stringify(conflicts)}`);
  }

  // 3. No session-to-occupied overlap
  for (const sIv of sessionIntervals) {
    for (const occ of allOccupied) {
      if (intervalsOverlapMs(sIv, occ)) {
        throw new Error(
          `Invariant violation: Session [${sIv.startMs}, ${sIv.endMs}) overlaps occupied interval [${occ.startMs}, ${occ.endMs}).`
        );
      }
    }
  }

  // 4. Break buffer guarantee
  if (minBreakMins > 0 && sessions.length > 1) {
    const sortedS = [...sessions].sort((a, b) => a.startMs - b.startMs);
    const minBreakMs = minBreakMins * 60000;
    for (let i = 0; i < sortedS.length - 1; i++) {
      const gap = sortedS[i + 1].startMs - sortedS[i].endMs;
      if (gap < minBreakMs) {
        throw new Error(
          `Invariant violation: Minimum break violated between ${sortedS[i].taskName} and ${sortedS[i + 1].taskName} (gap ${gap} < ${minBreakMs}).`
        );
      }
    }
  }

  // 5. Cutoff guarantee
  if (cutoffTime !== null) {
    for (const s of sessions) {
      const sDay = Math.floor((s.startMs + offsetMs) / 86400000);
      const cutoffMs =
        sDay * 86400000 + (cutoffTime.hours * 60 + cutoffTime.minutes) * 60000 - offsetMs;
      if (s.endMs > cutoffMs) {
        throw new Error(
          `Invariant violation: Session ends at ${s.endMs}, which exceeds cutoff ${cutoffMs}.`
        );
      }
    }
  }

  // 6. Daily maximum guarantee
  if (maxDailyMins !== null) {
    const dailySums = new Map<number, number>();
    for (const s of sessions) {
      const sDay = Math.floor((s.startMs + offsetMs) / 86400000);
      dailySums.set(sDay, (dailySums.get(sDay) || 0) + s.durationMins);
    }
    for (const [day, total] of dailySums.entries()) {
      if (total > maxDailyMins) {
        throw new Error(
          `Invariant violation: Daily maximum exceeded on day ${day}: ${total} > ${maxDailyMins}.`
        );
      }
    }
  }

  // 7. Deadline guarantee
  if (deadlines.size > 0) {
    for (const s of sessions) {
      const dl = deadlines.get(s.taskName) ?? deadlines.get('__ALL__');
      if (typeof dl === 'number' && s.endMs > dl) {
        throw new Error(
          `Invariant violation: Session for '${s.taskName}' ends at ${s.endMs}, exceeding deadline ${dl}.`
        );
      }
    }
  }
}

export function solveSchedule(input: SolveScheduleInput): ScheduleProposalResult {
  validateInput(input);

  const planningStartMs = input.planningStartMs;
  const planningEndMs = input.planningEndMs;
  const offsetMinutes = input.planningStartOffsetMinutes;
  const offsetMs = offsetMinutes * 60000;
  const maxSessionMins = input.maxSessionMins ?? DEFAULT_MAX_SESSION_MINS;
  const minSessionMins = input.minSessionMins ?? DEFAULT_MIN_SESSION_MINS;

  const warnings: string[] = [];

  // Extract constraints with collision rules
  let minBreakMins = 0;
  let maxDailyMins: number | null = null;
  let cutoffTime: ParsedTime | null = null;
  const deadlines = new Map<string, number>();

  for (const c of input.constraints) {
    switch (c.type) {
      case 'MIN_BREAK_MINS':
        if (c.minutes > 0) {
          minBreakMins = Math.max(minBreakMins, c.minutes);
        }
        break;
      case 'MAX_DAILY_MINS':
        if (c.minutes > 0) {
          maxDailyMins = maxDailyMins === null ? c.minutes : Math.min(maxDailyMins, c.minutes);
        }
        break;
      case 'CUTOFF_TIME': {
        const parsed = parseTimeStr(c.cutoff);
        if (parsed) {
          cutoffTime = parsed;
        }
        break;
      }
      case 'HARD_DEADLINE': {
        const target = c.targetTask || '__ALL__';
        deadlines.set(target, c.deadlineMs);
        break;
      }
    }
  }

  // Combine occupied intervals with UNAVAILABLE_WINDOW constraints
  const unavailableIntervals = parseUnavailableWindows(
    input.constraints,
    planningStartMs,
    planningEndMs,
    offsetMinutes
  );
  const allOccupiedList: TimeIntervalMs[] = [...input.occupiedIntervals, ...unavailableIntervals];

  // Clip all occupied blocks to planning window and merge
  const clippedOccupied: TimeIntervalMs[] = [];
  for (const occ of allOccupiedList) {
    if (occ.endMs <= planningStartMs || occ.startMs >= planningEndMs) {
      continue;
    }
    const cStart = Math.max(occ.startMs, planningStartMs);
    const cEnd = Math.min(occ.endMs, planningEndMs);
    if (cEnd > cStart) {
      clippedOccupied.push({
        startMs: cStart,
        endMs: cEnd,
        label: occ.label,
      });
    }
  }

  const mergedOccupied = mergeIntervalsMs(clippedOccupied);

  // Sort goals by priority (HIGH -> MEDIUM -> LOW), preserving tie order
  const indexedGoals = input.goals.map((goal, index) => ({ goal, index }));
  indexedGoals.sort((a, b) => {
    const weightA = PRIORITY_WEIGHTS[a.goal.priority] ?? 1;
    const weightB = PRIORITY_WEIGHTS[b.goal.priority] ?? 1;
    if (weightA !== weightB) {
      return weightA - weightB;
    }
    return a.index - b.index;
  });
  const sortedGoals = indexedGoals.map((item) => item.goal);

  const totalTargetMins = sortedGoals.reduce((sum, g) => sum + g.targetDurationMins, 0);
  const allocatedSessions: ProposedSessionMs[] = [];
  const dailyAllocatedMins = new Map<number, number>();

  // Buffer used by scheduled sessions to prevent overlaps and enforce breaks
  const busyBlocks: TimeIntervalMs[] = [...mergedOccupied];

  for (const goal of sortedGoals) {
    let remainingGoalMins = goal.targetDurationMins;
    const taskDeadline = deadlines.get(goal.taskName) ?? deadlines.get('__ALL__');

    if (typeof taskDeadline === 'number' && taskDeadline <= planningStartMs) {
      warnings.push(
        `Deadline ${formatIsoWithOffset(taskDeadline, offsetMinutes)} for '${goal.taskName}' is on or before planning start (${formatIsoWithOffset(planningStartMs, offsetMinutes)}). No time could be allocated.`
      );
      continue;
    }

    const effectiveGoalEnd =
      typeof taskDeadline === 'number'
        ? Math.min(planningEndMs, taskDeadline)
        : planningEndMs;

    const allocateFromSlots = (candidateSlots: TimeIntervalMs[]): void => {
      for (const slot of candidateSlots) {
        if (remainingGoalMins <= 0) {
          break;
        }

        let currStart = slot.startMs;
        while (currStart < slot.endMs && remainingGoalMins > 0) {
          const currLocalDay = Math.floor((currStart + offsetMs) / 86400000);
          const nextDayEpochMs = (currLocalDay + 1) * 86400000 - offsetMs;

          // Apply Cutoff Time Constraint
          let dayCutoff = nextDayEpochMs;
          if (cutoffTime !== null) {
            const cutoffEpochMs =
              currLocalDay * 86400000 +
              (cutoffTime.hours * 60 + cutoffTime.minutes) * 60000 -
              offsetMs;
            if (currStart >= cutoffEpochMs) {
              currStart = nextDayEpochMs;
              continue;
            }
            dayCutoff = Math.min(nextDayEpochMs, cutoffEpochMs);
          }

          const maxEnd = Math.min(slot.endMs, dayCutoff);
          if (currStart >= maxEnd) {
            currStart = nextDayEpochMs;
            continue;
          }

          // Apply Daily Maximum Constraint
          let dayRem = remainingGoalMins;
          if (maxDailyMins !== null) {
            const dayAllocated = dailyAllocatedMins.get(currLocalDay) || 0;
            dayRem = maxDailyMins - dayAllocated;
            if (dayRem <= 0) {
              currStart = nextDayEpochMs;
              continue;
            }
          }

          const availableMins = Math.floor((maxEnd - currStart) / 60000);
          if (availableMins <= 0) {
            currStart = nextDayEpochMs;
            continue;
          }

          // Determine session duration
          const sessionDuration = Math.min(
            availableMins,
            remainingGoalMins,
            dayRem,
            maxSessionMins
          );

          // Minimum session size check:
          const isExactRemainder = sessionDuration === remainingGoalMins;
          if (sessionDuration < minSessionMins && !isExactRemainder) {
            currStart = nextDayEpochMs;
            continue;
          }

          if (sessionDuration <= 0) {
            currStart = nextDayEpochMs;
            continue;
          }

          const sessionEnd = currStart + sessionDuration * 60000;
          allocatedSessions.push({
            taskName: goal.taskName,
            startMs: currStart,
            endMs: sessionEnd,
            durationMins: sessionDuration,
          });

          remainingGoalMins -= sessionDuration;
          dailyAllocatedMins.set(
            currLocalDay,
            (dailyAllocatedMins.get(currLocalDay) || 0) + sessionDuration
          );

          // Add busy block for this session + minimum break buffer
          const breakDeltaMs = minBreakMins > 0 ? minBreakMins * 60000 : 0;
          const blockEnd = Math.min(planningEndMs, sessionEnd + breakDeltaMs);
          busyBlocks.push({
            startMs: currStart,
            endMs: blockEnd,
            label: `Session ${goal.taskName} + break`,
          });

          // Advance currStart past the session plus break
          currStart = sessionEnd + breakDeltaMs;
        }
      }
    };

    const currentFreeSlots = findAvailableSlotsMs(
      busyBlocks,
      planningStartMs,
      effectiveGoalEnd,
      0
    );

    const timeRange =
      goal.preferredTimeOfDay !== 'ANY' ? TIME_OF_DAY_RANGES[goal.preferredTimeOfDay] : null;

    if (timeRange !== null) {
      const prefSlots: TimeIntervalMs[] = [];
      const nonPrefSlots: TimeIntervalMs[] = [];

      for (const slot of currentFreeSlots) {
        const slotLocalDay = Math.floor((slot.startMs + offsetMs) / 86400000);
        const tStartMs =
          slotLocalDay * 86400000 +
          (timeRange.start.hours * 60 + timeRange.start.minutes) * 60000 -
          offsetMs;
        const tEndMs =
          slotLocalDay * 86400000 +
          (timeRange.end.hours * 60 + timeRange.end.minutes) * 60000 -
          offsetMs;

        const interStart = Math.max(slot.startMs, tStartMs);
        const interEnd = Math.min(slot.endMs, tEndMs);

        if (interStart < interEnd) {
          prefSlots.push({ startMs: interStart, endMs: interEnd });
          if (slot.startMs < interStart) {
            nonPrefSlots.push({ startMs: slot.startMs, endMs: interStart });
          }
          if (interEnd < slot.endMs) {
            nonPrefSlots.push({ startMs: interEnd, endMs: slot.endMs });
          }
        } else {
          nonPrefSlots.push(slot);
        }
      }

      // Phase A: Allocate from preferred time slots
      allocateFromSlots(prefSlots);

      // Phase B: Fall back to non-preferred time slots if target not satisfied
      if (remainingGoalMins > 0) {
        const allocatedBefore = goal.targetDurationMins - remainingGoalMins;
        const refreshedFree = findAvailableSlotsMs(
          busyBlocks,
          planningStartMs,
          effectiveGoalEnd,
          0
        );
        allocateFromSlots(refreshedFree);
        const allocatedAfter = goal.targetDurationMins - remainingGoalMins;
        if (allocatedAfter > allocatedBefore) {
          warnings.push(
            `Preferred ${goal.preferredTimeOfDay.toLowerCase()} availability was insufficient for '${goal.taskName}'; some time was allocated outside the preferred period.`
          );
        }
      }
    } else {
      // ANY preference: allocate directly
      allocateFromSlots(currentFreeSlots);
    }

    if (remainingGoalMins > 0) {
      warnings.push(
        `Could not fully schedule '${goal.taskName}'. Requested ${goal.targetDurationMins} mins, allocated ${goal.targetDurationMins - remainingGoalMins} mins (shortfall of ${remainingGoalMins} mins).`
      );
    }
  }

  // Sort sessions chronologically
  const sortedSessions = [...allocatedSessions].sort((a, b) => a.startMs - b.startMs);
  const allocatedMins = sortedSessions.reduce((sum, s) => sum + s.durationMins, 0);
  const isFeasible = allocatedMins === totalTargetMins;

  if (!isFeasible) {
    const shortfall = totalTargetMins - allocatedMins;
    warnings.push(
      `Schedule proposal is infeasible: requested ${totalTargetMins} mins total, allocated ${allocatedMins} mins (overall shortfall of ${shortfall} mins).`
    );
  }

  verifySafetyInvariants(
    sortedSessions,
    allOccupiedList,
    planningStartMs,
    planningEndMs,
    minBreakMins,
    maxDailyMins,
    cutoffTime,
    deadlines,
    offsetMinutes
  );

  return {
    sessions: sortedSessions,
    allocatedMins,
    targetMins: totalTargetMins,
    isFeasible,
    warnings,
  };
}
