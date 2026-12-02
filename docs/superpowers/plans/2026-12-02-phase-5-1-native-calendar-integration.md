# Phase 5.1: Native Calendar Integration (Expo Calendar) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Integrate device calendar read-only busy-slot awareness into the local scheduling engine and provide optional, duplicate-safe export of approved study sessions/reminders to the native device calendar using `expo-calendar`, with graceful web and permission-denied fallbacks.

**Architecture:** All calendar reads and writes are isolated in a new `CalendarService` (`frontend/src/services/calendarService.ts`) that wraps `expo-calendar` behind a clean, testable interface with explicit `Platform.OS === 'web'` and permission-denied fallbacks. Read-only busy slots flow into `assembleOccupiedIntervals()` (`frontend/src/services/scheduling/occupancy.ts`) via an optional `OccupancySources.listCalendarBusySlots` provider so `planSchedule()` (`frontend/src/services/scheduling/planSchedule.ts`) avoids double-booking around existing device events without ever sending raw calendar data off-device. Optional calendar export runs as a non-blocking, idempotent step during `ProposalExecutionService` execution (`frontend/src/services/proposalExecutionService.ts`), surfaced through toggles in `SettingsScreen.tsx` and status/opt-in UI in `ProposalCard.tsx`.

**Tech Stack:** Expo SDK 58 (`expo-calendar`), React Native 0.88.1, TypeScript 6.0.3, Jest 30 / `ts-jest`, `AppConfigStore` (`AsyncStorage` / `localStorage`).

**Spec:** Phase 5.1 of `docs/TODO.md` — Native Calendar Integration (Expo Calendar), governed by ADR-007 (local-first privacy), ADR-009 (accountless), and ADR-010 (graceful degradation).

---

## Completion Criteria

Phase 5.1 is complete when all of the following are verified:
1. `expo-calendar` is added to `frontend/package.json` and configured in `frontend/app.json` (iOS `NSCalendarsUsageDescription` / Android `READ_CALENDAR` & `WRITE_CALENDAR` via Expo config plugin).
2. `CalendarService` handles permission checks/requests on iOS/Android and returns `{ status: 'unavailable', canAskAgain: false }` on `Platform.OS === 'web'` without throwing.
3. Read-only busy-slot fetching converts device calendar events (including all-day events and timezone-offset ISO strings) into `TimeIntervalMs[]` and merges them into `assembleOccupiedIntervals()` and `planSchedule()`.
4. Approved study sessions (`create_scheduled_session` and optionally `create_reminder`) can be exported to the default writable device calendar when enabled, with duplicate-export prevention on retries or repeated approvals.
5. `SettingsScreen.tsx` exposes calendar permission status, a permission request button, and toggles for conflict checking (`CALENDAR_SYNC_ENABLED`) and auto-export (`CALENDAR_EXPORT_ENABLED`); `ProposalCard.tsx` surfaces calendar export opt-in/status for schedule proposals.
6. All new unit tests in `frontend/src/__tests__/calendar.test.ts` pass and `npx jest` in `frontend/` passes with zero regressions, and `npm run typecheck` passes cleanly.

---

## Rules

1. **ADR-007 (Strict Local-First Privacy):** Device calendar events, titles, attendees, and locations MUST stay strictly on-device. Never send raw calendar events or busy slots to the cloud backend or Gemini unless the user explicitly asks about them in chat.
2. **ADR-009 (Accountless):** Do not require OAuth, Google/Apple account sign-in, or cloud calendar tokens; rely solely on OS-level `expo-calendar` permissions.
3. **ADR-010 (Graceful Degradation):** Permission denial, missing writable calendars, OS calendar errors, or running on `web` MUST NEVER crash `planSchedule()`, `ProposalExecutionService`, or `SettingsScreen`. Calendar read failures degrade to zero extra busy slots; calendar export failures record a non-fatal diagnostic without failing reminder persistence or notification scheduling.
4. **TDD-First:** Write failing tests in `frontend/src/__tests__/calendar.test.ts` before implementing each unit, verify they fail, implement the minimal code to pass, and re-run `npx jest`.
5. **Backward Compatibility:** New fields on `OccupancySources` and `PlanScheduleDependencies` MUST be optional so all existing scheduling tests and callers continue to work unmodified.

