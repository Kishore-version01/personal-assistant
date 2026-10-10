# Personal AI Assistant — Mobile Frontend (Expo / React Native)

React Native + Expo mobile client for the Personal AI Assistant.

---

## 1. Setup & Installation

Ensure Node.js ($\ge$ v20) and npm are installed.

```bash
cd frontend
npm install
```

---

## 2. Running the Application

### Start Expo Development Server
```bash
npm start
```
Or with specific platforms:
* **Web:** `npm run web`
* **Android:** `npm run android`
* **iOS:** `npm run ios`

### Running in Expo Go
1. Install the **Expo Go** app from Google Play Store or Apple App Store.
2. Start the dev server: `npm start` (or `npx expo start -c` for clean cache).
3. Scan the QR code displayed in the terminal using your phone camera (iOS) or the Expo Go app (Android).

> **Important Limitation for Android Expo Go (SDK 53+)**:
> Remote push notifications cannot be received in Expo Go on Android starting with Expo SDK 53.
> `expo-notifications` executes `DevicePushTokenAutoRegistration.fx` at bundle load time which throws `warnOfExpoGoPushUsage` if imported under Android Expo Go.
> The app employs `src/config/capabilities.ts` to detect Android Expo Go prior to loading native notification modules, lazily isolating `expo-notifications` to prevent runtime crashes while preserving full remote push functionality for custom development builds (`npx expo run:android` or EAS Build).

---

## 3. Running Frontend Tests & Type Checking

### Unit Tests
Runs automated unit tests with mocked native APIs (`expo-secure-store`, `@react-native-async-storage/async-storage`, `expo-notifications`, `expo-constants`, `expo-device`):

```bash
npm test
```

### TypeScript Strict Type Checking
```bash
npm run typecheck
```

---

## 4. Settings & Secure Credential Management (Phase 4.2)

The application provides a dedicated **Settings** screen (accessible via the `⚙️ Settings` button in the top navigation bar).

### A. Google Gemini API Configuration
* **Local Storage**: The Gemini API key is stored exclusively on-device in hardware-backed secure storage via `SecureCredentialStore` (`expo-secure-store`).
* **Never Sent to Backend**: The key is transmitted directly and exclusively to Google's official Gemini endpoint. It is **never** sent to the cloud backend or included in server payloads.
* **Masked by Default**: Keys are masked with a show/hide toggle. Once saved, the visible input is cleared, and the screen displays `CONFIGURED` rather than echoing the raw secret.
* **Testing Gemini**: Tapping **Test Gemini Connection** sends a lightweight 1-token probe directly to `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent` using the `x-goog-api-key` header.

### B. Cloud Backend Configuration
* **Cloud API Base URL**: Non-secret configuration stored on-device in `AppConfigStore` (`AsyncStorage`). Accepts development URLs (`http://192.168.1.x:8000`), emulator loopback aliases (`http://10.0.2.2:8000`), or production HTTPS URLs.
* **Cloud API Authentication Key**: Sensitive API key (`X-API-Key`) stored in `SecureCredentialStore` (`expo-secure-store`). Never sent to Google.
* **Testing Cloud Connection**: Tapping **Test Cloud Connection** calls the verified read-only `GET /health` endpoint. It **never** calls mutating endpoints such as `POST /api/v1/plans/commit`.

### C. Troubleshooting Phone Connections to Local Backend
* **`localhost` on Physical Devices**: When running on a physical phone, `localhost` refers to the phone itself. To connect to your computer's local FastAPI server:
  1. Find your computer's local Wi-Fi IP address (e.g. run `ipconfig` on Windows, look for IPv4 like `192.168.1.15`).
  2. Start the FastAPI server binding to all interfaces:
     `uvicorn cloud.api.app:app --host 0.0.0.0 --port 8000`
  3. Enter `http://192.168.1.15:8000` in the Cloud Base URL input in Settings.
  4. Ensure both your computer and phone are connected to the same Wi-Fi network and firewall allows port 8000.

---

## 5. Native Push Notifications & Development Builds

