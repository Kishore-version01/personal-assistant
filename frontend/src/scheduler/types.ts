/**
 * Pure Domain and Input/Output Types for Deterministic Scheduling Engine (Phase 2b).
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Zero external dependencies: Pure TypeScript, no react-native, expo, or SQLite imports.
 * 2. Explicit Time Contract: Epoch milliseconds and explicit offset in minutes.
 * 3. Strongly typed discriminated union constraints.
 */

export type PriorityLevel = 'HIGH' | 'MEDIUM' | 'LOW';
export type TimeOfDayPreference = 'MORNING' | 'AFTERNOON' | 'EVENING' | 'ANY';

export interface ScheduleGoal {
  taskName: string;
  targetDurationMins: number;
  priority: PriorityLevel;
  preferredTimeOfDay: TimeOfDayPreference;
}

export type ScheduleConstraint =
  | { type: 'MIN_BREAK_MINS'; minutes: number }
  | { type: 'MAX_DAILY_MINS'; minutes: number }
  | { type: 'CUTOFF_TIME'; cutoff: string } // HH:MM
  | { type: 'HARD_DEADLINE'; deadlineMs: number; targetTask?: string }
  | {
      type: 'UNAVAILABLE_WINDOW';
      windowType: 'absolute';
      startMs: number;
      endMs: number;
      label?: string;
    }
  | {
      type: 'UNAVAILABLE_WINDOW';
      windowType: 'weekday';
      weekday: number; // 0 = Monday ... 6 = Sunday
      start: string; // HH:MM local
      end: string; // HH:MM local
      label?: string;
    };

export interface TimeIntervalMs {
  startMs: number;
  endMs: number;
  label?: string;
}

export interface SolveScheduleInput {
  goals: ScheduleGoal[];
  constraints: ScheduleConstraint[];
  occupiedIntervals: TimeIntervalMs[];
  planningStartMs: number;
  planningEndMs: number;
  planningStartOffsetMinutes: number;
  planningEndOffsetMinutes: number;
  maxSessionMins?: number; // Default 120
  minSessionMins?: number; // Default 15
}

export interface ProposedSessionMs {
  taskName: string;
  startMs: number;
  endMs: number;
  durationMins: number;
}

export interface ScheduleProposalResult {
  sessions: ProposedSessionMs[];
  allocatedMins: number;
  targetMins: number;
  isFeasible: boolean;
  warnings: string[];
}

export class ScheduleInputValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleInputValidationError';
  }
}