---

## Allowed Files

Only the following files may be created or modified during Phase 5.1 execution:
- `frontend/package.json` (add `expo-calendar`)
- `frontend/app.json` (add `expo-calendar` plugin and permission strings)
- `frontend/src/config/storage.ts` (add `CONFIG_KEYS` for calendar preferences)
- `frontend/src/services/calendarService.ts` (new: permissions, busy-slot fetching, idempotent export)
- `frontend/src/services/scheduling/occupancy.ts` (merge optional calendar busy slots + adapter)
- `frontend/src/services/scheduling/planSchedule.ts` (optional calendar occupancy wiring)
- `frontend/src/services/proposalExecutionService.ts` (optional non-blocking calendar export on approval)
- `frontend/src/components/ProposalCard.tsx` (calendar export badge/toggle for schedule proposals)
- `frontend/src/screens/SettingsScreen.tsx` (Calendar Integration permissions & settings section)
- `frontend/src/__tests__/calendar.test.ts` (new: comprehensive Jest unit tests)

---

## Global Constraints & Review Focus

### Global Constraints
- Pure scheduling invariants in `occupancy.ts` and `planSchedule.ts` remain read-only (zero DB writes, zero calendar writes).
- Never import `expo-calendar` directly inside `occupancy.ts` or `planSchedule.ts`—use injected `OccupancySources` / `CalendarService` adapters so pure Jest tests run without native modules.
- All `Date` / timestamp parsing must normalize to UTC epoch milliseconds (`number`) before interval clipping.

### Review Focus (5 Required Edge Cases)
1. **Permission Denied:** When `Calendar.requestCalendarPermissionsAsync()` or `getCalendarPermissionsAsync()` returns `'denied'`, `getBusySlots()` returns `{ status: 'denied', intervals: [], skippedAllDayCount: 0 }` and `exportSession()` returns `{ exported: false, reason: 'permission_denied' }` without throwing.
2. **Web Platform Fallback:** When `Platform.OS === 'web'`, `CalendarService` never calls native `expo-calendar` APIs (which may be undefined or throw on web), immediately returning `status: 'unavailable'` and empty intervals.
3. **All-Day Events:** All-day events (`event.allDay === true`) can span midnight-to-midnight in local or UTC representation and would otherwise block an entire 24-hour day of study slots. Default policy: exclude `allDay` events from hard busy-slot blocking (while counting them in `skippedAllDayCount`) unless `includeAllDayEvents: true` is explicitly passed, in which case their local day boundaries are clamped to `[planningStartMs, planningEndMs]`.
4. **Timezone Offsets:** Device calendar events may carry ISO strings with explicit offsets (e.g., `2026-12-03T09:00:00-05:00`), `Z` suffixes, or `Date` objects. `CalendarService` must parse via `Date.parse()` / `getTime()` (preserving true UTC epoch ms regardless of offset) and ignore unparseable dates safely.
5. **Duplicate Export Prevention:** Retrying a proposal or executing `recoverPendingProposals()` must never create duplicate calendar events. `exportSession()` checks for an existing event in `[startMs - 60_000, endMs + 60_000]` whose `notes` contains `[pa_action_id:<actionId>]` (or exact title + start time match) and returns `{ exported: true, eventId, deduplicated: true }` instead of calling `createEventAsync()` again.

---

## Bite-Sized Tasks

### Task 1: Install `expo-calendar`, Configure `app.json`, & Add Calendar Config Keys

**Files:**
- Modify: `frontend/package.json`
- Modify: `frontend/app.json`
- Modify: `frontend/src/config/storage.ts`

