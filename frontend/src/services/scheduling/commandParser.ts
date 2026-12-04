/**
 * Pure deterministic scheduling command parser (Phase 3a).
 *
 * GRAMMAR (case-insensitive):
 * schedule <task> for <N> <min|mins|minute|minutes|h|hr|hrs|hour|hours>
 *   [by <time>] [today|tomorrow|this week] [morning|afternoon|evening]
 *   [priority high|medium|med|low]
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Zero external dependencies: Pure TypeScript.
 * 2. Injected clock: nowMs is passed as an argument.
 * 3. Never throws: Returns { ok: false, code, message }.
 */

import { parseTargetTime, parseNumberToken } from '../deterministicRouter';
import { OffsetMinutesFn } from './time';

export type DayScope = 'today' | 'tomorrow' | 'this_week';
export type ParsedPriority = 'HIGH' | 'MEDIUM' | 'LOW';
export type ParsedTimeOfDay = 'MORNING' | 'AFTERNOON' | 'EVENING' | 'ANY';

export interface ParsedScheduleCommand {
  taskName: string;
  targetDurationMins: number;
  dayScope: DayScope;
  preferredTimeOfDay: ParsedTimeOfDay;
  priority: ParsedPriority;
  deadlineMs?: number;
}

export type ParseScheduleCommandResult =
  | ({ ok: true } & ParsedScheduleCommand)
  | { ok: false; code: string; message: string };

export function parseScheduleCommand(
  text: string,
  nowMs: number,
  _getOffsetMinutes?: OffsetMinutesFn
): ParseScheduleCommandResult {
  if (typeof text !== 'string') {
    return { ok: false, code: 'INVALID_COMMAND', message: 'Command must be a string.' };
  }

  const trimmed = text.trim();
  if (!/^schedule\b/i.test(trimmed)) {
    return { ok: false, code: 'INVALID_COMMAND', message: 'Command must start with "schedule".' };
  }

  const afterSchedule = trimmed.replace(/^schedule\b/i, '').trim();
  if (afterSchedule.length === 0) {
    return { ok: false, code: 'MISSING_TASK', message: 'Task name is required.' };
  }

  // Match the duration clause: "for <N> <unit>" (digits or word numbers)
  const forRegex = /\bfor\s+(-?[a-z0-9.-]+(?:\s+five)?)\s*(min|mins|minute|minutes|h|hr|hrs|hour|hours)\b/i;
  const match = forRegex.exec(afterSchedule);

  if (!match) {
    return {
      ok: false,
      code: 'INVALID_DURATION',
      message: 'Duration is required in the format "for <N> mins|hours".',
    };
  }

  const taskPart = afterSchedule.slice(0, match.index).trim();
  if (taskPart.length === 0) {
    return { ok: false, code: 'MISSING_TASK', message: 'Task name cannot be empty.' };
  }

  const numVal = parseNumberToken(match[1]);
  const unit = match[2].toLowerCase();

  if (numVal === null || isNaN(numVal) || numVal <= 0) {
    return { ok: false, code: 'INVALID_DURATION', message: 'Duration must be a positive number.' };
  }

  let targetDurationMins: number;
  if (unit.startsWith('h')) {
    targetDurationMins = Math.round(numVal * 60);
  } else {
    targetDurationMins = Math.round(numVal);
  }

  if (targetDurationMins <= 0) {
    return { ok: false, code: 'INVALID_DURATION', message: 'Duration must be greater than zero.' };
  }

  let remainder = afterSchedule.slice(match.index + match[0].length).trim();

  // 1. Extract Priority [priority high|medium|med|low]
  let priority: ParsedPriority = 'MEDIUM';
  const priorityMatch = /\bpriority\s+(high|medium|med|low)\b/i.exec(remainder);
  if (priorityMatch) {
    const p = priorityMatch[1].toLowerCase();
    priority = p === 'high' ? 'HIGH' : p === 'low' ? 'LOW' : 'MEDIUM';
    remainder = remainder.replace(priorityMatch[0], ' ');
  }

  // 2. Extract Time of Day [morning|afternoon|evening]
  let preferredTimeOfDay: ParsedTimeOfDay = 'ANY';
  const prefMatch = /\b(morning|afternoon|evening)\b/i.exec(remainder);
  if (prefMatch) {
    const pr = prefMatch[1].toLowerCase();
    preferredTimeOfDay = pr === 'morning' ? 'MORNING' : pr === 'afternoon' ? 'AFTERNOON' : 'EVENING';
    remainder = remainder.replace(prefMatch[0], ' ');
  }

  // 3. Extract Day Scope [today|tomorrow|this week] with contradiction detection
  const hasToday = /\btoday\b/i.test(remainder);
  const hasTomorrow = /\btomorrow\b/i.test(remainder);
  const hasThisWeek = /\bthis\s+week\b/i.test(remainder);

  const dayMatches = [hasToday, hasTomorrow, hasThisWeek].filter(Boolean).length;
  if (dayMatches > 1) {
    return {
      ok: false,
      code: 'CONTRADICTORY_DAY',
      message: 'Contradictory day specifications found (cannot combine today, tomorrow, this week).',
    };
  }

  let dayScope: DayScope = 'today';
  if (hasTomorrow) {
    dayScope = 'tomorrow';
    remainder = remainder.replace(/\btomorrow\b/i, ' ');
  } else if (hasThisWeek) {
    dayScope = 'this_week';
    remainder = remainder.replace(/\bthis\s+week\b/i, ' ');
  } else if (hasToday) {
    dayScope = 'today';
    remainder = remainder.replace(/\btoday\b/i, ' ');
  }

  // 4. Extract [by <time>]
  let deadlineMs: number | undefined;
  const byIdx = remainder.search(/\bby\b/i);
  if (byIdx !== -1) {
    const timePart = remainder.slice(byIdx + 2).trim();
    remainder = remainder.slice(0, byIdx).trim();

    if (timePart.length === 0) {
      return { ok: false, code: 'UNPARSEABLE_TIME', message: 'Missing time expression after "by".' };
    }

    // Reuse existing parseTargetTime with injected reference date
    const targetDate = parseTargetTime(timePart, new Date(nowMs));
    if (!targetDate || isNaN(targetDate.getTime())) {
      return {
        ok: false,
        code: 'UNPARSEABLE_TIME',
        message: `Could not parse deadline time "${timePart}".`,
      };
    }
    deadlineMs = targetDate.getTime();
  }

  // 5. Check for any unrecognized leftover tokens
  const cleanLeftover = remainder.trim().replace(/\s+/g, ' ');
  if (cleanLeftover.length > 0) {
    return {
      ok: false,
      code: 'INVALID_COMMAND',
      message: `Unrecognized input: "${cleanLeftover}".`,
    };
  }

  return {
    ok: true,
    taskName: taskPart,
    targetDurationMins,
    dayScope,
    preferredTimeOfDay,
    priority,
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
  };
}