### Push Notification Status
* **Status States**: `not_requested`, `registered`, `permission_denied`, `configuration_missing`, `registration_failed`, `unsupported_environment`.
* **Android Expo Go (SDK 53+)**: Correctly reports `unsupported_environment` with an informative warning. No broken native calls are made, and no fake tokens are generated.

### Preparing Custom Development Builds for Push Testing
For actual remote push delivery on physical Android devices:
1. Initialize EAS: `npx eas init` (places `projectId` into `app.json` under `extra.eas.projectId`).
2. Build development client:
   ```bash
   npx eas build --profile development --platform android
   ```
3. Install the resulting development APK on your physical device.
4. Launch with `npx expo start --dev-client`.
5. Tapping "Enable Push Notifications" will acquire a genuine `ExponentPushToken[...]`.

---

## 6. Testing Verification Status

* **Automated Test Suite**: 197 unit & integration tests passing across 16 test suites (`chat.test.ts`, `routing.test.ts`, `memory.test.ts`, `privacy.test.ts`, `gemini.test.ts`, `integration.test.ts`, `reconciliation.test.ts`, `scheduler.test.ts`, `reminders.test.ts`, `database.test.ts`, `storage.test.ts`, `settings.test.ts`, `connection.test.ts`, `notifications.test.ts`, `env.test.ts`, `capabilities.test.ts`).
* **Test Double vs Native SQLite**: Jest tests use an asynchronous in-memory SQLite double (`InMemorySQLiteDatabase`) that faithfully models tables, foreign keys, transaction rollbacks, and async query contracts. Native SQLite testing requires physical Android/iOS hardware or a native development build due to C++ bindings.
* **TypeScript Strict Check**: Passes with 0 errors (`tsc --noEmit`).
* **Database Encryption at Rest**: **NOT IMPLEMENTED**. The local SQLite database (`assistant_local.db`) is stored unencrypted in the sandboxed app storage directory. (Hardware platform sandbox protection applies).
* **Strict Privacy Mode (Default ON)**: Centralized application-enforced policy gate blocks all external AI reasoning and cloud transmission by default. Fails closed on storage failure.
* **Network & Privacy Isolation**: Fully verified. Local reminder and memory operations make zero network requests and function completely offline without backend, Gemini, or push tokens.
* **Backend Regression**: All 789 Python backend tests pass cleanly with 0 regressions (4 Supabase RPC tests skipped as expected).

---

## 7. Local Persistence & Reminder Engine (Phase 4.3)

### Local Database Architecture
* **Technology**: `expo-sqlite: ~57.0.4` with modern async APIs (`openDatabaseAsync`, `runAsync`, `getAllAsync`, `getFirstAsync`).
* **Abstraction**: `ISQLiteDatabase` and `DatabaseManager` provide a single, concurrency-safe access path with an `InMemorySQLiteDatabase` test double for Jest.
* **Schema & Migrations**: Schema versioning via `PRAGMA user_version`. Foreign keys enforced (`PRAGMA foreign_keys = ON;`).

### Relational Schema (Version 1)
1. `local_conversations`: Local chat sessions (`id`, `title`, `created_at`, `updated_at`, `metadata`).
2. `local_messages`: Chronological conversation messages (`id`, `conversation_id REFERENCES local_conversations(id) ON DELETE CASCADE`, `role CHECK(role IN ('user','assistant','system'))`, `content`, `created_at`, `route`).
3. `local_memories`: Offline personal memory facts/preferences (`id`, `memory_type`, `content`, `created_at`, `updated_at`).
4. `local_reminders`: Local reminder schedule items (`id`, `title`, `body`, `scheduled_at`, `status CHECK(status IN ('active','completed','cancelled','missed'))`, `created_at`, `updated_at`, `notification_id`, `delivery_metadata`).

### Reminder Lifecycle & Invariants
* **Stable IDs**: Reminders use application-level stable UUIDs independent of OS notification IDs.
* **Duplicate Protection**: Creating a reminder with an already-persisted ID is rejected to prevent duplicate scheduling under network or async retries.
* **Timestamp Normalization**: All `scheduled_at` timestamps are normalized to ISO-8601 UTC strings (`new Date(ts).toISOString()`), ensuring lexicographical sort in SQLite matches chronological order.
* **Inactive Status Invariant**: `getActiveReminders()` returns strictly `status = 'active'` items. Completed, cancelled, and missed reminders are excluded.