**Interfaces:**
```ts
// In frontend/src/config/storage.ts (extend existing CONFIG_KEYS)
export const CONFIG_KEYS = {
  // ...existing keys
  CALENDAR_SYNC_ENABLED: 'pa_calendar_sync_enabled',
  CALENDAR_EXPORT_ENABLED: 'pa_calendar_export_enabled',
  DEFAULT_EXPORT_CALENDAR_ID: 'pa_default_export_calendar_id',
} as const;
```

- [ ] **Step 1: Verify current `CONFIG_KEYS` and `app.json` plugins**
  Read `frontend/src/config/storage.ts` around `CONFIG_KEYS` (lines 160–231) to confirm exact key names and avoid collisions.

- [ ] **Step 2: Install `expo-calendar` compatible with Expo SDK 58**
  Run from `frontend/`:
  ```bash
  npx expo install expo-calendar
  ```
  Verify `frontend/package.json` now includes `"expo-calendar": "~58.x.x"`.

- [ ] **Step 3: Configure `expo-calendar` plugin in `frontend/app.json`**
  Add the `expo-calendar` plugin entry to `expo.plugins` in `frontend/app.json`:
  ```json
  [
    "expo-calendar",
    {
      "calendarPermission": "Allow Personal AI Assistant to read your calendar to avoid scheduling conflicts and optionally export approved study sessions."
    }
  ]
  ```

- [ ] **Step 4: Add calendar `CONFIG_KEYS` to `frontend/src/config/storage.ts`**
  Add `CALENDAR_SYNC_ENABLED`, `CALENDAR_EXPORT_ENABLED`, and `DEFAULT_EXPORT_CALENDAR_ID` to `CONFIG_KEYS`.

- [ ] **Step 5: Verify TypeScript compilation and commit**
  Run `cd frontend && npm run typecheck` (expected: 0 errors).
  Commit: `chore(calendar): install expo-calendar, configure app.json permissions, and add config keys`

---

### Task 2: Implement `CalendarService` (Permissions, Web Fallback, Busy Slots, Edge Cases)

**Files:**
- Create: `frontend/src/services/calendarService.ts`
- Create: `frontend/src/__tests__/calendar.test.ts`

**Interfaces:**
```ts
// frontend/src/services/calendarService.ts
import { TimeIntervalMs } from '../scheduler/types';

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
  reason?: 'unavailable_on_web' | 'permission_denied' | 'no_writable_calendar' | 'invalid_time' | 'error';
  error?: string;
}

export interface ExpoCalendarAdapter {
  getCalendarPermissionsAsync: () => Promise<{ status: string; canAskAgain?: boolean }>;
  requestCalendarPermissionsAsync: () => Promise<{ status: string; canAskAgain?: boolean }>;
  getCalendarsAsync: (entityType?: string) => Promise<Array<{ id: string; allowsModifications?: boolean; isPrimary?: boolean; title?: string }>>;
  getEventsAsync: (
    calendarIds: string[],
    startDate: Date,
    endDate: Date
  ) => Promise<Array<{ id?: string; title?: string; startDate: string | Date; endDate: string | Date; allDay?: boolean; notes?: string }>>;
  createEventAsync: (
    calendarId: string,
    details: { title: string; startDate: Date; endDate: Date; notes?: string; timeZone?: string }
  ) => Promise<string>;
}

export class CalendarService {
  constructor(private adapter?: ExpoCalendarAdapter) {}
  async getPermissionStatus(): Promise<CalendarPermissionResult>;
  async requestPermission(): Promise<CalendarPermissionResult>;
  async getBusySlots(startMs: number, endMs: number, options?: FetchBusySlotsOptions): Promise<FetchBusySlotsResult>;
  async exportSession(input: CalendarExportInput): Promise<CalendarExportResult>;
}

export const calendarService: CalendarService;
```

