/**
 * Pure local-day and offset-based time utilities for scheduling integration (Phase 3a).
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Zero external dependencies: Pure TypeScript.
 * 2. Explicit clock & timezone injection: nowMs and getOffsetMinutes(ms) are always injected.
 * 3. Never call Date.now() or unargumented new Date().
 */

export const DEFAULT_DAY_START_MIN = 480; // 08:00 local
export const DEFAULT_DAY_END_MIN = 1320; // 22:00 local
export const MAX_WINDOW_DAYS = 7;
export const MAX_SESSIONS_PER_PROPOSAL = 20;
export const DEFAULT_REMINDER_BLOCK_MINS = 15;
export const PLAN_START_ROUND_MINS = 5;

export type OffsetMinutesFn = (ms: number) => number;

/**
 * Default offset resolver using an explicit timestamp argument.
 * Returns minutes offset from UTC (e.g. +330 for IST, -300 for EST).
 */
export const defaultGetOffsetMinutes: OffsetMinutesFn = (ms: number): number => {
  return -new Date(ms).getTimezoneOffset();
};

/**
 * Derives the discrete local day index from epoch ms and offset minutes.
 * Local date = floor((epochMs + offsetMinutes * 60000) / 86400000).
 */
export function getLocalDayIndex(epochMs: number, offsetMinutes: number): number {
  return Math.floor((epochMs + offsetMinutes * 60000) / 86400000);
}

/**
 * Computes epoch ms for local midnight (00:00:00) starting the given local day index.
 */
export function getLocalDayStartMs(localDayIndex: number, offsetMinutes: number): number {
  return localDayIndex * 86400000 - offsetMinutes * 60000;
}

/**
 * Computes epoch ms for local midnight (24:00:00 / next day 00:00:00) ending the given local day index.
 */
export function getLocalDayEndMs(localDayIndex: number, offsetMinutes: number): number {
  return (localDayIndex + 1) * 86400000 - offsetMinutes * 60000;
}

/**
 * Computes epoch ms for a specific minute of day (0..1440) on the given local day index.
 */
export function getLocalTimeMs(
  localDayIndex: number,
  minuteOfDay: number,
  offsetMinutes: number
): number {
  return localDayIndex * 86400000 + minuteOfDay * 60000 - offsetMinutes * 60000;
}

/**
 * Rounds an epoch timestamp up to the nearest multiple of roundMins (default 5 min).
 */
export function roundUpToMinutes(epochMs: number, roundMins: number = PLAN_START_ROUND_MINS): number {
  const roundMs = roundMins * 60000;
  return Math.ceil(epochMs / roundMs) * roundMs;
}
