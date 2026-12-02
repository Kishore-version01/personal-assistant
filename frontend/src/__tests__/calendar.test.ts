import {
  CalendarService,
  ExpoCalendarAdapter,
} from '../services/calendarService';
import {
  assembleOccupiedIntervals,
  createCalendarOccupancyAdapter,
  OccupancySources,
} from '../services/scheduling/occupancy';
import { planSchedule } from '../services/scheduling/planSchedule';

let mockPlatformOS = 'ios';

jest.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
    select: jest.fn((obj: Record<string, unknown>) => obj[mockPlatformOS]),
  },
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

function createMockAdapter(
  overrides: Partial<ExpoCalendarAdapter> = {}
): ExpoCalendarAdapter {
  return {
    getCalendarPermissionsAsync: jest.fn(async () => ({
      status: 'granted',
      canAskAgain: true,
    })),
    requestCalendarPermissionsAsync: jest.fn(async () => ({
      status: 'granted',
      canAskAgain: true,
    })),
    getCalendarsAsync: jest.fn(async () => [
      { id: 'cal-1', allowsModifications: true, isPrimary: true, title: 'Personal' },
    ]),
    getEventsAsync: jest.fn(async () => []),
    createEventAsync: jest.fn(async () => 'evt-new-1'),
    ...overrides,
  };
}