- [ ] **Step 1: Write failing tests for permissions, web fallback, all-day events, and timezone offsets**
  In `frontend/src/__tests__/calendar.test.ts`, mock `react-native` `Platform.OS` and inject a mock `ExpoCalendarAdapter` to test:
  1. `Platform.OS === 'web'` returns `{ status: 'unavailable', canAskAgain: false }` for `getPermissionStatus()` and `requestPermission()`, and `{ status: 'unavailable', intervals: [] }` for `getBusySlots()`.
  2. Permission `'denied'` returns `{ status: 'denied', intervals: [], skippedAllDayCount: 0 }` without throwing.
  3. Events with explicit timezone offsets (e.g., `2026-12-03T09:00:00-05:00` to `2026-12-03T10:30:00-05:00`) parse into exact UTC epoch ms intervals and clip to `[startMs, endMs]`.
  4. All-day events (`allDay: true`) are excluded by default (`skippedAllDayCount === 1`), and included/clamped when `includeAllDayEvents: true`.
  5. Adapter exceptions are caught gracefully and return `{ status: 'granted', intervals: [], error: ... }`.

- [ ] **Step 2: Run Jest to verify tests fail**
  Run: `cd frontend && npx jest src/__tests__/calendar.test.ts`
  Expected: FAIL (module `../services/calendarService` does not exist yet).

- [ ] **Step 3: Implement `frontend/src/services/calendarService.ts`**
  - Lazy-load `expo-calendar` inside a safe helper when `this.adapter` is not injected and `Platform.OS !== 'web'`.
  - Normalize `Date | string` via `typeof v === 'string' ? Date.parse(v) : v.getTime()`.
  - Filter out invalid intervals (`isNaN(s) || isNaN(e) || e <= s`), clip to `[startMs, endMs]`, and sort by `startMs`, `endMs`.
  - Implement `getBusySlots` as strictly read-only.

- [ ] **Step 4: Run Jest to verify Task 2 tests pass**
  Run: `cd frontend && npx jest src/__tests__/calendar.test.ts`
  Expected: PASS for all Task 2 test cases.

- [ ] **Step 5: Commit Task 2**
  Commit: `feat(calendar): add CalendarService with permissions, web fallback, and busy-slot fetching`

---

### Task 3: Merge Device Calendar Busy Slots into `occupancy.ts` and `planSchedule.ts`

**Files:**
- Modify: `frontend/src/services/scheduling/occupancy.ts`
- Modify: `frontend/src/services/scheduling/planSchedule.ts`
- Modify: `frontend/src/__tests__/calendar.test.ts`

**Interfaces:**
```ts
// In frontend/src/services/scheduling/occupancy.ts
export interface CalendarBusySlotItem {
  startMs: number;
  endMs: number;
  label?: string;
}

export interface OccupancySources {
  listActiveReminders: () => Promise<ActiveReminderItem[]>;
  listOpenProposals: () => Promise<OpenProposalItem[]>;
  listCalendarBusySlots?: (startMs: number, endMs: number) => Promise<CalendarBusySlotItem[]>;
}

export function createCalendarOccupancyAdapter(
  calService: Pick<CalendarService, 'getBusySlots'>
): (startMs: number, endMs: number) => Promise<CalendarBusySlotItem[]>;
```

- [ ] **Step 1: Write failing tests for calendar occupancy merging and `planSchedule` conflict avoidance**
  In `frontend/src/__tests__/calendar.test.ts`, add tests verifying:
  1. `assembleOccupiedIntervals()` merges `listCalendarBusySlots` with active reminders and open proposals, clips to `[planningStartMs, planningEndMs]`, and sorts deterministically.
  2. If `listCalendarBusySlots` throws or rejects, `assembleOccupiedIntervals()` degrades gracefully (returns reminder/proposal intervals without throwing).
  3. `planSchedule('Schedule 60m study tomorrow', nowMs, { occupancySources })` avoids a 2-hour device calendar event and schedules the study session in the remaining free window.

- [ ] **Step 2: Run Jest to verify new tests fail**
  Run: `cd frontend && npx jest src/__tests__/calendar.test.ts`
  Expected: FAIL (`listCalendarBusySlots` / `createCalendarOccupancyAdapter` not implemented).

