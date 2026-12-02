import { Platform } from 'react-native';
import { TimeIntervalMs } from '../scheduler/types';

declare const require: ((id: string) => unknown) | undefined;

export type CalendarPermissionStatus = 'granted' | 'denied' | 'undetermined' | 'unavailable';

export interface CalendarPermissionResult {
  status: CalendarPermissionStatus;
  canAskAgain: boolean;
}

export interface FetchBusySlotsOptions {
  includeAllDayEvents?: boolean;
  calendarIds?: string[];
}

export interface FetchBusySlotsResult {
  status: CalendarPermissionStatus;
  intervals: TimeIntervalMs[];
  skippedAllDayCount: number;
  unparseableCount: number;
  error?: string;
}

export interface CalendarExportInput {
  actionId: string;
  title: string;
  startMs: number;
  durationMins: number;
  notes?: string;
  calendarId?: string;
}

export interface CalendarExportResult {
  exported: boolean;
  eventId?: string;
  deduplicated?: boolean;
  reason?:
    | 'unavailable_on_web'
    | 'permission_denied'
    | 'no_writable_calendar'
    | 'invalid_time'
    | 'error';
  error?: string;
}

export interface ExpoCalendarAdapter {
  getCalendarPermissionsAsync: () => Promise<{ status: string; canAskAgain?: boolean }>;
  requestCalendarPermissionsAsync: () => Promise<{ status: string; canAskAgain?: boolean }>;
  getCalendarsAsync: (
    entityType?: string
  ) => Promise<
    Array<{ id: string; allowsModifications?: boolean; isPrimary?: boolean; title?: string }>
  >;
  getEventsAsync: (
    calendarIds: string[],
    startDate: Date,
    endDate: Date
  ) => Promise<
    Array<{
      id?: string;
      title?: string;
      startDate: string | Date;
      endDate: string | Date;
      allDay?: boolean;
      notes?: string;
    }>
  >;
  createEventAsync: (
    calendarId: string,
    details: { title: string; startDate: Date; endDate: Date; notes?: string; timeZone?: string }
  ) => Promise<string>;
}

function normalizePermissionStatus(raw: string | undefined): CalendarPermissionStatus {
  if (raw === 'granted') return 'granted';
  if (raw === 'denied') return 'denied';
  if (raw === 'undetermined') return 'undetermined';
  return 'unavailable';
}

function parseTimestampMs(value: string | Date | undefined): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'string') {
    return Date.parse(value);
  }
  return NaN;
}