### Past-Due Reminder Policy
1. **Definition**: An active reminder is past-due when `scheduled_at <= now`.
2. **Offline Resilience**: When the device is offline or process is terminated, past-due reminders must **never** trigger retroactive loud alerts upon application wake.
3. **Missed Transition**: Past-due reminders can be evaluated via `getPastDueReminders(cutoff)` and transitioned to `'missed'` status via `markPastDueAsMissed(cutoff)`. Once marked missed, they are safely excluded from active OS scheduling.

---

## 8. Native OS Notification Scheduler (Stage 4.3.3)

### Service Architecture (`LocalNotificationScheduler`)
* **Mode A Local Delivery**: Uses `expo-notifications`' `scheduleNotificationAsync` to schedule native alarms directly with Android AlarmManager / iOS NotificationCenter. Requires no internet connection, cloud account, or backend server.
* **Decoupled Identifiers**: The returned OS notification ID is stored in `local_reminders.notification_id`. The application-level stable reminder ID is included in the notification metadata (`data: { reminderId: reminder.id, source: 'personal-ai-assistant' }`).
* **Partial Failure Rollback Strategy**: If OS scheduling succeeds but saving `notification_id` to SQLite fails, the service immediately invokes `cancelScheduledNotificationAsync(osNotificationId)` to roll back the OS notification. If rollback fails, a diagnostic error is raised and the partial failure is surfaced.
* **Cancellation Failure Handling**: If OS notification cancellation throws an error, the scheduler does **not** clear `notification_id` in SQLite, preserving the pointer for subsequent reconciliation retries.
* **Non-Destructive Permission Handling**: If notification permission is denied, the reminder record is preserved safely in SQLite with `notification_id = null`.
* **Expired Reminder Protection**: Reminders with `scheduled_at <= now` are rejected at schedule-time to prevent immediate loud spam.
* **Cancellation & Completion**: `cancelReminder(id)` and `completeReminder(id)` cancel the active OS notification before updating the reminder status in SQLite.

---

## 9. App-Wake Reconciliation Service (Stage 4.3.4 & 4.3.5)

### Service Architecture (`ReminderReconciliationService`)
* **Lifecycle Triggers**: Automatically executes non-blockingly upon application launch and on foreground resume (`AppState.addEventListener('change', ...)`).
* **Single-Flight Concurrency**: Simultaneous or overlapping reconciliation calls await the same active in-flight promise, guaranteeing zero duplicate scheduling races.
* **Reconciliation Cases**:
  - **Case A (Both Exist)**: Retains existing scheduled notification without rescheduling; updates SQLite `notification_id` if out of sync.
  - **Case B (Active Reminder, Missing Notification)**: Restores missing notification if scheduled time is in the future; clears stale ID before scheduling to avoid false rejections.
  - **Case C (Inactive Reminder, Obsolete Notification)**: Cancels pending OS notification if reminder is `cancelled`, `completed`, or `missed`. Only clears SQLite pointer if cancellation succeeds.
  - **Case D (Orphaned App Notification)**: Cancels scheduled OS notifications tagged `source: 'personal-ai-assistant'` whose reminder records no longer exist in SQLite. Strictly preserves third-party or unrelated notifications.
  - **Case E (Past-Due Reminder)**: Rejects scheduling expired reminders as immediate loud alarms.
  - **Case F & G (Permission Denied / Unsupported Environment)**: Degrades safely, preserves database state, avoids repetitive permission nagging.
  - **Case H & I (DB / Enumeration Failure)**: Preserves existing state; does not cancel or reschedule speculatively.

---

## 10. End-to-End Integration Test Scenarios (`src/__tests__/integration.test.ts`)

