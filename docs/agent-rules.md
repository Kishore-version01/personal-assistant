# Agent Execution Rules & Operational Invariants

All agents working on this repository—whether in the primary workspace or in isolated worktrees—must strictly obey these rules.

---

## 1. Absolute Privacy Law (Non-Negotiable)
* **Local-First Authority**: User memories, notes, conversations, and personal reminders belong exclusively to the user and must remain on the device in local SQLite.
* **Cloud Data Minimization**: The cloud is an operational worker, never a personal data store. The cloud strictly receives:
  1. An anonymous push token (`ExponentPushToken[...]`).
  2. The timing envelope (`start`, `end`, `duration_mins`).
  3. A sanitized notification title.
* **No Telemetry / Credential Leakage**: Never log, print, or transmit API keys (`CLOUD_API_KEY`, `GEMINI_API_KEY`), headers, or private user content into logs, consoles, or diagnostics.

---

## 2. Accountless Architecture (No Login Systems)
* Do **NOT** create, suggest, or scaffold user accounts, sign-up forms, passwords, or OAuth login screens.
* Authentication between client and server is strictly via pre-shared API keys and anonymous device tokens.

---

## 3. Strict Task & File Boundaries
* **Stay in Your Lane**: Only create or modify the files explicitly assigned to your task in `docs/PHASE_4_6_SPEC.md`.
* **No Unsolicited Refactoring**: Do not rename, reorganize, or "clean up" files or modules outside your specific assignment.
* **Respect Existing Tests**: Do not delete, disable, or weaken existing tests to make new code pass.

---

## 4. Network Resilience & Graceful Fallback
* **Never Crash on Network Errors**: All network calls must wrap fetch/HTTP operations in try-catch blocks and handle connection timeouts gracefully.
* **Local Fallback**: If Cloud delivery fails or the device is offline, automatically fall back to scheduling via on-device OS `expo-notifications`.
* **Diagnostic Logging**: Log network failures with `console.error` (client) or standard logger (cloud) with operation name, timestamp, and exception type only—never sensitive data.

---

## 5. Verification & Definition of Done
* Every feature change must be accompanied by comprehensive tests covering both happy paths and edge cases.
* Before committing, you must run and pass the relevant test suite:
  * Backend: `.venv\Scripts\pytest`
  * Frontend: `npm test`
* Commit with a clean semantic message (e.g. `feat(cloud): implement expo push provider`).