function loadExpoCalendarAdapter(): ExpoCalendarAdapter | null {
  if (Platform.OS === 'web') {
    return null;
  }
  try {
    if (typeof require === 'function') {
      const mod = require('expo-calendar') as Partial<ExpoCalendarAdapter> | null;
      if (
        mod &&
        typeof mod.getCalendarPermissionsAsync === 'function' &&
        typeof mod.requestCalendarPermissionsAsync === 'function' &&
        typeof mod.getCalendarsAsync === 'function' &&
        typeof mod.getEventsAsync === 'function' &&
        typeof mod.createEventAsync === 'function'
      ) {
        return mod as ExpoCalendarAdapter;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export class CalendarService {
  constructor(private adapter?: ExpoCalendarAdapter) {}

  private resolveAdapter(): ExpoCalendarAdapter | null {
    if (Platform.OS === 'web') {
      return null;
    }
    if (this.adapter) {
      return this.adapter;
    }
    this.adapter = loadExpoCalendarAdapter() ?? undefined;
    return this.adapter ?? null;
  }

  async getPermissionStatus(): Promise<CalendarPermissionResult> {
    if (Platform.OS === 'web') {
      return { status: 'unavailable', canAskAgain: false };
    }
    const adapter = this.resolveAdapter();
    if (!adapter) {
      return { status: 'unavailable', canAskAgain: false };
    }
    try {
      const res = await adapter.getCalendarPermissionsAsync();
      return {
        status: normalizePermissionStatus(res?.status),
        canAskAgain: res?.canAskAgain ?? false,
      };
    } catch {
      return { status: 'unavailable', canAskAgain: false };
    }
  }

  async requestPermission(): Promise<CalendarPermissionResult> {
    if (Platform.OS === 'web') {
      return { status: 'unavailable', canAskAgain: false };
    }
    const adapter = this.resolveAdapter();
    if (!adapter) {
      return { status: 'unavailable', canAskAgain: false };
    }
    try {
      const res = await adapter.requestCalendarPermissionsAsync();
      return {
        status: normalizePermissionStatus(res?.status),
        canAskAgain: res?.canAskAgain ?? false,
      };
    } catch {
      return { status: 'unavailable', canAskAgain: false };
    }
  }

  async getBusySlots(
    startMs: number,
    endMs: number,
    options?: FetchBusySlotsOptions
  ): Promise<FetchBusySlotsResult> {
    if (Platform.OS === 'web') {
      return {
        status: 'unavailable',
        intervals: [],
        skippedAllDayCount: 0,
        unparseableCount: 0,
      };
    }

    const perm = await this.getPermissionStatus();
    if (perm.status !== 'granted') {
      return {
        status: perm.status,
        intervals: [],
        skippedAllDayCount: 0,
        unparseableCount: 0,
      };
    }

    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      return {
        status: 'granted',
        intervals: [],
        skippedAllDayCount: 0,
        unparseableCount: 0,
      };
    }

    const adapter = this.resolveAdapter();
    if (!adapter) {
      return {
        status: 'unavailable',
        intervals: [],
        skippedAllDayCount: 0,
        unparseableCount: 0,
      };
    }

    try {
      let calendarIds = options?.calendarIds;
      if (!calendarIds) {
        const calendars = await adapter.getCalendarsAsync('event');
        calendarIds = calendars.map((c) => c.id).filter((id) => typeof id === 'string' && id.length > 0);
      }

      if (calendarIds.length === 0) {
        return {
          status: 'granted',
          intervals: [],
          skippedAllDayCount: 0,
          unparseableCount: 0,
        };
      }

      const events = await adapter.getEventsAsync(
        calendarIds,
        new Date(startMs),
        new Date(endMs)
      );

      const includeAllDay = options?.includeAllDayEvents === true;
      const intervals: TimeIntervalMs[] = [];
      let skippedAllDayCount = 0;
      let unparseableCount = 0;

      for (const evt of events) {
        if (evt.allDay === true && !includeAllDay) {
          skippedAllDayCount++;
          continue;
        }

        const evtStart = parseTimestampMs(evt.startDate);
        const evtEnd = parseTimestampMs(evt.endDate);
        if (isNaN(evtStart) || isNaN(evtEnd) || evtEnd <= evtStart) {
          unparseableCount++;
          continue;
        }

        const clippedStart = Math.max(evtStart, startMs);
        const clippedEnd = Math.min(evtEnd, endMs);
        if (clippedEnd > clippedStart) {
          intervals.push({
            startMs: clippedStart,
            endMs: clippedEnd,
            label: evt.title || 'Calendar event',
          });
        }
      }

      intervals.sort((a, b) => {
        if (a.startMs !== b.startMs) {
          return a.startMs - b.startMs;
        }
        return a.endMs - b.endMs;
      });

      return {
        status: 'granted',
        intervals,
        skippedAllDayCount,
        unparseableCount,
      };
    } catch (err) {
      return {
        status: 'granted',
        intervals: [],
        skippedAllDayCount: 0,
        unparseableCount: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async exportSession(_input: CalendarExportInput): Promise<CalendarExportResult> {
    return {
      exported: false,
      reason: 'error',
      error: 'Not implemented',
    };
  }
}

export const calendarService = new CalendarService();
