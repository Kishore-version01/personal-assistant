/**
 * Engine Output to Schedule Proposal Draft Mapper (Phase 3a).
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Pure mapper: Transforms engine ScheduleProposalResult into ScheduleDraft.
 * 2. Invariant enforcement: Rejects outputs exceeding MAX_SESSIONS_PER_PROPOSAL.
 * 3. Never throws: Returns { ok: false, code, message }.
 */

import { ScheduleProposalResult } from '../../scheduler/types';
import { MAX_SESSIONS_PER_PROPOSAL } from './time';

export interface ScheduledSessionDraft {
  taskName: string;
  startIso: string;
  endIso: string;
  durationMins: number;
}

export type FeasibilityCategory = 'feasible' | 'partial' | 'infeasible';

export interface ScheduleDraft {
  sessions: ScheduledSessionDraft[];
  allocatedMins: number;
  targetMins: number;
  feasibility: FeasibilityCategory;
  warnings: string[];
}

export type MapToScheduleDraftResult =
  | { ok: true; draft: ScheduleDraft }
  | { ok: false; code: string; message: string };

export function mapToScheduleDraft(
  engineResult: ScheduleProposalResult,
  builderWarnings: string[] = []
): MapToScheduleDraftResult {
  if (engineResult.sessions.length > MAX_SESSIONS_PER_PROPOSAL) {
    return {
      ok: false,
      code: 'TOO_MANY_SESSIONS',
      message: `Proposed schedule generated ${engineResult.sessions.length} sessions, exceeding the maximum allowed limit of ${MAX_SESSIONS_PER_PROPOSAL}.`,
    };
  }

  const allocatedMins = engineResult.allocatedMins;
  const targetMins = engineResult.targetMins;

  let feasibility: FeasibilityCategory = 'infeasible';
  if (allocatedMins === targetMins) {
    feasibility = 'feasible';
  } else if (allocatedMins > 0) {
    feasibility = 'partial';
  }

  const sessions: ScheduledSessionDraft[] = engineResult.sessions.map((s) => ({
    taskName: s.taskName,
    startIso: new Date(s.startMs).toISOString(),
    endIso: new Date(s.endMs).toISOString(),
    durationMins: s.durationMins,
  }));

  const warnings = [...builderWarnings, ...engineResult.warnings];

  return {
    ok: true,
    draft: {
      sessions,
      allocatedMins,
      targetMins,
      feasibility,
      warnings,
    },
  };
}