- [ ] **Step 3: Implement `occupancy.ts` and `planSchedule.ts` updates**
  - In `frontend/src/services/scheduling/occupancy.ts`: add `CalendarBusySlotItem`, optional `listCalendarBusySlots` on `OccupancySources`, clip & push valid intervals in `assembleOccupiedIntervals()` inside a `try/catch` (incrementing `unparseableCount` only for invalid timestamps, never throwing on provider error), and export `createCalendarOccupancyAdapter`.
  - In `frontend/src/services/scheduling/planSchedule.ts`: keep `PlanScheduleDependencies.occupancySources` backward-compatible; optionally accept `calendarService` or `enableCalendarSync?: boolean` in `PlanScheduleDependencies` so callers that pass `calendarService` automatically attach `listCalendarBusySlots` when enabled.

- [ ] **Step 4: Run full Jest suite to verify pass and zero regressions**
  Run: `cd frontend && npx jest`
  Expected: All existing suites + `calendar.test.ts` PASS.

- [ ] **Step 5: Commit Task 3**
  Commit: `feat(scheduling): merge device calendar busy slots into occupancy and planSchedule`

---

### Task 4: Optional Export of Approved Study Sessions with Duplicate Prevention

**Files:**
- Modify: `frontend/src/services/calendarService.ts`
- Modify: `frontend/src/services/proposalExecutionService.ts`
- Modify: `frontend/src/__tests__/calendar.test.ts`

**Interfaces:**
```ts
// In frontend/src/services/proposalExecutionService.ts
export interface ProposalExecutionOptions {
  exportToCalendar?: boolean;
}

// Update approveAndExecute signature (backward-compatible optional 4th arg):
async approveAndExecute(
  proposalId: string,
  expectedVersion: number,
  clientOverride?: CloudCommitClient,
  options?: ProposalExecutionOptions
): Promise<ProposalExecutionResult>;
```

- [ ] **Step 1: Write failing tests for `exportSession()` duplicate prevention & non-blocking execution**
  In `frontend/src/__tests__/calendar.test.ts`, add tests for:
  1. `exportSession()` creates an event with `[pa_action_id:<actionId>]` in `notes` on the primary writable calendar.
  2. Calling `exportSession()` a second time with the same `actionId` when `getEventsAsync` returns the matching event returns `{ exported: true, eventId: existingId, deduplicated: true }` and does NOT call `createEventAsync` again.
  3. On `Platform.OS === 'web'` or permission `'denied'`, `exportSession()` returns `{ exported: false, reason: ... }` cleanly.
  4. `ProposalExecutionService.approveAndExecute(..., { exportToCalendar: true })` exports `create_scheduled_session` actions when enabled, and still succeeds (`result.success === true`) even if `calendarService.exportSession()` returns `{ exported: false, reason: 'permission_denied' }` or throws.

- [ ] **Step 2: Run Jest to verify new tests fail**
  Run: `cd frontend && npx jest src/__tests__/calendar.test.ts`
  Expected: FAIL (`exportSession` / `ProposalExecutionOptions` not implemented).

- [ ] **Step 3: Implement `exportSession()` in `calendarService.ts` and wire `ProposalExecutionService`**
  - In `CalendarService.exportSession()`:
    - Check `Platform.OS === 'web'` -> `{ exported: false, reason: 'unavailable_on_web' }`.
    - Validate `startMs` and `durationMins > 0` -> `{ exported: false, reason: 'invalid_time' }`.
    - Check permission (`getPermissionStatus()`); if not `'granted'`, return `{ exported: false, reason: 'permission_denied' }`.
    - Resolve writable calendar (`calendarId` or primary/first `allowsModifications: true` calendar); if none, return `{ exported: false, reason: 'no_writable_calendar' }`.
    - Query `getEventsAsync([targetCalId], new Date(startMs - 60_000), new Date(endMs + 60_000))` and check for `notes?.includes(`[pa_action_id:${input.actionId}]`)` or exact `title` + `startMs` match; if found, return `{ exported: true, eventId: match.id, deduplicated: true }`.
    - Otherwise call `createEventAsync()` with `notes` containing `[pa_action_id:${input.actionId}]`.
  - In `ProposalExecutionService`:
    - Accept optional `calendarService` dependency in constructor (defaulting to `calendarService` singleton) and optional `options?: ProposalExecutionOptions` in `approveAndExecute()`.
    - When `options?.exportToCalendar` is true (or `options?.exportToCalendar === undefined` and `AppConfigStore.getItem(CONFIG_KEYS.CALENDAR_EXPORT_ENABLED)` is `'true'`), export `create_scheduled_session` actions in a `try/catch` after local/cloud execution succeeds, attaching `exportedCalendarEventIds` to `execution_result` JSON without ever failing the proposal execution.