describe('CalendarService (Phase 5.1)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPlatformOS = 'ios';
  });

  describe('Web platform fallback', () => {
    it('returns unavailable without calling native adapter on web', async () => {
      mockPlatformOS = 'web';
      const adapter = createMockAdapter();
      const service = new CalendarService(adapter);

      const permStatus = await service.getPermissionStatus();
      expect(permStatus).toEqual({ status: 'unavailable', canAskAgain: false });

      const reqPerm = await service.requestPermission();
      expect(reqPerm).toEqual({ status: 'unavailable', canAskAgain: false });

      const busy = await service.getBusySlots(
        Date.UTC(2026, 11, 3, 0, 0),
        Date.UTC(2026, 11, 4, 0, 0)
      );
      expect(busy).toEqual({
        status: 'unavailable',
        intervals: [],
        skippedAllDayCount: 0,
        unparseableCount: 0,
      });

      expect(adapter.getCalendarPermissionsAsync).not.toHaveBeenCalled();
      expect(adapter.requestCalendarPermissionsAsync).not.toHaveBeenCalled();
      expect(adapter.getCalendarsAsync).not.toHaveBeenCalled();
      expect(adapter.getEventsAsync).not.toHaveBeenCalled();
    });
  });

  describe('Permissions', () => {
    it('returns denied and empty intervals when permission is denied', async () => {
      const adapter = createMockAdapter({
        getCalendarPermissionsAsync: jest.fn(async () => ({
          status: 'denied',
          canAskAgain: false,
        })),
      });
      const service = new CalendarService(adapter);

      const perm = await service.getPermissionStatus();
      expect(perm).toEqual({ status: 'denied', canAskAgain: false });

      const busy = await service.getBusySlots(
        Date.UTC(2026, 11, 3, 0, 0),
        Date.UTC(2026, 11, 4, 0, 0)
      );
      expect(busy).toEqual({
        status: 'denied',
        intervals: [],
        skippedAllDayCount: 0,
        unparseableCount: 0,
      });
      expect(adapter.getCalendarsAsync).not.toHaveBeenCalled();
      expect(adapter.getEventsAsync).not.toHaveBeenCalled();
    });

    it('requests permission and normalizes status', async () => {
      const adapter = createMockAdapter({
        requestCalendarPermissionsAsync: jest.fn(async () => ({
          status: 'granted',
          canAskAgain: true,
        })),
      });
      const service = new CalendarService(adapter);

      const res = await service.requestPermission();
      expect(res).toEqual({ status: 'granted', canAskAgain: true });
      expect(adapter.requestCalendarPermissionsAsync).toHaveBeenCalledTimes(1);
    });
  });

  describe('Busy slots parsing, timezone offsets, and all-day events', () => {
    it('parses explicit timezone offset ISO strings to UTC epoch ms and clips to planning window', async () => {
      // 2026-12-03T09:00:00-05:00 === 2026-12-03T14:00:00Z
      // 2026-12-03T10:30:00-05:00 === 2026-12-03T15:30:00Z
      const windowStart = Date.UTC(2026, 11, 3, 14, 30); // 14:30Z (clips start)
      const windowEnd = Date.UTC(2026, 11, 3, 18, 0);

      const adapter = createMockAdapter({
        getEventsAsync: jest.fn(async () => [
          {
            id: 'e1',
            title: 'Morning Lecture',
            startDate: '2026-12-03T09:00:00-05:00',
            endDate: '2026-12-03T10:30:00-05:00',
            allDay: false,
          },
          {
            id: 'e2',
            title: 'Afternoon Lab',
            startDate: new Date(Date.UTC(2026, 11, 3, 16, 0)),
            endDate: new Date(Date.UTC(2026, 11, 3, 17, 0)),
            allDay: false,
          },
        ]),
      });

      const service = new CalendarService(adapter);
      const res = await service.getBusySlots(windowStart, windowEnd);

      expect(res.status).toBe('granted');
      expect(res.skippedAllDayCount).toBe(0);
      expect(res.unparseableCount).toBe(0);
      expect(res.intervals).toEqual([
        {
          startMs: Date.UTC(2026, 11, 3, 14, 30),
          endMs: Date.UTC(2026, 11, 3, 15, 30),
          label: 'Morning Lecture',
        },
        {
          startMs: Date.UTC(2026, 11, 3, 16, 0),
          endMs: Date.UTC(2026, 11, 3, 17, 0),
          label: 'Afternoon Lab',
        },
      ]);
    });

    it('excludes all-day events by default and counts them, or includes/clamps when includeAllDayEvents is true', async () => {
      const windowStart = Date.UTC(2026, 11, 3, 9, 0);
      const windowEnd = Date.UTC(2026, 11, 3, 17, 0);

      const adapter = createMockAdapter({
        getEventsAsync: jest.fn(async () => [
          {
            id: 'all-day-1',
            title: 'Holiday',
            startDate: '2026-12-03T00:00:00Z',
            endDate: '2026-12-04T00:00:00Z',
            allDay: true,
          },
        ]),
      });

      const service = new CalendarService(adapter);

      const defaultRes = await service.getBusySlots(windowStart, windowEnd);
      expect(defaultRes.intervals).toEqual([]);
      expect(defaultRes.skippedAllDayCount).toBe(1);

      const includedRes = await service.getBusySlots(windowStart, windowEnd, {
        includeAllDayEvents: true,
      });
      expect(includedRes.skippedAllDayCount).toBe(0);
      expect(includedRes.intervals).toEqual([
        {
          startMs: windowStart,
          endMs: windowEnd,
          label: 'Holiday',
        },
      ]);
    });

    it('counts unparseable dates safely and catches adapter exceptions gracefully', async () => {
      const windowStart = Date.UTC(2026, 11, 3, 9, 0);
      const windowEnd = Date.UTC(2026, 11, 3, 17, 0);

      const badDateAdapter = createMockAdapter({
        getEventsAsync: jest.fn(async () => [
          {
            id: 'bad-1',
            title: 'Corrupt Event',
            startDate: 'not-a-date',
            endDate: '2026-12-03T11:00:00Z',
            allDay: false,
          },
        ]),
      });

      const service1 = new CalendarService(badDateAdapter);
      const res1 = await service1.getBusySlots(windowStart, windowEnd);
      expect(res1.status).toBe('granted');
      expect(res1.intervals).toEqual([]);
      expect(res1.unparseableCount).toBe(1);

      const throwingAdapter = createMockAdapter({
        getEventsAsync: jest.fn(async () => {
          throw new Error('OS calendar bridge failure');
        }),
      });
      const service2 = new CalendarService(throwingAdapter);
      const res2 = await service2.getBusySlots(windowStart, windowEnd);
      expect(res2.status).toBe('granted');
      expect(res2.intervals).toEqual([]);
      expect(res2.error).toContain('OS calendar bridge failure');
    });
  });

  describe('Occupancy & planSchedule calendar integration', () => {
    it('merges listCalendarBusySlots with reminders and open proposals, clips, and sorts deterministically', async () => {
      const planningStartMs = Date.UTC(2026, 11, 3, 9, 0);
      const planningEndMs = Date.UTC(2026, 11, 3, 18, 0);

      const sources: OccupancySources = {
        listActiveReminders: async () => [
          {
            id: 'rem-1',
            title: 'Standup',
            scheduled_at: '2026-12-03T10:00:00Z',
            duration_mins: 30,
            status: 'active',
          },
        ],
        listOpenProposals: async () => [
          {
            id: 'prop-1',
            status: 'pending_approval',
            actions: [
              {
                type: 'create_scheduled_session',
                scheduled_at: '2026-12-03T15:00:00Z',
                duration_mins: 60,
              },
            ],
          },
        ],
        listCalendarBusySlots: async () => [
          {
            startMs: Date.UTC(2026, 11, 3, 8, 30), // clips to 09:00
            endMs: Date.UTC(2026, 11, 3, 9, 45),
            label: 'Dentist',
          },
          {
            startMs: Date.UTC(2026, 11, 3, 12, 0),
            endMs: Date.UTC(2026, 11, 3, 13, 0),
            label: 'Lunch',
          },
        ],
      };

      const res = await assembleOccupiedIntervals(sources, planningStartMs, planningEndMs);
      expect(res.unparseableCount).toBe(0);
      expect(res.intervals).toEqual([
        {
          startMs: Date.UTC(2026, 11, 3, 9, 0),
          endMs: Date.UTC(2026, 11, 3, 9, 45),
          label: 'Dentist',
        },
        {
          startMs: Date.UTC(2026, 11, 3, 10, 0),
          endMs: Date.UTC(2026, 11, 3, 10, 30),
          label: 'Standup',
        },
        {
          startMs: Date.UTC(2026, 11, 3, 12, 0),
          endMs: Date.UTC(2026, 11, 3, 13, 0),
          label: 'Lunch',
        },
        {
          startMs: Date.UTC(2026, 11, 3, 15, 0),
          endMs: Date.UTC(2026, 11, 3, 16, 0),
          label: 'Proposal action (create_scheduled_session)',
        },
      ]);
    });

    it('degrades gracefully when listCalendarBusySlots throws or rejects', async () => {
      const planningStartMs = Date.UTC(2026, 11, 3, 9, 0);
      const planningEndMs = Date.UTC(2026, 11, 3, 18, 0);

      const sources: OccupancySources = {
        listActiveReminders: async () => [
          {
            id: 'rem-1',
            title: 'Standup',
            scheduled_at: '2026-12-03T10:00:00Z',
            duration_mins: 30,
            status: 'active',
          },
        ],
        listOpenProposals: async () => [],
        listCalendarBusySlots: async () => {
          throw new Error('Calendar provider crashed');
        },
      };

      const res = await assembleOccupiedIntervals(sources, planningStartMs, planningEndMs);
      expect(res.intervals).toHaveLength(1);
      expect(res.intervals[0].label).toBe('Standup');
    });

    it('planSchedule avoids a 2-hour device calendar event and schedules in remaining free window', async () => {
      // nowMs = 2026-12-02T10:00:00Z -> tomorrow is 2026-12-03
      const nowMs = Date.UTC(2026, 11, 2, 10, 0);
      const getOffsetMinutes = () => 0;

      const adapter = createMockAdapter({
        getEventsAsync: jest.fn(async () => [
          {
            id: 'cal-evt-1',
            title: 'Morning Block',
            startDate: '2026-12-03T09:00:00Z',
            endDate: '2026-12-03T11:00:00Z',
            allDay: false,
          },
        ]),
      });
      const calService = new CalendarService(adapter);

      const occupancySources: OccupancySources = {
        listActiveReminders: async () => [],
        listOpenProposals: async () => [],
        listCalendarBusySlots: createCalendarOccupancyAdapter(calService),
      };

      const result = await planSchedule('Schedule study for 60 mins tomorrow morning', nowMs, {
        getOffsetMinutes,
        occupancySources,
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.draft.sessions.length).toBeGreaterThan(0);
        const session = result.draft.sessions[0];
        const sessionStart = Date.parse(session.startIso);
        const sessionEnd = Date.parse(session.endIso);
        const blockStart = Date.UTC(2026, 11, 3, 9, 0);
        const blockEnd = Date.UTC(2026, 11, 3, 11, 0);
        // Must not overlap [09:00, 11:00]
        const overlaps = sessionStart < blockEnd && sessionEnd > blockStart;
        expect(overlaps).toBe(false);
      }
    });
  });
});