1. **Scenario 1**: Create reminder -> persist -> schedule notification -> verify ID persistence.
2. **Scenario 2**: Create reminder -> schedule -> cancel -> verify local state and notification cancellation.
3. **Scenario 3**: Create reminder -> schedule -> complete -> verify it cannot be rescheduled.
4. **Scenario 4**: Create reminder -> schedule -> simulate app restart -> reconcile -> verify no duplicate.
5. **Scenario 5**: Create reminder -> simulate missing OS notification -> reconcile -> verify restoration.
6. **Scenario 6**: Create reminder -> simulate notification enumeration failure -> reconcile -> verify no mass rescheduling.
7. **Scenario 7**: Create reminder -> simulate database failure -> reconcile -> verify no speculative cancellation.
8. **Scenario 8**: Simulate scheduling success followed by DB failure & rollback failure -> verify partial failure reported.
9. **Scenario 9**: Simulate cancellation failure -> verify OS notification ID is preserved for retry.
10. **Scenario 10**: Run reconciliation concurrently and repeatedly -> verify duplicate prevention and single-flight execution.
11. **Scenario 11**: Run reminder workflow with global network requests blocked -> verify all operations remain strictly local.

---

## 11. Physical Android Device Verification Checklist

To perform physical hardware verification using a custom development build:
```bash
npx expo run:android   # or install EAS development build APK
```

| Check | Scenario | Verification Criteria | Status |
|---|---|---|---|
| 1 | Database Initialization | `assistant_local.db` created, tables & PRAGMA user_version = 1 on native SQLite | **PENDING** |
| 2 | Reminder Persistence | Reminders created survive process termination and device power cycles | **PENDING** |
| 3 | Permission Handling | Prompts user on first schedule; preserves record if user denies | **PENDING** |
| 4 | OS Notification Delivery | Android AlarmManager fires heads-up notification at exact scheduled instant | **PENDING** |
| 5 | Notification Cancellation | Cancelling in app dismisses/cancels scheduled alarm in AlarmManager | **PENDING** |
| 6 | Completion Rescheduling Guard | Completed reminders cannot be scheduled or resurrected by wake | **PENDING** |
| 7 | App-Wake Reconciliation | Force-killing and reopening app reconciles state cleanly | **PENDING** |
| 8 | Duplicate Prevention | Rapid foregrounding does not spawn duplicate OS alarms | **PENDING** |
| 9 | Offline Operation | Full creation, scheduling, and alarms work in Airplane Mode | **PENDING** |

*(Note: In automated desktop CI/CD, all native device checks are marked PENDING until executed on physical Android hardware).*

---

## 12. Chat Interface, Local Memory & Privacy Enforcement (Phase 4.4)

### Architecture & Pipeline Overview
1. **Chat Screen (`src/screens/ChatScreen.tsx`)**:
   - Primary application screen displaying chronological message history.
   - Visually distinct message bubbles for user (blue, right-aligned) and assistant (white, left-aligned).
   - Real-time processing route badge indicators:
     - `Local / Deterministic` (Green): Handled entirely on-device via SQLite & OS scheduler with 0 network calls.
     - `Gemini / External` (Purple): Complex reasoning executed via Google Gemini with bounded context.
     - `Local / Privacy Blocked` (Amber): External request blocked by Strict Privacy Mode; restriction explained.
     - `External Error` (Red): Network or API issue with Gemini; message preserved locally.
   - Prevents duplicate message submission with input disabling and submitting reference locks.
   - Supports creating new conversations and switching to Settings.

2. **Deterministic-First Router (`src/services/deterministicRouter.ts`)**:
   - Evaluates commands on-device without network calls.
   - Handles:
     - Reminder creation: `"Remind me to study at 7 PM"`, `"Remind me to stretch in 20 minutes"`.
     - Reminder queries: `"Show my reminders"`, `"List reminders"`.
     - Reminder cancellation: `"Cancel reminder study"`.
     - Memory storage: `"Remember that I like black coffee"`.
     - Memory queries: `"What do you remember?"`, `"List memories"`.
     - Capabilities/Help: `"Help"`, `"What can you do?"`.
   - Only escalates to external AI when query cannot be resolved by local deterministic rules.

