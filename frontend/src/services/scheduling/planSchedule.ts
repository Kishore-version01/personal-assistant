/**
 * Scheduling Orchestrator (Phase 3a).
 *
 * Coordinates parsing, window generation, occupancy assembly, engine execution,
 * and draft mapping into an atomic, read-only workflow.
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Zero writes: Never writes to SQLite, never schedules notifications, never creates proposals.
 * 2. Injected time & sources: nowMs and getOffsetMinutes are explicitly passed.
 * 3. Never throws: Catches all errors and returns { ok: false, code, message }.
 */

import { solveSchedule } from '../../scheduler/solver';
import { SolveScheduleInput, TimeIntervalMs } from '../../scheduler/types';
import type { CalendarService } from '../calendarService';
import { parseScheduleCommand } from './commandParser';
import { mapToScheduleDraft, ScheduleDraft } from './draftMapper';
import { buildScheduleWindow } from './intentBuilder';
import {
  assembleOccupiedIntervals,
  createCalendarOccupancyAdapter,
  OccupancySources,
} from './occupancy';
import { defaultGetOffsetMinutes, OffsetMinutesFn } from './time';

export interface PlanScheduleDependencies {
  getOffsetMinutes?: OffsetMinutesFn;
  occupancySources?: OccupancySources;
  calendarService?: Pick<CalendarService, 'getBusySlots'>;
  enableCalendarSync?: boolean;
}

export type PlanScheduleResult =
  | { ok: true; draft: ScheduleDraft }
  | { ok: false; code: string; message: string };

export async function planSchedule(
  text: string,
  nowMs: number,
  deps: PlanScheduleDependencies = {}
): Promise<PlanScheduleResult> {
  try {
    const getOffset = deps.getOffsetMinutes ?? defaultGetOffsetMinutes;

    // 1. Parse text command
    const parseResult = parseScheduleCommand(text, nowMs, getOffset);
    if (!parseResult.ok) {
      return { ok: false, code: parseResult.code, message: parseResult.message };
    }

    // 2. Build planning window & constraints
    const windowResult = buildScheduleWindow(parseResult, nowMs, getOffset);
    if (!windowResult.ok) {
      return { ok: false, code: windowResult.code, message: windowResult.message };
    }

    // 3. Assemble occupied intervals from injected sources
    let occupiedIntervals: TimeIntervalMs[] = [];
    let unparseableCount = 0;
    const shouldAttachCalendar =
      Boolean(deps.calendarService) && deps.enableCalendarSync !== false;
    const effectiveSources: OccupancySources | undefined = deps.occupancySources
      ? shouldAttachCalendar && !deps.occupancySources.listCalendarBusySlots && deps.calendarService
        ? {
            ...deps.occupancySources,
            listCalendarBusySlots: createCalendarOccupancyAdapter(deps.calendarService),
          }
        : deps.occupancySources
      : shouldAttachCalendar && deps.calendarService
      ? {
          listActiveReminders: async () => [],
          listOpenProposals: async () => [],
          listCalendarBusySlots: createCalendarOccupancyAdapter(deps.calendarService),
        }
      : undefined;

    if (effectiveSources) {
      const occ = await assembleOccupiedIntervals(
        effectiveSources,
        windowResult.startMs,
        windowResult.endMs
      );
      occupiedIntervals = occ.intervals;
      unparseableCount = occ.unparseableCount;
    }

    const builderWarnings = [...windowResult.builderWarnings];
    if (unparseableCount > 0) {
      builderWarnings.push(
        `${unparseableCount} busy event(s) had unparseable timestamps and were ignored.`
      );
    }

    // 4. Construct engine input
    const solveInput: SolveScheduleInput = {
      goals: [
        {
          taskName: parseResult.taskName,
          targetDurationMins: parseResult.targetDurationMins,
          priority: parseResult.priority,
          preferredTimeOfDay: parseResult.preferredTimeOfDay,
        },
      ],
      constraints: windowResult.constraints,
      occupiedIntervals,
      planningStartMs: windowResult.startMs,
      planningEndMs: windowResult.endMs,
      planningStartOffsetMinutes: windowResult.offsetAtStart,
      planningEndOffsetMinutes: windowResult.offsetAtEnd,
    };

    // 5. Execute pure engine solver
    let engineResult;
    try {
      engineResult = solveSchedule(solveInput);
    } catch (err: any) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: err?.message || 'Scheduling engine rejected the input.',
      };
    }

    // 6. Map engine result to proposal draft
    const draftResult = mapToScheduleDraft(engineResult, builderWarnings);
    if (!draftResult.ok) {
      return { ok: false, code: draftResult.code, message: draftResult.message };
    }

    return { ok: true, draft: draftResult.draft };
  } catch (err: any) {
    return {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: err?.message || 'An unexpected error occurred during scheduling planning.',
    };
  }
}
