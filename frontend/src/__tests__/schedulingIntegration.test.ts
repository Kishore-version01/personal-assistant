// Mocks for React Native and Expo in Node Jest
jest.mock('react-native', () => ({
  Platform: { OS: 'ios', select: (obj: any) => obj.ios || obj.default },
  AppState: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
}));
jest.mock('expo', () => ({
  isRunningInExpoGo: () => false,
}));
jest.mock('expo-device', () => ({
  isDevice: true,
}));
jest.mock('expo-constants', () => ({
  default: { executionEnvironment: 'bare' },
  ExecutionEnvironment: { Bare: 'bare', Standalone: 'standalone', StoreClient: 'storeClient' },
}));

import { parseScheduleCommand } from '../services/scheduling/commandParser';
import { mapToScheduleDraft } from '../services/scheduling/draftMapper';
import { buildScheduleIntent, buildScheduleWindow } from '../services/scheduling/intentBuilder';
import {
  ActiveReminderItem,
  assembleOccupiedIntervals,
  OccupancySources,
  OpenProposalItem,
} from '../services/scheduling/occupancy';
import { planSchedule } from '../services/scheduling/planSchedule';
import {
  DEFAULT_DAY_END_MIN,
  DEFAULT_DAY_START_MIN,
  getLocalDayEndMs,
  getLocalDayIndex,
  getLocalDayStartMs,
  getLocalTimeMs,
  MAX_SESSIONS_PER_PROPOSAL,
  MAX_WINDOW_DAYS,
  roundUpToMinutes,
} from '../services/scheduling/time';