3. **Privacy-Preserving Local Memory Retrieval (`src/services/memoryRetrieval.ts`)**:
   - Operates exclusively on SQLite `local_memories` table.
   - Tokenizes search queries and scores candidate memories by relevance.
   - **Strict Irrelevance Filtering**: Memories with 0 relevance are completely excluded.
   - **Strict Privacy Budgets**: Maximum 3 entries, maximum 200 characters per entry, maximum 500 total characters.
   - Never uploads full memory database or unfiltered conversation histories.
   - Zero vector databases, external embeddings, or cloud sync.

4. **Centralized Privacy Policy Service (`src/services/privacyPolicy.ts`)**:
   - **Strict Privacy Mode defaults to ON** on fresh install.
   - Stored in persistent local configuration (`pa_config_strict_privacy_mode`).
   - **Fail-Closed Safety**: Defaults to DENY if storage fails or preference cannot be read.
   - **Application-Level Boundary**: Outgoing requests to Google Gemini or cloud services must pass through `enforcePrivacyPolicy()`.
   - When ON: 100% of messages, memories, and reminders remain on-device; external calls are blocked.
   - When OFF: Minimal prompt and bounded memory context are transmitted to Gemini only when escalated by router.

5. **Direct Gemini REST Client (`src/services/geminiClient.ts`)**:
   - Calls Google Gemini endpoint directly with `x-goog-api-key` header from hardware-backed `SecureStore`.
   - Never sends API keys or user data to the cloud backend.
   - Sanitized errors: never leaks credentials or user prompts in error logs.

### Data Privacy & Storage Boundary Summary
- **What stays strictly on-device**:
  - All reminder details, local notification IDs, conversation histories, memories, and database rows.
  - Strict Privacy Mode state and application configurations.
- **What may be sent to Google Gemini (ONLY when Strict Privacy Mode is OFF)**:
  - The current query prompt and up to 3 relevant, character-bounded local memories (max 500 chars total).
  - Sent directly to Google's official API (`generativelanguage.googleapis.com`); never sent to cloud backend.
- **Database Encryption Notice**:
  - The local SQLite database (`assistant_local.db`) is protected by operating system app sandboxing. Application-level database encryption at rest (e.g. SQLCipher) has not been implemented.

---

## 7. Proposal Cards & Human Approval Gate (Phase 4.5)

### Core Architectural Principle: Proposal is NOT Execution
The assistant rigorously distinguishes between:
1. **Understanding a request**
2. **Preparing a proposed action**
3. **Showing the proposal card to the user**
4. **Receiving explicit human approval**
5. **Executing the approved action on-device**
6. **Confirming the actual execution result**

Generating a proposal, displaying a proposal, navigating away, or restarting the application **never** executes pending proposals. An AI-generated message stating "I have scheduled your reminder" is not evidence of execution; only the `ProposalExecutionService` confirms execution through local persistence and scheduler results.

### Proposal Data Model & SQLite Persistence (`local_proposals`)
- **Schema Migration 2**: Adds `local_proposals` table to SQLite (`CURRENT_SCHEMA_VERSION = 2`).
- **Columns**: `id`, `conversation_id`, `message_id`, `proposal_type`, `title`, `description`, `proposed_actions`, `delivery_method`, `feasibility_status`, `warnings`, `status`, `version`, `created_at`, `updated_at`, `approval_timestamp`, `execution_status`, `execution_result`.
- **Survives restarts**: Pending proposals remain in SQLite across app shutdowns and resumes.

### State Machine & Transitions
Valid state transitions:
- `draft` $\to$ `pending_approval`
- `pending_approval` $\to$ `approved` | `rejected` | `invalidated`
- `approved` $\to$ `executing` | `pending_approval` (on edit) | `invalidated`
- `executing` $\to$ `executed` | `failed`
- `failed` $\to$ `executing` (recovery retry) | `invalidated`

**Terminal states**: `executed`, `rejected`, and `invalidated` cannot be re-executed or re-approved.

### Versioning & Preventing Stale Approvals
- Proposals carry an integer `version` (starting at 1).
- Editing safe fields (`title`, `scheduledAt`, `deliveryMethod`, `durationMins`) increments `version = version + 1`, resets status to `pending_approval`, and clears prior `approval_timestamp`.
- Approval requests check exact `expectedVersion`; stale versions are rejected to prevent approving out-of-date proposals.

