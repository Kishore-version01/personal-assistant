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

  async exportSession(input: CalendarExportInput): Promise<CalendarExportResult> {
    if (Platform.OS === 'web') {
      return { exported: false, reason: 'unavailable_on_web' };
    }

    if (
      !Number.isFinite(input.startMs) ||
      !Number.isFinite(input.durationMins) ||
      input.durationMins <= 0
    ) {
      return { exported: false, reason: 'invalid_time' };
    }

    const perm = await this.getPermissionStatus();
    if (perm.status !== 'granted') {
      return { exported: false, reason: 'permission_denied' };
    }

    const adapter = this.resolveAdapter();
    if (!adapter) {
      return { exported: false, reason: 'unavailable_on_web' };
    }

    try {
      const calendars = await adapter.getCalendarsAsync('event');
      const writable = calendars.filter((c) => c.allowsModifications === true);

      let targetCal = input.calendarId
        ? calendars.find((c) => c.id === input.calendarId && c.allowsModifications !== false)
        : writable.find((c) => c.isPrimary) ?? writable[0];

      if (!targetCal) {
        return { exported: false, reason: 'no_writable_calendar' };
      }

      const endMs = input.startMs + input.durationMins * 60_000;
      const actionMarker = `[pa_action_id:${input.actionId}]`;

      // Duplicate prevention: check [startMs - 60s, endMs + 60s] for matching marker or title+startMs
      const existingEvents = await adapter.getEventsAsync(
        [targetCal.id],
        new Date(input.startMs - 60_000),
        new Date(endMs + 60_000)
      );

      const match = existingEvents.find((evt) => {
        if (typeof evt.notes === 'string' && evt.notes.includes(actionMarker)) {
          return true;
        }
        const evtStartMs = parseTimestampMs(evt.startDate);
        return evt.title === input.title && evtStartMs === input.startMs;
      });

      if (match) {
        return {
          exported: true,
          eventId: match.id,
          deduplicated: true,
        };
      }

      const notes = input.notes ? `${input.notes}\n${actionMarker}` : actionMarker;
      const eventId = await adapter.createEventAsync(targetCal.id, {
        title: input.title,
        startDate: new Date(input.startMs),
        endDate: new Date(endMs),
        notes,
      });

      return {
        exported: true,
        eventId,
        deduplicated: false,
      };
    } catch (err) {
      return {
        exported: false,
        reason: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export const calendarService = new CalendarService();
