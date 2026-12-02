/**
 * Assembly of occupied time intervals from local data sources (Phase 3a).
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Pure read-only assembly: Zero writes (no DB mutations, no notification scheduling).
 * 2. Injected sources: Functions take read-only providers.
 * 3. Any repository adapter imports are strictly isolated to this file.
 */

import { ReminderRepository } from '../../db/repositories/reminderRepository';
import { TimeIntervalMs } from '../../scheduler/types';
import type { CalendarService } from '../calendarService';
import { DEFAULT_REMINDER_BLOCK_MINS } from './time';

export interface ActiveReminderItem {
  id: string;
  title?: string;
  scheduled_at: string;
  duration_mins?: number;
  status: string;
}

export interface ProposedActionItem {
  type: string; // 'create_reminder' | 'create_scheduled_session' | string
  scheduled_at: string;
  duration_mins?: number;
}

export interface OpenProposalItem {
  id: string;
  status: string; // 'pending_approval' | 'approved' | 'executing'
  actions: ProposedActionItem[];
}

export interface CalendarBusySlotItem {
  startMs: number;
  endMs: number;
  label?: string;
}

export interface OccupancySources {
  listActiveReminders: () => Promise<ActiveReminderItem[]>;
  listOpenProposals: () => Promise<OpenProposalItem[]>;
  listCalendarBusySlots?: (startMs: number, endMs: number) => Promise<CalendarBusySlotItem[]>;
}

export interface AssembleOccupancyResult {
  intervals: TimeIntervalMs[];
  unparseableCount: number;
}

/**
 * Pure function to assemble and clip busy intervals from injected local sources.
 */
export async function assembleOccupiedIntervals(
  sources: OccupancySources,
  planningStartMs: number,
  planningEndMs: number
): Promise<AssembleOccupancyResult> {
  const intervals: TimeIntervalMs[] = [];
  let unparseableCount = 0;

  // 1. Process active reminders
  const reminders = await sources.listActiveReminders();
  for (const r of reminders) {
    if (r.status !== 'active') {
      continue;
    }
    const startMs = Date.parse(r.scheduled_at);
    if (isNaN(startMs)) {
      unparseableCount++;
      continue;
    }
    const durationMins = r.duration_mins ?? DEFAULT_REMINDER_BLOCK_MINS;
    const endMs = startMs + durationMins * 60000;

    const cStart = Math.max(startMs, planningStartMs);
    const cEnd = Math.min(endMs, planningEndMs);
    if (cEnd > cStart) {
      intervals.push({
        startMs: cStart,
        endMs: cEnd,
        label: r.title || 'Active reminder',
      });
    }
  }

  // 2. Process open proposals (pending_approval | approved | executing)
  const allowedProposalStatuses = new Set(['pending_approval', 'approved', 'executing']);
  const proposals = await sources.listOpenProposals();
  for (const p of proposals) {
    if (!allowedProposalStatuses.has(p.status)) {
      continue;
    }
    if (!Array.isArray(p.actions)) {
      continue;
    }
    for (const act of p.actions) {
      if (
        act.type === 'create_reminder' ||
        act.type === 'create_scheduled_session'
      ) {
        const startMs = Date.parse(act.scheduled_at);
        if (isNaN(startMs)) {
          unparseableCount++;
          continue;
        }
        const durationMins = act.duration_mins ?? DEFAULT_REMINDER_BLOCK_MINS;
        const endMs = startMs + durationMins * 60000;

        const cStart = Math.max(startMs, planningStartMs);
        const cEnd = Math.min(endMs, planningEndMs);
        if (cEnd > cStart) {
          intervals.push({
            startMs: cStart,
            endMs: cEnd,
            label: `Proposal action (${act.type})`,
          });
        }
      }
    }
  }

  // 3. Process optional device calendar busy slots (read-only, graceful degradation)
  if (sources.listCalendarBusySlots) {
    try {
      const busySlots = await sources.listCalendarBusySlots(planningStartMs, planningEndMs);
      if (Array.isArray(busySlots)) {
        for (const slot of busySlots) {
          if (
            !Number.isFinite(slot.startMs) ||
            !Number.isFinite(slot.endMs) ||
            slot.endMs <= slot.startMs
          ) {
            unparseableCount++;
            continue;
          }
          const cStart = Math.max(slot.startMs, planningStartMs);
          const cEnd = Math.min(slot.endMs, planningEndMs);
          if (cEnd > cStart) {
            intervals.push({
              startMs: cStart,
              endMs: cEnd,
              label: slot.label || 'Calendar event',
            });
          }
        }
      }
    } catch {
      // Graceful degradation: calendar provider failure yields zero extra busy slots
    }
  }

  // 4. Deterministic sort by startMs, then endMs
  intervals.sort((a, b) => {
    if (a.startMs !== b.startMs) {
      return a.startMs - b.startMs;
    }
    return a.endMs - b.endMs;
  });

  return {
    intervals,
    unparseableCount,
  };
}

/**
 * Adapter for ReminderRepository using existing getActiveReminders() method.
 */
export function createReminderOccupancyAdapter(
  reminderRepo: ReminderRepository
): () => Promise<ActiveReminderItem[]> {
  return async () => {
    const active = await reminderRepo.getActiveReminders();
    return active.map((r) => ({
      id: r.id,
      title: r.title,
      scheduled_at: r.scheduled_at,
      duration_mins: r.duration_mins != null ? r.duration_mins : undefined,
      status: r.status,
    }));
  };
}

export function createCalendarOccupancyAdapter(
  calService: Pick<CalendarService, 'getBusySlots'>
): (startMs: number, endMs: number) => Promise<CalendarBusySlotItem[]> {
  return async (startMs: number, endMs: number) => {
    const result = await calService.getBusySlots(startMs, endMs);
    return result.intervals;
  };
}

// NOTE: ProposalRepository does not provide a method to list 'approved' proposals
// (only listPending and listExecuting exist). Per the instructions, ProposalRepository adapter
// is skipped, and callers provide listOpenProposals conforming to the OccupancySources interface.