- [ ] **Step 4: Run full Jest suite to verify pass**
  Run: `cd frontend && npx jest`
  Expected: All suites PASS.

- [ ] **Step 5: Commit Task 4**
  Commit: `feat(calendar): add idempotent session export to ProposalExecutionService`

---

### Task 5: UI Controls in `SettingsScreen.tsx` and `ProposalCard.tsx`

**Files:**
- Modify: `frontend/src/screens/SettingsScreen.tsx`
- Modify: `frontend/src/components/ProposalCard.tsx`
- Modify: `frontend/src/__tests__/calendar.test.ts`

**Interfaces:**
```ts
// In frontend/src/components/ProposalCard.tsx (extend ProposalCardProps)
export interface ProposalCardProps {
  // ...existing props
  onApprove: (proposalId: string, version: number, options?: { exportToCalendar?: boolean }) => Promise<void>;
  calendarExportDefault?: boolean;
}
```

- [ ] **Step 1: Write failing test for `ProposalCard` export option / `SettingsScreen` calendar state helper**
  In `frontend/src/__tests__/calendar.test.ts`, add tests verifying:
  1. `CALENDAR_SYNC_ENABLED` and `CALENDAR_EXPORT_ENABLED` persistence round-trip via `AppConfigStore`.
  2. `ProposalCard` passes `{ exportToCalendar }` to `onApprove` when toggled on schedule proposals (or verify component props/behavior cleanly).

- [ ] **Step 2: Run Jest to verify new test fails**
  Run: `cd frontend && npx jest src/__tests__/calendar.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement UI in `SettingsScreen.tsx` and `ProposalCard.tsx`**
  - In `SettingsScreen.tsx`:
    - Load `calendarService.getPermissionStatus()`, `CALENDAR_SYNC_ENABLED`, and `CALENDAR_EXPORT_ENABLED` in `loadConfigurationStatus()`.
    - Add a "Device Calendar Integration" card displaying permission status badge, a "Grant Calendar Access" button (hidden/disabled on `Platform.OS === 'web'` with clear "Unavailable on Web" note), a toggle for "Avoid Calendar Conflicts" (`CALENDAR_SYNC_ENABLED`), and a toggle for "Auto-Export Approved Sessions" (`CALENDAR_EXPORT_ENABLED`).
  - In `ProposalCard.tsx`:
    - For proposals with `proposal_type === 'schedule'` (or containing `create_scheduled_session` actions) in `pending_approval` state, render a compact toggle pill `"Export to device calendar"` initialized from `calendarExportDefault` and pass `{ exportToCalendar }` into `onApprove(proposal.id, proposal.version, { exportToCalendar })`.
    - For executed proposals whose `execution_result` JSON contains `exportedCalendarEventIds`, display a subtle `"📅 Exported to device calendar"` badge.

- [ ] **Step 4: Run full Jest suite and TypeScript typecheck**
  Run:
  ```bash
  cd frontend && npx jest
  cd frontend && npm run typecheck
  ```
  Expected: All Jest tests PASS and `tsc --noEmit` exits 0.

- [ ] **Step 5: Commit Task 5**
  Commit: `feat(ui): add calendar permission/sync settings and ProposalCard export toggle`
