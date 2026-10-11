/**
 * Pure Deterministic Time Interval and Free Slot Discovery (Phase 2b).
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Pure TypeScript: Zero imports from react-native, expo, SQLite, or network.
 * 2. Half-open intervals: [start, end) semantics.
 * 3. Exact mathematical parity with local/math/conflicts.py.
 */

import { ScheduleInputValidationError, TimeIntervalMs } from './types';

export function validateIntervalMs(iv: TimeIntervalMs): void {
  if (
    typeof iv.startMs !== 'number' ||
    typeof iv.endMs !== 'number' ||
    !Number.isFinite(iv.startMs) ||
    !Number.isFinite(iv.endMs)
  ) {
    throw new ScheduleInputValidationError(
      `TimeInterval timestamps must be finite numbers, got start=${iv.startMs}, end=${iv.endMs}.`
    );
  }
  if (iv.endMs <= iv.startMs) {
    throw new ScheduleInputValidationError(
      `TimeInterval end (${iv.endMs}) must be strictly after start (${iv.startMs}).`
    );
  }
}

export function intervalsOverlapMs(a: TimeIntervalMs, b: TimeIntervalMs): boolean {
  validateIntervalMs(a);
  validateIntervalMs(b);
  return Math.max(a.startMs, b.startMs) < Math.min(a.endMs, b.endMs);
}

export function mergeIntervalsMs(intervals: TimeIntervalMs[]): TimeIntervalMs[] {
  if (intervals.length === 0) {
    return [];
  }

  for (const iv of intervals) {
    validateIntervalMs(iv);
  }

  // Sort intervals chronologically by startMs, then endMs
  const sorted = [...intervals].sort((a, b) => {
    if (a.startMs !== b.startMs) {
      return a.startMs - b.startMs;
    }
    return a.endMs - b.endMs;
  });

  const merged: TimeIntervalMs[] = [];
  let currStart = sorted[0].startMs;
  let currEnd = sorted[0].endMs;
  let currLabels: string[] = sorted[0].label ? [sorted[0].label] : [];

  for (let i = 1; i < sorted.length; i++) {
    const iv = sorted[i];
    if (iv.startMs <= currEnd) {
      // Overlapping or adjacent
      if (iv.endMs > currEnd) {
        currEnd = iv.endMs;
      }
      if (iv.label) {
        currLabels.push(iv.label);
      }
    } else {
      // Disjoint gap
      merged.push({
        startMs: currStart,
        endMs: currEnd,
        ...(currLabels.length > 0 ? { label: currLabels.join(', ') } : {}),
      });
      currStart = iv.startMs;
      currEnd = iv.endMs;
      currLabels = iv.label ? [iv.label] : [];
    }
  }

  merged.push({
    startMs: currStart,
    endMs: currEnd,
    ...(currLabels.length > 0 ? { label: currLabels.join(', ') } : {}),
  });

  return merged;
}

export function totalDurationMs(intervals: TimeIntervalMs[]): number {
  if (intervals.length === 0) {
    return 0;
  }
  const merged = mergeIntervalsMs(intervals);
  return merged.reduce((sum, iv) => sum + (iv.endMs - iv.startMs), 0);
}

export function findConflictsMs(intervals: TimeIntervalMs[]): [TimeIntervalMs, TimeIntervalMs][] {
  if (intervals.length < 2) {
    return [];
  }

  for (const iv of intervals) {
    validateIntervalMs(iv);
  }

  const sorted = [...intervals].sort((a, b) => {
    if (a.startMs !== b.startMs) {
      return a.startMs - b.startMs;
    }
    return a.endMs - b.endMs;
  });

  const conflicts: [TimeIntervalMs, TimeIntervalMs][] = [];
  const n = sorted.length;

  for (let i = 0; i < n; i++) {
    const ivA = sorted[i];
    for (let j = i + 1; j < n; j++) {
      const ivB = sorted[j];
      if (ivB.startMs >= ivA.endMs) {
        break;
      }
      if (intervalsOverlapMs(ivA, ivB)) {
        conflicts.push([ivA, ivB]);
      }
    }
  }

  return conflicts;
}

export function findAvailableSlotsMs(
  occupied: TimeIntervalMs[],
  dayStartMs: number,
  dayEndMs: number,
  minDurationMins: number = 30
): TimeIntervalMs[] {
  if (!Number.isFinite(dayStartMs) || !Number.isFinite(dayEndMs)) {
    throw new ScheduleInputValidationError(
      `dayStartMs and dayEndMs must be finite numbers, got dayStartMs=${dayStartMs}, dayEndMs=${dayEndMs}.`
    );
  }

  if (dayEndMs <= dayStartMs) {
    throw new ScheduleInputValidationError(
      `day_end (${dayEndMs}) must be strictly after day_start (${dayStartMs}).`
    );
  }

  if (typeof minDurationMins !== 'number' || !Number.isFinite(minDurationMins) || minDurationMins < 0) {
    throw new ScheduleInputValidationError(
      `min_duration_mins must be non-negative, got ${minDurationMins}.`
    );
  }

  for (const iv of occupied) {
    validateIntervalMs(iv);
  }

  const minDeltaMs = minDurationMins * 60000;

  // 1. Clip occupied intervals to [dayStartMs, dayEndMs)
  const clippedOccupied: TimeIntervalMs[] = [];
  for (const iv of occupied) {
    if (iv.endMs <= dayStartMs || iv.startMs >= dayEndMs) {
      continue;
    }
    const cStart = Math.max(iv.startMs, dayStartMs);
    const cEnd = Math.min(iv.endMs, dayEndMs);
    if (cStart < cEnd) {
      clippedOccupied.push({
        startMs: cStart,
        endMs: cEnd,
        label: iv.label,
      });
    }
  }

  // 2. Merge overlapping and adjacent clipped blocks
  const mergedOccupied = mergeIntervalsMs(clippedOccupied);

  // 3. Find gaps
  const freeSlots: TimeIntervalMs[] = [];
  let currentTime = dayStartMs;

  for (const block of mergedOccupied) {
    if (block.startMs > currentTime) {
      const gapDuration = block.startMs - currentTime;
      if (gapDuration >= minDeltaMs) {
        freeSlots.push({
          startMs: currentTime,
          endMs: block.startMs,
          label: 'Free slot',
        });
      }
    }
    currentTime = Math.max(currentTime, block.endMs);
  }

  if (currentTime < dayEndMs) {
    const tailDuration = dayEndMs - currentTime;
    if (tailDuration >= minDeltaMs) {
      freeSlots.push({
        startMs: currentTime,
        endMs: dayEndMs,
        label: 'Free slot',
      });
    }
  }

  return freeSlots;
}

export function availableDurationMs(
  occupied: TimeIntervalMs[],
  windowStartMs: number,
  windowEndMs: number
): number {
  const freeSlots = findAvailableSlotsMs(occupied, windowStartMs, windowEndMs, 0);
  return freeSlots.reduce((sum, slot) => sum + (slot.endMs - slot.startMs), 0);
}
