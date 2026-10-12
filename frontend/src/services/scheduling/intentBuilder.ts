/**
 * Pure Schedule Intent and Window Builder (Phase 3a).
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Zero external dependencies: Pure TypeScript.
 * 2. Explicit clock & timezone injection.
 * 3. Never throws: Returns { ok: false, code, message }.
 */

import { ScheduleConstraint, SolveScheduleInput } from '../../scheduler/types';
import { ParsedScheduleCommand } from './commandParser';
import {
  DEFAULT_DAY_END_MIN,
  DEFAULT_DAY_START_MIN,
  getLocalDayEndMs,
  getLocalDayIndex,
  getLocalDayStartMs,
  getLocalTimeMs,
  MAX_WINDOW_DAYS,
  OffsetMinutesFn,
  PLAN_START_ROUND_MINS,
  roundUpToMinutes,
} from './time';

export interface ScheduleWindowResult {
  startMs: number;
  endMs: number;
  offsetAtStart: number;
  offsetAtEnd: number;
  constraints: ScheduleConstraint[];
  builderWarnings: string[];
}

export type BuildScheduleWindowResult =
  | ({ ok: true } & ScheduleWindowResult)
  | { ok: false; code: string; message: string };

export function buildScheduleWindow(
  command: ParsedScheduleCommand,
  nowMs: number,
  getOffsetMinutes: OffsetMinutesFn
): BuildScheduleWindowResult {
  let startMs: number;
  const nowOffset = getOffsetMinutes(nowMs);
  const nowDay = getLocalDayIndex(nowMs, nowOffset);

  if (command.dayScope === 'tomorrow') {
    const tomorrowDay = nowDay + 1;
    const estTomorrowStartMs = getLocalDayStartMs(tomorrowDay, nowOffset);
    const tomorrowOffset = getOffsetMinutes(estTomorrowStartMs);
    startMs = getLocalDayStartMs(tomorrowDay, tomorrowOffset);
  } else {
    // 'today' or 'this_week'
    startMs = roundUpToMinutes(nowMs, PLAN_START_ROUND_MINS);
  }

  let endMs: number;
  if (command.deadlineMs !== undefined) {
    if (command.deadlineMs <= startMs) {
      return {
        ok: false,
        code: 'DEADLINE_PASSED',
        message: 'Deadline is on or before planning start time.',
      };
    }
    const dlOffset = getOffsetMinutes(command.deadlineMs);
    const dlDay = getLocalDayIndex(command.deadlineMs, dlOffset);
    endMs = getLocalDayEndMs(dlDay, dlOffset);
  } else {
    if (command.dayScope === 'today') {
      endMs = getLocalDayEndMs(nowDay, nowOffset);
    } else if (command.dayScope === 'tomorrow') {
      const tomorrowDay = nowDay + 1;
      const tomorrowOffset = getOffsetMinutes(startMs);
      endMs = getLocalDayEndMs(tomorrowDay, tomorrowOffset);
    } else {
      // 'this_week': 7 local days from start day
      const startOffset = getOffsetMinutes(startMs);
      const startDay = getLocalDayIndex(startMs, startOffset);
      const endDay = startDay + 7;
      endMs = getLocalDayStartMs(endDay, startOffset);
    }
  }

  if (endMs <= startMs) {
    return {
      ok: false,
      code: 'DEADLINE_PASSED',
      message: 'Planning window end is on or before start time.',
    };
  }

  if (endMs - startMs > MAX_WINDOW_DAYS * 86400000) {
    return {
      ok: false,
      code: 'WINDOW_TOO_LONG',
      message: `Planning window exceeds maximum of ${MAX_WINDOW_DAYS} days.`,
    };
  }

  const offsetAtStart = getOffsetMinutes(startMs);
  const offsetAtEnd = getOffsetMinutes(endMs);

  if (offsetAtStart !== offsetAtEnd) {
    return {
      ok: false,
      code: 'DST_CROSSING',
      message: 'window crosses a clock change; choose a shorter range',
    };
  }

  const constraints: ScheduleConstraint[] = [];
  const builderWarnings: string[] = [];

  // 1. Add Hard Deadline if specified
  if (command.deadlineMs !== undefined) {
    constraints.push({
      type: 'HARD_DEADLINE',
      deadlineMs: command.deadlineMs,
    });
  }

  // 2. Add Quiet Hours for each overlapping local date
  const startDay = getLocalDayIndex(startMs, offsetAtStart);
  for (let d = startDay; getLocalDayStartMs(d, offsetAtStart) < endMs; d++) {
    // Morning quiet hours: [00:00, day_start)
    const mornStart = getLocalDayStartMs(d, offsetAtStart);
    const mornEnd = getLocalTimeMs(d, DEFAULT_DAY_START_MIN, offsetAtStart);
    const clippedMornStart = Math.max(mornStart, startMs);
    const clippedMornEnd = Math.min(mornEnd, endMs);
    if (clippedMornEnd > clippedMornStart) {
      constraints.push({
        type: 'UNAVAILABLE_WINDOW',
        windowType: 'absolute',
        startMs: clippedMornStart,
        endMs: clippedMornEnd,
        label: 'Quiet hours morning',
      });
    }

    // Evening quiet hours: [day_end, 24:00)
    const eveStart = getLocalTimeMs(d, DEFAULT_DAY_END_MIN, offsetAtStart);
    const eveEnd = getLocalDayEndMs(d, offsetAtStart);
    const clippedEveStart = Math.max(eveStart, startMs);
    const clippedEveEnd = Math.min(eveEnd, endMs);
    if (clippedEveEnd > clippedEveStart) {
      constraints.push({
        type: 'UNAVAILABLE_WINDOW',
        windowType: 'absolute',
        startMs: clippedEveStart,
        endMs: clippedEveEnd,
        label: 'Quiet hours evening',
      });
    }
  }

  builderWarnings.push('Quiet hours 22:00-08:00 excluded');

  return {
    ok: true,
    startMs,
    endMs,
    offsetAtStart,
    offsetAtEnd,
    constraints,
    builderWarnings,
  };
}

export type BuildScheduleIntentResult =
  | {
      ok: true;
      solveInput: SolveScheduleInput;
      builderWarnings: string[];
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export function buildScheduleIntent(
  command: ParsedScheduleCommand,
  nowMs: number,
  getOffsetMinutes: OffsetMinutesFn,
  occupiedIntervals: SolveScheduleInput['occupiedIntervals'] = []
): BuildScheduleIntentResult {
  const windowResult = buildScheduleWindow(command, nowMs, getOffsetMinutes);
  if (!windowResult.ok) {
    return { ok: false, code: windowResult.code, message: windowResult.message };
  }

  const solveInput: SolveScheduleInput = {
    goals: [
      {
        taskName: command.taskName,
        targetDurationMins: command.targetDurationMins,
        priority: command.priority,
        preferredTimeOfDay: command.preferredTimeOfDay,
      },
    ],
    constraints: windowResult.constraints,
    occupiedIntervals,
    planningStartMs: windowResult.startMs,
    planningEndMs: windowResult.endMs,
    planningStartOffsetMinutes: windowResult.offsetAtStart,
    planningEndOffsetMinutes: windowResult.offsetAtEnd,
  };

  return {
    ok: true,
    solveInput,
    builderWarnings: windowResult.builderWarnings,
  };
}