describe('Scheduling Integration Layer (Phase 3a)', () => {
  // Fixed reference instant: Monday, 2026-03-02 06:00:00 UTC
  const fixedNowUtcMs = Date.parse('2026-03-02T06:00:00Z');

  describe('1. Command Parser (commandParser.ts)', () => {
    test('parses minute units correctly', () => {
      const units = ['min', 'mins', 'minute', 'minutes'];
      for (const u of units) {
        const res = parseScheduleCommand(`schedule Math for 30 ${u}`, fixedNowUtcMs);
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.taskName).toBe('Math');
          expect(res.targetDurationMins).toBe(30);
          expect(res.dayScope).toBe('today');
          expect(res.priority).toBe('MEDIUM');
          expect(res.preferredTimeOfDay).toBe('ANY');
        }
      }
    });

    test('parses hour units and decimal hours correctly', () => {
      const h1 = parseScheduleCommand('schedule Coding for 1 hour', fixedNowUtcMs);
      expect(h1.ok).toBe(true);
      if (h1.ok) expect(h1.targetDurationMins).toBe(60);

      const h2 = parseScheduleCommand('schedule Coding for 2 hrs', fixedNowUtcMs);
      expect(h2.ok).toBe(true);
      if (h2.ok) expect(h2.targetDurationMins).toBe(120);

      const hDec = parseScheduleCommand('schedule Deep Work for 1.5 hours', fixedNowUtcMs);
      expect(hDec.ok).toBe(true);
      if (hDec.ok) expect(hDec.targetDurationMins).toBe(90);

      const hDec2 = parseScheduleCommand('schedule Reading for 0.5 hr', fixedNowUtcMs);
      expect(hDec2.ok).toBe(true);
      if (hDec2.ok) expect(hDec2.targetDurationMins).toBe(30);
    });

    test('parses optional clauses in any order', () => {
      const text1 = 'schedule Gym for 1 hour tomorrow morning priority high';
      const r1 = parseScheduleCommand(text1, fixedNowUtcMs);
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        expect(r1.taskName).toBe('Gym');
        expect(r1.targetDurationMins).toBe(60);
        expect(r1.dayScope).toBe('tomorrow');
        expect(r1.preferredTimeOfDay).toBe('MORNING');
        expect(r1.priority).toBe('HIGH');
      }

      const text2 = 'schedule Gym for 1 hour priority low this week evening';
      const r2 = parseScheduleCommand(text2, fixedNowUtcMs);
      expect(r2.ok).toBe(true);
      if (r2.ok) {
        expect(r2.dayScope).toBe('this_week');
        expect(r2.preferredTimeOfDay).toBe('EVENING');
        expect(r2.priority).toBe('LOW');
      }

      const text3 = 'schedule Gym for 1 hour afternoon priority med today';
      const r3 = parseScheduleCommand(text3, fixedNowUtcMs);
      expect(r3.ok).toBe(true);
      if (r3.ok) {
        expect(r3.dayScope).toBe('today');
        expect(r3.preferredTimeOfDay).toBe('AFTERNOON');
        expect(r3.priority).toBe('MEDIUM');
      }
    });

    test('parses "by <time>" deadline clause', () => {
      const res = parseScheduleCommand('schedule Gym for 1 hour by 5pm today', fixedNowUtcMs);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.deadlineMs).toBeDefined();
        const dlDate = new Date(res.deadlineMs!);
        expect(dlDate.getHours()).toBe(17);
      }
    });

    test('rejections: missing task', () => {
      const r1 = parseScheduleCommand('schedule for 1 hour', fixedNowUtcMs);
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.code).toBe('MISSING_TASK');
    });

    test('rejections: missing, zero, and negative duration', () => {
      const r1 = parseScheduleCommand('schedule Study', fixedNowUtcMs);
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.code).toBe('INVALID_DURATION');

      const r2 = parseScheduleCommand('schedule Study for 0 mins', fixedNowUtcMs);
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.code).toBe('INVALID_DURATION');

      const r3 = parseScheduleCommand('schedule Study for -10 mins', fixedNowUtcMs);
      expect(r3.ok).toBe(false);
      if (!r3.ok) expect(r3.code).toBe('INVALID_DURATION');
    });

    test('rejections: unparseable time and missing time after by', () => {
      const r1 = parseScheduleCommand('schedule Study for 1 hour by whenever', fixedNowUtcMs);
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.code).toBe('UNPARSEABLE_TIME');

      const r2 = parseScheduleCommand('schedule Study for 1 hour by', fixedNowUtcMs);
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.code).toBe('UNPARSEABLE_TIME');
    });

    test('rejections: contradictory day words', () => {
      const r1 = parseScheduleCommand('schedule Study for 1 hour today tomorrow', fixedNowUtcMs);
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.code).toBe('CONTRADICTORY_DAY');

      const r2 = parseScheduleCommand('schedule Study for 1 hour tomorrow this week', fixedNowUtcMs);
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.code).toBe('CONTRADICTORY_DAY');
    });

    test('rejections: unrecognized input or bad prefix', () => {
      const r1 = parseScheduleCommand('plan Study for 1 hour', fixedNowUtcMs);
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.code).toBe('INVALID_COMMAND');

      const r2 = parseScheduleCommand('schedule Study for 1 hour random gibberish', fixedNowUtcMs);
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.code).toBe('INVALID_COMMAND');
    });
  });

  describe('2. Window Math & Intent Builder (time.ts, intentBuilder.ts)', () => {
    test('start rounding: rounds up to next 5 minutes', () => {
      expect(roundUpToMinutes(1000, 5)).toBe(300000); // 0 -> 5 min
      expect(roundUpToMinutes(300000, 5)).toBe(300000); // exactly 5 min -> unchanged
      expect(roundUpToMinutes(301000, 5)).toBe(600000); // 5 min 1 sec -> 10 min
    });

    test('local date and midnight math across offsets (+00:00, +05:30, -05:00)', () => {
      const offsets = [0, 330, -300];
      for (const off of offsets) {
        const localDay = getLocalDayIndex(fixedNowUtcMs, off);
        const dayStart = getLocalDayStartMs(localDay, off);
        const dayEnd = getLocalDayEndMs(localDay, off);

        expect(dayEnd - dayStart).toBe(86400000);
        expect((dayStart + off * 60000) % 86400000).toBe(0);
        expect((dayEnd + off * 60000) % 86400000).toBe(0);
      }
    });

    test('quiet hours bounds and warnings count', () => {
      const cmd = parseScheduleCommand('schedule Reading for 1 hour today', fixedNowUtcMs);
      expect(cmd.ok).toBe(true);
      if (!cmd.ok) return;

      const windowRes = buildScheduleWindow(cmd, fixedNowUtcMs, () => 0);
      expect(windowRes.ok).toBe(true);
      if (windowRes.ok) {
        expect(windowRes.builderWarnings).toContain('Quiet hours 22:00-08:00 excluded');
        // Quiet hours morning [00:00, 08:00) and evening [22:00, 24:00)
        expect(windowRes.constraints.length).toBeGreaterThanOrEqual(1);
        const morningQuiet = windowRes.constraints.find(
          (c) => c.type === 'UNAVAILABLE_WINDOW' && c.label === 'Quiet hours morning'
        );
        expect(morningQuiet).toBeDefined();
      }
    });

    test('DST crossing rejection', () => {
      const cmd = parseScheduleCommand('schedule Reading for 1 hour this week', fixedNowUtcMs);
      expect(cmd.ok).toBe(true);
      if (!cmd.ok) return;

      // Injected getOffset returns 0 at start, 60 at end (simulating DST jump)
      const dstOffsetFn = (ms: number) => (ms > fixedNowUtcMs + 86400000 ? 60 : 0);

      const windowRes = buildScheduleWindow(cmd, fixedNowUtcMs, dstOffsetFn);
      expect(windowRes.ok).toBe(false);
      if (!windowRes.ok) {
        expect(windowRes.code).toBe('DST_CROSSING');
        expect(windowRes.message).toBe('window crosses a clock change; choose a shorter range');
      }
    });

    test('DEADLINE_PASSED rejection when deadline <= planning start', () => {
      const cmd = {
        taskName: 'Gym',
        targetDurationMins: 60,
        dayScope: 'today' as const,
        preferredTimeOfDay: 'ANY' as const,
        priority: 'MEDIUM' as const,
        deadlineMs: fixedNowUtcMs, // exactly equal to planning start time
      };

      const windowRes = buildScheduleWindow(cmd, fixedNowUtcMs, () => 0);
      expect(windowRes.ok).toBe(false);
      if (!windowRes.ok) {
        expect(windowRes.code).toBe('DEADLINE_PASSED');
      }
    });

    test('WINDOW_TOO_LONG rejection when window exceeds MAX_WINDOW_DAYS', () => {
      const cmd = {
        taskName: 'Task',
        targetDurationMins: 60,
        dayScope: 'today' as const,
        preferredTimeOfDay: 'ANY' as const,
        priority: 'MEDIUM' as const,
        // deadline 10 days in future
        deadlineMs: fixedNowUtcMs + 10 * 86400000,
      };

      const windowRes = buildScheduleWindow(cmd, fixedNowUtcMs, () => 0);
      expect(windowRes.ok).toBe(false);
      if (!windowRes.ok) {
        expect(windowRes.code).toBe('WINDOW_TOO_LONG');
      }
    });
  });

  describe('3. Occupancy Assembly (occupancy.ts)', () => {
    const startMs = Date.parse('2026-03-02T08:00:00Z');
    const endMs = Date.parse('2026-03-02T18:00:00Z');

    test('reminder default block is 15 mins; explicit duration respected', async () => {
      const fakeSources: OccupancySources = {
        listActiveReminders: async () => [
          {
            id: 'r1',
            title: 'Quick Call',
            scheduled_at: '2026-03-02T09:00:00Z',
            status: 'active',
          },
          {
            id: 'r2',
            title: 'Meeting',
            scheduled_at: '2026-03-02T11:00:00Z',
            duration_mins: 45,
            status: 'active',
          },
        ],
        listOpenProposals: async () => [],
      };

      const res = await assembleOccupiedIntervals(fakeSources, startMs, endMs);
      expect(res.intervals).toHaveLength(2);
      expect(res.intervals[0].endMs - res.intervals[0].startMs).toBe(15 * 60000);
      expect(res.intervals[1].endMs - res.intervals[1].startMs).toBe(45 * 60000);
    });

    test('proposals with pending_approval, approved, executing count; executed/rejected do not', async () => {
      const fakeSources: OccupancySources = {
        listActiveReminders: async () => [],
        listOpenProposals: async () => [
          {
            id: 'p1',
            status: 'pending_approval',
            actions: [{ type: 'create_reminder', scheduled_at: '2026-03-02T10:00:00Z' }],
          },
          {
            id: 'p2',
            status: 'approved',
            actions: [{ type: 'create_scheduled_session', scheduled_at: '2026-03-02T12:00:00Z', duration_mins: 30 }],
          },
          {
            id: 'p3',
            status: 'executing',
            actions: [{ type: 'create_reminder', scheduled_at: '2026-03-02T14:00:00Z' }],
          },
          {
            id: 'p4',
            status: 'executed', // should be excluded
            actions: [{ type: 'create_reminder', scheduled_at: '2026-03-02T15:00:00Z' }],
          },
          {
            id: 'p5',
            status: 'rejected', // should be excluded
            actions: [{ type: 'create_reminder', scheduled_at: '2026-03-02T16:00:00Z' }],
          },
        ],
      };

      const res = await assembleOccupiedIntervals(fakeSources, startMs, endMs);
      expect(res.intervals).toHaveLength(3);
    });

    test('inactive reminders (cancelled, completed, missed) do not count', async () => {
      const fakeSources: OccupancySources = {
        listActiveReminders: async () => [
          { id: 'r1', scheduled_at: '2026-03-02T09:00:00Z', status: 'cancelled' },
          { id: 'r2', scheduled_at: '2026-03-02T10:00:00Z', status: 'completed' },
          { id: 'r3', scheduled_at: '2026-03-02T11:00:00Z', status: 'missed' },
        ],
        listOpenProposals: async () => [],
      };

      const res = await assembleOccupiedIntervals(fakeSources, startMs, endMs);
      expect(res.intervals).toHaveLength(0);
    });

    test('window clipping and bad timestamp handling', async () => {
      const fakeSources: OccupancySources = {
        listActiveReminders: async () => [
          // Extends before window: 07:30 to 08:30 -> clipped to 08:00 to 08:30
          { id: 'r1', scheduled_at: '2026-03-02T07:30:00Z', duration_mins: 60, status: 'active' },
          // Entirely outside window
          { id: 'r2', scheduled_at: '2026-03-02T06:00:00Z', duration_mins: 30, status: 'active' },
          // Bad timestamp
          { id: 'r3', scheduled_at: 'not-a-timestamp', status: 'active' },
        ],
        listOpenProposals: async () => [],
      };

      const res = await assembleOccupiedIntervals(fakeSources, startMs, endMs);
      expect(res.intervals).toHaveLength(1);
      expect(res.intervals[0].startMs).toBe(startMs);
      expect(res.unparseableCount).toBe(1);
    });
  });

  describe('4. Draft Mapper (draftMapper.ts)', () => {
    test('categorizes feasible, partial, and infeasible correctly', () => {
      // 1. Feasible
      const feasible = mapToScheduleDraft(
        {
          sessions: [
            {
              taskName: 'Task',
              startMs: 1000,
              endMs: 3601000,
              durationMins: 60,
            },
          ],
          allocatedMins: 60,
          targetMins: 60,
          isFeasible: true,
          warnings: [],
        },
        ['Builder warning']
      );
      expect(feasible.ok).toBe(true);
      if (feasible.ok) {
        expect(feasible.draft.feasibility).toBe('feasible');
        expect(feasible.draft.warnings).toContain('Builder warning');
        expect(feasible.draft.sessions[0].startIso).toBe(new Date(1000).toISOString());
      }

      // 2. Partial
      const partial = mapToScheduleDraft({
        sessions: [
          {
            taskName: 'Task',
            startMs: 1000,
            endMs: 1801000,
            durationMins: 30,
          },
        ],
        allocatedMins: 30,
        targetMins: 60,
        isFeasible: false,
        warnings: ['Engine shortfall'],
      });
      expect(partial.ok).toBe(true);
      if (partial.ok) {
        expect(partial.draft.feasibility).toBe('partial');
        expect(partial.draft.warnings).toContain('Engine shortfall');
      }

      // 3. Infeasible
      const infeasible = mapToScheduleDraft({
        sessions: [],
        allocatedMins: 0,
        targetMins: 60,
        isFeasible: false,
        warnings: ['No time'],
      });
      expect(infeasible.ok).toBe(true);
      if (infeasible.ok) {
        expect(infeasible.draft.feasibility).toBe('infeasible');
      }
    });

    test('rejects sessions exceeding MAX_SESSIONS_PER_PROPOSAL (20)', () => {
      const manySessions = Array.from({ length: 21 }, (_, i) => ({
        taskName: `Task ${i}`,
        startMs: i * 60000,
        endMs: (i + 1) * 60000,
        durationMins: 1,
      }));

      const res = mapToScheduleDraft({
        sessions: manySessions,
        allocatedMins: 21,
        targetMins: 21,
        isFeasible: true,
        warnings: [],
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('TOO_MANY_SESSIONS');
      }
    });
  });

  describe('5. End-to-End Orchestration (planSchedule.ts)', () => {
    test('empty calendar: 60 mins today at now=06:00 starts at 08:00 local due to quiet hours', async () => {
      const nowMs = Date.parse('2026-03-02T06:00:00Z');
      const res = await planSchedule('schedule Deep Work for 1 hour today', nowMs, {
        getOffsetMinutes: () => 0,
        occupancySources: {
          listActiveReminders: async () => [],
          listOpenProposals: async () => [],
        },
      });

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.draft.feasibility).toBe('feasible');
        expect(res.draft.allocatedMins).toBe(60);
        expect(res.draft.sessions).toHaveLength(1);
        expect(res.draft.sessions[0].startIso).toBe('2026-03-02T08:00:00.000Z');
        expect(res.draft.sessions[0].endIso).toBe('2026-03-02T09:00:00.000Z');
        expect(res.draft.warnings).toContain('Quiet hours 22:00-08:00 excluded');
      }
    });

    test('busy block pushes the session start time', async () => {
      const nowMs = Date.parse('2026-03-02T06:00:00Z');
      const res = await planSchedule('schedule Deep Work for 1 hour today', nowMs, {
        getOffsetMinutes: () => 0,
        occupancySources: {
          listActiveReminders: async () => [
            {
              id: 'r1',
              title: 'Standup',
              scheduled_at: '2026-03-02T08:00:00Z',
              duration_mins: 60, // blocks 08:00 - 09:00
              status: 'active',
            },
          ],
          listOpenProposals: async () => [],
        },
      });

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.draft.sessions[0].startIso).toBe('2026-03-02T09:00:00.000Z');
        expect(res.draft.sessions[0].endIso).toBe('2026-03-02T10:00:00.000Z');
      }
    });

    test('deadline limits session, producing partial shortfall', async () => {
      // Choose local 08:00 today so 08:30 is 30 mins in the future on the same local date
      const localNow = new Date(2026, 2, 2, 8, 0, 0);
      const nowMs = localNow.getTime();
      const res = await planSchedule('schedule Workout for 1 hour by 08:30 today', nowMs, {
        occupancySources: {
          listActiveReminders: async () => [],
          listOpenProposals: async () => [],
        },
      });

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.draft.feasibility).toBe('partial');
        expect(res.draft.allocatedMins).toBe(30);
      }
    });

    test('infeasible case when available day is fully occupied', async () => {
      const nowMs = Date.parse('2026-03-02T08:00:00Z');
      const res = await planSchedule('schedule Focus for 1 hour today', nowMs, {
        getOffsetMinutes: () => 0,
        occupancySources: {
          listActiveReminders: async () => [
            {
              id: 'r1',
              title: 'All Day Busy',
              scheduled_at: '2026-03-02T08:00:00Z',
              duration_mins: 14 * 60, // 08:00 to 22:00 fully blocked
              status: 'active',
            },
          ],
          listOpenProposals: async () => [],
        },
      });

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.draft.feasibility).toBe('infeasible');
        expect(res.draft.allocatedMins).toBe(0);
      }
    });

    test('determinism: running twice with identical inputs yields deep-equal draft', async () => {
      const nowMs = Date.parse('2026-03-02T06:00:00Z');
      const deps = {
        getOffsetMinutes: () => 330,
        occupancySources: {
          listActiveReminders: async () => [
            {
              id: 'r1',
              title: 'Busy block',
              scheduled_at: '2026-03-02T08:30:00+05:30',
              duration_mins: 30,
              status: 'active',
            },
          ],
          listOpenProposals: async () => [],
        },
      };

      const res1 = await planSchedule('schedule Math for 90 mins today priority high', nowMs, deps);
      const res2 = await planSchedule('schedule Math for 90 mins today priority high', nowMs, deps);

      expect(res1).toEqual(res2);
    });

    test('pure and read-only: fake sources record zero writes', async () => {
      let writeCount = 0;
      const fakeSourcesWithWriteWatch: OccupancySources & { mutate?: () => void } = {
        listActiveReminders: async () => [],
        listOpenProposals: async () => [],
        mutate: () => {
          writeCount++;
        },
      };

      const nowMs = Date.parse('2026-03-02T06:00:00Z');
      await planSchedule('schedule Coding for 1 hour today', nowMs, {
        getOffsetMinutes: () => 0,
        occupancySources: fakeSourcesWithWriteWatch,
      });

      expect(writeCount).toBe(0);
    });
  });
});
