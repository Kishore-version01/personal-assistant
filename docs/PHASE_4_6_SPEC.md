# Section 1: Global Context & Privacy Invariants

The app is privacy first. No personal data, notes, conversation or memories leave the device. The only thing that may sent to cloud is the, notifications delivery confirmation and scheduled sessions token/status for cloud scheduling and not persistent storage. In case of failure the app should gracefully fallback and use the local OS `expo-notification`. All user data is stored in `SQLite` database on the device and is encrypted with `expo-secure-store`.

The cloud strictly receives:

* An anonymous push token (ExponentPushToken[...]).
* The timing envelope (start, end, duration_mins).
* A sanitized notification title.

The database to handle has been intialised and maintained in cloud/db/schema.sql --> schedule schema (line: 16-59)

---

# Section 2: Shared API & Data Contracts (Single Source of Truth)

## Device Registration Endpoint Contract

```http
POST /api/v1/devices/register

Authorization: Bearer <cloud_api_key>
Content-Type: application/json
```

**Request Body:**

```json
{
  "device_id": "uuid-or-string",
  "push_token": "ExponentPushToken[...]",
  "platform": "ios" | "android" | "web" | "unknown"
}
```

**Response Body (200 OK):**

```json
{
  "status": "registered",
  "device_id": "string",
  "registered_at": "2026-10-18T09:00:00Z"
}
```

## Expo Push Dispatch Payload Contract

Endpoint: https://exp.host/--/api/v2/push/send

Format, headers, and ticket response parsing (data[].status === "ok" | "error").

---

# Section 3: Tasks

There will be 5 agents working on this from 5 different worktrees. Hence here is the task each task will be done by each agents to reduce confusion and collision in work.

## Agent 1: Real Expo Push Provider (Backend)

**The problem:** Currently, the cloud backend has a scheduler that wakes up when a session is due, but it only has a fake test provider (FakeNotificationProvider) that pretends to send push notifications in memory. It cannot actually ring a real phone.

**The task:** Create cloud/notifications/expo_provider.py, which is a HTTP client which takes the anonymous push token (ExponentPushToken[...]), packages title and time, and makes an actual HTTPS call to Expo's push API (https://exp.host/--/api/v2/push/send). (e.g., if the user uninstalled the app → marks the token invalid; if the network times out → tells the scheduler to retry in 30 seconds).

**How It Is Verified:**

Agent 1 writes tests/unit/test_expo_provider.py with mock network responses to prove that successful sends, timeouts, and invalid tokens are all handled without crashing.

The test must also be written with edge cases.

**Worktree Branch:** `feat/expo-provider`

**Reference Files (Read-Only):**

* `cloud/notifications/provider.py` (Base classes: NotificationProvider, NotificationDeliveryRequest, DeliveryStatus)
* `cloud/notifications/dispatcher.py` (Dispatcher logic calling provider.deliver())
* docs/PHASE_4_6_SPEC.md (Section 2.3 for Expo push payload contract)
* RULE.md

**Files to Modify:**

* `cloud/notifications/__init__.py` (Export ExpoPushNotificationProvider)

**Files to Create:**