### Human Approval Gate & UI (`src/components/ProposalCard.tsx`)
- Renders proposal details, delivery method (`📱 Local` vs `☁️ Cloud`), feasibility badge, and action buttons.
- Explicit buttons:
  - `[Approve]`: Enforces state transitions, version checks, and in-flight mutex locks.
  - `[Reject]`: Permanently transitions to terminal `rejected` state.
  - `[Edit]`: Opens inline editor for parameter refinement, bumping the revision.
  - `[Retry Notification]`: Enables recovering from partial failures.

### Local Execution vs Cloud Delivery Boundary
- **Local Delivery**: Default mode. Persists reminder via `ReminderRepository` and schedules native OS notification via `LocalNotificationScheduler`.
  - **Partial Failure Handling**: If local SQLite write succeeds but notification scheduling fails, proposal transitions to `failed` with `execution_status: 'partial_failure'`. The reminder is **not** deleted; recovery can be retried via `retryFailedProposal()`.
- **Cloud Delivery Boundary**: If cloud delivery is selected and approved, proposal is marked `approved` with `execution_status: 'deferred_to_phase_4_6'`. **Zero network calls are made; remote push registration and cloud commits remain strictly deferred to Phase 4.6.**

---

## 9. Phase 4.5.1 — Proposal Execution Safety Remediation

Phase 4.5.1 remediates confirmed concurrency, crash recovery, and notification retry defects:

1. **Atomic Conditional State Transitions**:
   - `transitionStatus()` in `ProposalRepository` enforces conditional SQL `UPDATE local_proposals SET ... WHERE id = ? AND status IN (...) AND version = ?`.
   - Checks `changes === 1`. If `0`, checks latest record to report exact conflict (version mismatch or illegal state). Concurrently claiming the same transition is blocked at the database level.
2. **Edit-vs-Execution Race Protection**:
   - `atomicEdit()` conditionally executes `UPDATE local_proposals SET ... WHERE id = ? AND version = ? AND status IN ('pending_approval', 'approved')`.
   - If execution claimed the proposal first, the edit fails with an atomic state conflict.
   - If edit won the race, it bumps `version = version + 1`, clears prior approval, and resets status to `pending_approval`. Stale executions on older versions fail with version conflict.
3. **Startup & Resume Crash Recovery**:
   - `recoverInterruptedProposals()` runs after SQLite database initialization and OS notification reconciliation on app startup and foreground resume.
   - Distinguishes:
     - *Case A (No reminder in SQLite)*: Interrupted before local persistence; transitions proposal to `failed` (`safe to retry or re-approve`).
     - *Case B (Reminder exists, notification missing)*: If past due, marks reminder missed & proposal partial failure. If future, schedules notification and repairs proposal to `executed`.
     - *Case C (Reminder and notification both exist)*: Confirms active state and repairs proposal to `executed`.
     - *Case D (Notification scheduled in OS but SQLite ID missing)*: Matches by stable `reminderId` metadata, repairs SQLite reminder, and marks proposal `executed`.
     - *Case E (Notification scheduling failed)*: Marks proposal `failed` (`partial_failure`).
     - *Case F (Uncertain outcome)*: Marks proposal `failed` without speculative re-execution.
   - Unapproved or rejected proposals are **never** executed during recovery.
4. **Safe Notification Retries**:
   - `LocalNotificationScheduler.scheduleReminder()` includes pre-scheduling duplicate check by enumerating OS notifications and matching `data.reminderId`. Reuses existing OS notification identifiers to eliminate duplicate alert risks.
   - `approveAndExecute()` and `retryFailedProposal()` recognize `already_scheduled` with an active reminder notification ID as successful rather than failing.
5. **Duplicate Reminder Prevention & Collision Validation (Phase 4.5.3)**:
   - Checks stable action ID. Reuses a pre-existing reminder only after validating that both `title` and normalized `scheduled_at` match the proposed action exactly.
   - If either field differs, rejects execution with an explicit collision error and preserves the existing reminder untouched without scheduling additional OS alerts.





