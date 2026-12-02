import React from 'react';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { renderToStaticMarkup } = require('react-dom/server') as {
  renderToStaticMarkup: (element: React.ReactElement) => string;
};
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
import { ProposalExecutionService } from '../services/proposalExecutionService';
import { AppConfigStore, CONFIG_KEYS } from '../config/storage';
import { ProposalCard } from '../components/ProposalCard';

let mockPlatformOS = 'ios';

jest.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
    select: jest.fn((obj: Record<string, unknown>) => obj[mockPlatformOS]),
  },
  AppState: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
  StyleSheet: { create: (styles: Record<string, unknown>) => styles },
  View: ({ testID: _t, ...props }: Record<string, unknown>) => React.createElement('div', props),
  Text: ({ testID: _t, ...props }: Record<string, unknown>) => React.createElement('span', props),
  TouchableOpacity: ({ testID: _t, ...props }: Record<string, unknown>) =>
    React.createElement('button', props),
  TextInput: ({ testID: _t, ...props }: Record<string, unknown>) =>
    React.createElement('input', props),
  ActivityIndicator: () => React.createElement('span', null, 'loading'),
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

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));

jest.mock('@react-native-async-storage/async-storage', () => {
  const store: Record<string, string> = {};
  return {
    __esModule: true,
    default: {
      getItem: async (key: string) => (key in store ? store[key] : null),
      setItem: async (key: string, val: string) => {
        store[key] = val;
      },
      removeItem: async (key: string) => {
        delete store[key];
      },
    },
  };
});

jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  getPermissionsAsync: jest.fn(async () => ({ status: 'granted' })),
  requestPermissionsAsync: jest.fn(async () => ({ status: 'granted' })),
  scheduleNotificationAsync: jest.fn(async () => 'notif-id'),
  cancelScheduledNotificationAsync: jest.fn(async () => undefined),
  AndroidImportance: { MAX: 5 },
  PermissionStatus: { GRANTED: 'granted', DENIED: 'denied', UNDETERMINED: 'undetermined' },
}));

jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: jest.fn(),
}));

jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => 'mock-uuid-1'),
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

  describe('Calendar export & duplicate prevention (Task 4)', () => {
    it('exports a session with [pa_action_id:<actionId>] in notes on the primary writable calendar', async () => {
      const startMs = Date.UTC(2026, 11, 3, 14, 0);
      const createEventAsync = jest.fn(async () => 'cal-evt-new');
      const adapter = createMockAdapter({
        getCalendarsAsync: jest.fn(async () => [
          { id: 'ro-cal', allowsModifications: false, isPrimary: false, title: 'Holidays' },
          { id: 'rw-cal', allowsModifications: true, isPrimary: true, title: 'Personal' },
        ]),
        getEventsAsync: jest.fn(async () => []),
        createEventAsync,
      });

      const service = new CalendarService(adapter);
      const res = await service.exportSession({
        actionId: 'act-123',
        title: 'Algorithms Study',
        startMs,
        durationMins: 60,
        notes: 'Chapter 4',
      });

      expect(res).toEqual({
        exported: true,
        eventId: 'cal-evt-new',
        deduplicated: false,
      });
      expect(createEventAsync).toHaveBeenCalledTimes(1);
      expect(createEventAsync).toHaveBeenCalledWith(
        'rw-cal',
        expect.objectContaining({
          title: 'Algorithms Study',
          startDate: new Date(startMs),
          endDate: new Date(startMs + 60 * 60_000),
          notes: expect.stringContaining('[pa_action_id:act-123]'),
        })
      );
    });

    it('prevents duplicate exports when an event with matching [pa_action_id:<actionId>] already exists', async () => {
      const startMs = Date.UTC(2026, 11, 3, 14, 0);
      const createEventAsync = jest.fn(async () => 'should-not-be-called');
      const adapter = createMockAdapter({
        getEventsAsync: jest.fn(async () => [
          {
            id: 'existing-evt-99',
            title: 'Algorithms Study',
            startDate: new Date(startMs),
            endDate: new Date(startMs + 60 * 60_000),
            notes: 'Chapter 4\n[pa_action_id:act-123]',
          },
        ]),
        createEventAsync,
      });

      const service = new CalendarService(adapter);
      const res = await service.exportSession({
        actionId: 'act-123',
        title: 'Algorithms Study',
        startMs,
        durationMins: 60,
      });

      expect(res).toEqual({
        exported: true,
        eventId: 'existing-evt-99',
        deduplicated: true,
      });
      expect(createEventAsync).not.toHaveBeenCalled();
    });

    it('returns clean failure reasons on web or permission_denied in exportSession', async () => {
      const startMs = Date.UTC(2026, 11, 3, 14, 0);

      mockPlatformOS = 'web';
      const webService = new CalendarService(createMockAdapter());
      expect(
        await webService.exportSession({
          actionId: 'act-1',
          title: 'Study',
          startMs,
          durationMins: 30,
        })
      ).toEqual({ exported: false, reason: 'unavailable_on_web' });

      mockPlatformOS = 'ios';
      const deniedService = new CalendarService(
        createMockAdapter({
          getCalendarPermissionsAsync: jest.fn(async () => ({
            status: 'denied',
            canAskAgain: false,
          })),
        })
      );
      expect(
        await deniedService.exportSession({
          actionId: 'act-1',
          title: 'Study',
          startMs,
          durationMins: 30,
        })
      ).toEqual({ exported: false, reason: 'permission_denied' });
    });

    it('ProposalExecutionService exports create_scheduled_session when enabled and stays non-blocking on failure', async () => {
      const proposedActions = [
        {
          id: 'act-sched-1',
          action_type: 'create_scheduled_session',
          title: 'Physics Review',
          scheduled_at: '2026-12-03T14:00:00Z',
          duration_mins: 45,
        },
      ];

      const baseProposal: any = {
        id: 'prop-cal-1',
        title: 'Study Plan',
        proposal_type: 'schedule',
        status: 'pending_approval',
        version: 1,
        delivery_method: 'local',
        proposed_actions: JSON.stringify(proposedActions),
      };

      const makeMockRepo = () => ({
        getById: jest.fn(async () => ({ ...baseProposal })),
        transitionStatus: jest.fn(async (_id, _from, to, _ver, updates) => ({
          ...baseProposal,
          status: to,
          ...updates,
        })),
      });

      const mockReminderRepo: any = {
        getById: jest.fn(async () => null),
        create: jest.fn(async (input: any) => ({ ...input })),
      };
      const mockScheduler: any = {
        schedule: jest.fn(async () => ({ success: true, notificationId: 'notif-1' })),
      };
      const mockCloudClient: any = {};

      // 1. Successful export attaches exportedCalendarEventIds
      const mockCalSvcSuccess = {
        exportSession: jest.fn(async () => ({
          exported: true,
          eventId: 'cal-evt-101',
          deduplicated: false,
        })),
      };
      const execService1 = new ProposalExecutionService(
        makeMockRepo() as any,
        mockReminderRepo,
        mockScheduler,
        mockCloudClient,
        mockCalSvcSuccess
      );

      const res1 = await execService1.approveAndExecute('prop-cal-1', 1, undefined, {
        exportToCalendar: true,
      });
      expect(res1.success).toBe(true);
      expect(mockCalSvcSuccess.exportSession).toHaveBeenCalledTimes(1);
      const parsedResult1 = JSON.parse(res1.proposal.execution_result || '{}');
      expect(parsedResult1.exportedCalendarEventIds).toEqual(['cal-evt-101']);

      // 2. Permission denied / throwing export does NOT fail proposal execution
      const mockCalSvcFail = {
        exportSession: jest.fn(async () => {
          throw new Error('Calendar exploded');
        }),
      };
      const execService2 = new ProposalExecutionService(
        makeMockRepo() as any,
        mockReminderRepo,
        mockScheduler,
        mockCloudClient,
        mockCalSvcFail
      );

      const res2 = await execService2.approveAndExecute('prop-cal-1', 1, undefined, {
        exportToCalendar: true,
      });
      expect(res2.success).toBe(true);
    });
  });

  describe('Settings config & ProposalCard calendar UI (Task 5)', () => {
    it('persists CALENDAR_SYNC_ENABLED and CALENDAR_EXPORT_ENABLED via AppConfigStore', async () => {
      await AppConfigStore.setItem(CONFIG_KEYS.CALENDAR_SYNC_ENABLED, 'true');
      await AppConfigStore.setItem(CONFIG_KEYS.CALENDAR_EXPORT_ENABLED, 'false');

      expect(await AppConfigStore.getItem(CONFIG_KEYS.CALENDAR_SYNC_ENABLED)).toBe('true');
      expect(await AppConfigStore.getItem(CONFIG_KEYS.CALENDAR_EXPORT_ENABLED)).toBe('false');
    });

    it('renders export toggle on pending schedule ProposalCard and exported badge on executed ProposalCard', () => {
      const onApprove = jest.fn(async (_id: string, _ver: number, _opts?: { exportToCalendar?: boolean }) => {});
      const onReject = jest.fn(async () => {});

      const pendingProposal: any = {
        id: 'prop-ui-1',
        title: 'Study Plan',
        description: 'Focus block',
        proposal_type: 'schedule',
        status: 'pending_approval',
        version: 1,
        delivery_method: 'local',
        feasibility_status: 'feasible',
        proposed_actions: JSON.stringify([
          {
            id: 'act-1',
            action_type: 'create_scheduled_session',
            title: 'Math',
            scheduled_at: '2026-12-03T14:00:00Z',
            duration_mins: 60,
          },
        ]),
      };

      const pendingHtml = renderToStaticMarkup(
        React.createElement(ProposalCard, {
          proposal: pendingProposal,
          onApprove,
          onReject,
          calendarExportDefault: true,
        })
      );
      expect(pendingHtml).toContain('Export to device calendar');

      const executedProposal: any = {
        ...pendingProposal,
        status: 'executed',
        execution_status: 'success',
        execution_result: JSON.stringify({
          outcome: 'local_success',
          exportedCalendarEventIds: ['cal-evt-999'],
        }),
      };

      const executedHtml = renderToStaticMarkup(
        React.createElement(ProposalCard, {
          proposal: executedProposal,
          onApprove,
          onReject,
        })
      );
      expect(executedHtml).toContain('Exported to device calendar');
    });
  });
});