* cloud/notifications/expo_provider.py (HTTP client sending to https://exp.host/--/api/v2/push/send)
* `tests/unit/test_expo_provider.py` (Unit tests with mocks: 200 success, 400 error, DeviceNotRegistered, timeouts)

**Verification Command:**

`.venv\Scripts\pytest tests/unit/test_expo_provider.py`

---

## Agent-2: Device Registration API Endpoint (Backend)

**The Problem:** The cloud server needs an address book to know where to send notifications. Mobile operating systems (iOS and Android) periodically rotate push tokens for security. There is currently no API endpoint for the phone to register or update its push token.

**The task:** Agent 2 creates cloud/api/routes/devices.py with an endpoint POST /api/v1/devices/register. When the phone calls this route with its API key, device ID, and push token, the backend validates the format and saves or updates the device record in the database.

**How It Is Verified:** Agent 2 writes tests/integration/test_device_registration.py, verifying that authorized devices can register tokens, unauthorized requests get rejected with 401 Unauthorized, and updated tokens overwrite old ones.

The test must also be written with edge cases.

**Worktree Branch:** feat/device-api

**Reference Files (Read-Only):**

* cloud/api/dependencies.py (API key verification: verify_api_key)
* cloud/api/routes/planning.py (Reference for route structure and error handling)
* docs/PHASE_4_6_SPEC.md (Section 2.1 for request/response schemas)
* RULE.md

**Files to Modify:**

* cloud/api/app.py (Mount the new devices router under /api/v1)
* cloud/db/base.py & cloud/db/in_memory_session_repo.py (Add device upsert methods)

**Files to Create:**

* cloud/api/routes/devices.py (Endpoint POST /api/v1/devices/register)
* tests/integration/test_device_registration.py (Integration tests: happy path, 401 unauthorized, invalid token, token updates)

**Verification Command:**

`.venv\Scripts\pytest tests/integration/test_device_registration.py`

---

## Task 3: Device Push Token Sync & Handshake (Frontend)

**The problem:** The mobile currently is aware of its own push tokens from IOS/Android, but there is no mechanism for it to communicate with the cloud backend, which is created in the `task-2`.

**Task:** Add a sync method in `frontend/src/services/notifications.ts` and connects it to connection.ts. When the app launches or when the user tests their cloud connection in SettingsScreen, the app automatically makes the HTTP call to POST `/api/v1/devices/register` to register its push token. When a network-dependent operation fails due to a lack of internet connectivity, the application must gracefully handle the failure without crashing. Detect network unavailability using the platform's connectivity APIs and handle connection-related exceptions, including connection errors and request timeouts. Display a user-friendly, non-blocking error message through a popup or toast notification, and log the error with relevant diagnostic details, including the operation, timestamp, and exception type. Preserve the application's current state and allow the user to retry the operation once connectivity is restored. Avoid exposing sensitive information in error messages or logs.

**Note:** Log the error with console.error

**Verification:** Write `frontend/src/__tests__/deviceRegistration.test.ts` to verify that the handshake executes properly and handles network disconnects gracefully.

The test must also be written with edge cases.

**Worktree Branch:** feat/fe-device-sync

**Reference Files (Read-Only):**

* frontend/src/config/storage.ts (Credentials: CLOUD_URL, CLOUD_API_KEY)
* docs/PHASE_4_6_SPEC.md (Section 2.1 & Task 3 network resilience rules)
* RULE.md (Network resilience, console.error logging, non-blocking popup)

**Files to Modify:**

* frontend/src/services/notifications.ts (Add syncDeviceToken method)
* frontend/src/services/connection.ts (Trigger device sync during cloud health verification)

**Files to Create:**

* frontend/src/**`__tests__`**/deviceRegistration.test.ts (Tests: token registration, offline network error popup, logging)

**Verification Command:**

`npm test -- deviceRegistration.test.ts`

---

## Task-4: Set Proposal Default to Cloud (Frontend)

**The Problem:** Right now, when the user ask the assistant to schedule a focus block or reminder, the generated Proposal Card defaults to delivery_method: 'local'. Since we have decided Cloud is the preferred primary delivery method, this default needs to change.

**The task:** update `proposalService.ts` and ProposalCard.tsx so that every newly generated proposal card has "Cloud" pre-selected by default. The UI radio buttons remain intact so you can still manually tap "Local" if you want a purely offline reminder.

**Verification:** updates `frontend/src/__tests__/proposals.test.ts` to assert that all new proposals default to 'cloud'. The test must also be written with edge cases.

**Worktree Branch:** feat/fe-default-cloud

**Reference Files (Read-Only):**

* frontend/src/db/types.ts (LocalProposal interface and delivery_method)
* docs/PHASE_4_6_SPEC.md (Section 3, Task 4)
* RULE.md

**Files to Modify:**

* frontend/src/services/proposalService.ts (Default delivery_method set to 'cloud')
* frontend/src/components/ProposalCard.tsx (Default radio selection set to 'cloud')
* frontend/src/**`__tests__`**/proposals.test.ts (Update assertions for the new default)

**Files to Create:**

None

**Verification Command:**

`npm test -- proposals.test.ts`

---

## Task-5: Execution Bridge with Graceful Local Fallback (Frontend)

**The Problem:** Currently, if you approve a proposal marked "Cloud", the code hits a temporary roadblock in proposalExecutionService.ts that says: execution_status: 'deferred_to_phase_4_6'. It doesn't actually call the cloud. Furthermore, if you are on an airplane or offline, the app needs to be smart enough not to fail.

**The task:** Agent 5 replaces that deferred roadblock with real execution:

* It grabs the phone's push token and calls cloudCommitClient.commitPlan(...).
* If the cloud server accepts the plan → marks the proposal as executed in local SQLite.

**Graceful Fallback:** If the phone has no internet, or the cloud server is down → it automatically falls back to localScheduler.schedule() (scheduling an on-device iOS/Android timer) and marks the proposal executed_with_local_fallback. You never lose a reminder.

**Verification:** Write `frontend/src/__tests__/proposalExecutionCloud.test.ts` testing both the successful cloud commit and the automatic offline fallback to local OS scheduling. The test must also be written with edge cases.

**Worktree Branch:** feat/fe-exec-bridge

**Reference Files (Read-Only):**

* frontend/src/services/cloudCommitClient.ts (commitPlan() method and contracts)
* frontend/src/services/localScheduler.ts (schedule() for local fallback)
* frontend/src/db/repositories/proposalRepository.ts (Status transitions)
* docs/PHASE_4_6_SPEC.md (Section 3, Task 5)
* RULE.md

**Files to Modify:**

* frontend/src/services/proposalExecutionService.ts (Replace line 93 deferred_to_phase_4_6 stub with cloud commit and fallback)

**Files to Create:**

* frontend/src/**`__tests__`**/proposalExecutionCloud.test.ts (Tests: online cloud success, offline/network error graceful fallback to local OS)

**Verification Command:**

`npm test -- proposalExecutionCloud.test.ts`

---

# Section 4: Integration & Merge Checklist

How to run the full regression test suites before merging:

**Backend:** `.venv\Scripts\pytest` (must pass 791+ tests).

**Frontend:** `npm test` (must pass 429+ tests).
