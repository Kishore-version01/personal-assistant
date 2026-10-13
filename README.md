# Personal AI Assistant

> **Local AI for intelligence. Cloud services for persistence and availability.**

A personal AI assistant designed to act as a persistent, tool-using assistant across the user's devices.

## Architecture Highlights

* **Local Environment (`agent/`):** Runs the local LLM, agent reasoning loop, tool validation, and permission checks. Does not need to stay online continuously.
* **Cloud Environment (`cloud/`):** Always-on FastAPI service deployable to Railway, orchestrating Supabase persistence, background job scheduling, and notification delivery.
* **Shared Contracts (`shared/`):** Common Pydantic schemas, enums, and API interfaces ensuring clean decoupled boundaries.

## Documentation

Full architectural and implementation documentation can be found in `/docs`:

* [PROJECT.md](docs/PROJECT.md) — What we are building and core principles.
* [ARCHITECTURE.md](docs/ARCHITECTURE.md) — Technical architecture and communication flows.
* [REQUIREMENTS.md](docs/REQUIREMENTS.md) — Explicit functional and non-functional requirements.
* [DECISIONS.md](docs/DECISIONS.md) — Architecture decision records (ADRs).
* [TODO.md](docs/TODO.md) — Roadmap and pending tasks.
* [CURRENT_TASK.md](docs/CURRENT_TASK.md) — Active implementation task.

## Running the Cloud API (Phase 3.3)

### 1. Local Startup
Start the FastAPI server using Uvicorn:
```bash
uvicorn cloud.api.app:app --host 0.0.0.0 --port 8000 --reload
```
Health check endpoint: `GET http://localhost:8000/health` (returns `{"status": "healthy"}`).

### 2. Authentication Configuration
All requests to `POST /api/v1/plans/commit` must supply the `X-API-Key` header:
```text
X-API-Key: <CLOUD_API_KEY>
```
Configure `CLOUD_API_KEY` in your environment or `.env`. Authentication uses constant-time digest comparison (`secrets.compare_digest`). In unit/integration tests, authentication can be overridden via FastAPI's `app.dependency_overrides[verify_api_key]`.

### 3. Repository Selection
* **Production (`ENVIRONMENT=production`):** `get_session_repository` instantiates `SupabaseSessionRepository` backed by `SUPABASE_URL` and `SUPABASE_KEY` / `SUPABASE_SERVICE_ROLE_KEY`. If Supabase credentials are missing in production, the dependency raises a safe configuration error rather than falling back silently.
* **Development / Testing:** Falls back to an in-memory session repository (`InMemorySessionRepository`) if Supabase credentials are not provided.
* **Test Isolation:** In tests, inject an independent `InMemorySessionRepository` via `app.dependency_overrides[get_session_repository]`.

### 4. Security & Architecture Boundaries
* **HTTPS Requirement:** In production deployment (e.g., Railway/fly.io), the API must sit behind TLS/HTTPS to protect the API key and scheduling payloads in transit.
* **Gemini Credential Isolation:** The mobile app calls Google's API directly from the device with a user-supplied key stored in secure storage (`expo-secure-store` via `SecureCredentialStore`). The key is never sent to a local backend machine or the cloud API, and the cloud API never receives LLM keys, raw reasoning prompts, or conversational context.
* **Structured Payload Transmission:** The cloud API receives only structured, validated scheduling data (`CommitPlanRequest`), committing approved sessions atomically and idempotently.

## Cloud Scheduler & Atomic Session Claiming (Phase 3.4)

### 1. Due Session Identification
The background scheduler identifies sessions whose scheduled execution window has arrived:
* **Timezone Safety:** All timestamps are timezone-aware and normalized to UTC.
* **Eligibility Rule:** A session is due if `notification_status = 'pending'` and `start_time <= now_utc`, OR `notification_status = 'claimed'` and its lease has expired (`claim_expires_at <= now_utc`).
* **Delivered/Completed Safety:** Sessions marked `delivered` or `failed` are never claimed again.

### 2. Atomic Concurrency & Row-Level Locking
To prevent race conditions across multiple worker processes or containers:
* **PostgreSQL RPC:** `claim_due_sessions(p_now, p_batch_size, p_lease_seconds, p_worker_id)` uses `FOR UPDATE SKIP LOCKED` inside a Common Table Expression (CTE) to atomically select, lock, and transition due sessions to `notification_status = 'claimed'` in a single roundtrip.
* **In-Memory Guarantee:** `InMemorySessionRepository` utilizes reentrant thread locking (`threading.RLock`) to mirror PostgreSQL's atomic selection and claiming semantics.

### 3. Lease Expiration & Crash Recovery
* **Lease Metadata:** Every claim sets `claimed_at`, `claim_expires_at = claimed_at + lease_seconds`, a cryptographically random `claim_token`, and `claim_owner`.
* **Crash Recovery:** If a worker crashes or hangs, the session's lease expires. Subsequent scheduler iterations detect `claim_expires_at <= now_utc` and safely re-claim the session, refreshing the lease and issuing a new claim token.
* **Stale Token Protection:** Releasing or modifying claimed sessions (`release_session_claim`) strictly verifies that the caller's `claim_token` matches the current record in the database. A zombie worker waking up after lease expiry is rejected with `StaleClaimError` and cannot overwrite newer work.

### 4. Scheduler Configuration & Startup
Scheduler startup is governed by `CloudSettings` and the FastAPI lifespan manager in [`cloud/api/app.py`](cloud/api/app.py):
* `ENABLE_SCHEDULER` (bool, default `True`): Controls worker execution. Schedulers do not run when `ENVIRONMENT="test"`.
* `SCHEDULER_POLL_INTERVAL_SECONDS` (float, default `5.0`): Polling interval frequency.
* `SCHEDULER_BATCH_SIZE` (int, default `10`): Maximum sessions claimed per iteration.
* `SCHEDULER_LEASE_SECONDS` (int, default `300`): Lease duration before an uncompleted claim expires.
* `SCHEDULER_WORKER_ID` (str, optional): Unique worker ID; defaults to auto-generated UUID.

### 5. Schema Migration Requirements
Updating `cloud/db/schema.sql` does not automatically migrate an existing live database. For existing live Supabase instances, execute:
```sql
ALTER TABLE scheduled_sessions
    ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS claim_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS claim_token TEXT,
    ADD COLUMN IF NOT EXISTS claim_owner TEXT;

CREATE INDEX IF NOT EXISTS idx_sessions_claim_lease
ON scheduled_sessions (notification_status, claim_expires_at);
```
and execute the stored procedures `claim_due_sessions` and `release_session_claim` from [`cloud/db/schema.sql`](cloud/db/schema.sql).

### 6. Phase 3.5 — Notification Dispatcher & Delivery Lifecycle

Phase 3.5 introduces a reliable, provider-independent notification delivery pipeline coordinating session claims, external delivery, and atomic persistence.

#### Delivery Lifecycle States & Semantics
* `pending`: Eligible for claiming when session `start_time <= now` AND (`next_retry_at IS NULL` OR `next_retry_at <= now`).
* `claimed`: Temporarily owned by a worker under a time-bounded lease (`claim_token`, `claim_expires_at`).
* `delivered`: Provider positively confirmed successful delivery. `delivered_at` is stamped and claim metadata is cleared. A session is **never** marked `delivered` merely because it was claimed.
* `failed`: Terminal failure state (either permanent provider error or retry attempts exhausted). Terminal failed sessions are never claimed again.

#### Provider Abstraction & Offline Fake Provider
* [`NotificationProvider`](cloud/notifications/provider.py): Abstract base class defining `async deliver(request: NotificationDeliveryRequest) -> NotificationDeliveryResult`.
* [`FakeNotificationProvider`](cloud/notifications/provider.py): Deterministic offline simulator capable of testing success, transient/retryable failure, permanent failure, timeouts, and ambiguous outcomes without external network requests or credentials.
* **Production Fail-Closed Guarantee**: The fake provider is strictly prohibited in production. If `ENVIRONMENT="production"` and `NOTIFICATION_PROVIDER="fake"`, `get_notification_provider()` raises a runtime error, preventing accidental deployment without a real provider.

#### Retry and Exponential Backoff Policy
* Handled by [`RetryPolicy`](cloud/notifications/dispatcher.py).
* Configurable parameters: `max_attempts` (default 3), `initial_backoff_seconds` (default 10.0), `backoff_multiplier` (default 2.0), `max_backoff_seconds` (default 300.0).
* Backoff calculation: `min(initial * (multiplier ** (attempt - 1)), max_backoff)`.
* When a retryable error occurs, the session is reset to `pending` with `next_retry_at` set to `now + backoff`. It remains ineligible for claiming until `next_retry_at` is reached.
* Upon reaching `max_attempts`, the session transitions to terminal `failed` with reason `MAX_ATTEMPTS_EXCEEDED`.

#### Ambiguous Delivery Outcomes & Idempotency
* Network timeouts or socket dropouts leave delivery state ambiguous (provider may or may not have sent the notification).
* **Idempotency Key Reuse**: The dispatcher derives a stable logical notification key `session-notify-{session.session_id}`. All retries of the same session reuse this exact key.
* **Safety Rules**:
  * If the provider supports idempotency keys (`supports_idempotency=True`), ambiguous outcomes are safely retried using the backoff policy.
  * If the provider does not support idempotency (`supports_idempotency=False`), the session is terminated as `failed` (`AMBIGUOUS_NON_IDEMPOTENT`) to prevent duplicate notification delivery.
* **Why Exactly-Once Is Not Guaranteed**: Distributed cloud environments and external notification networks cannot guarantee strictly exactly-once delivery under worker crashes or provider partitions. At-least-once delivery with provider-level deduplication is enforced.

#### Lease Expiration & Stale-Worker Protection
* All state updates (`record_delivery_success`, `record_delivery_retry`, `record_delivery_failure`) require and validate the worker's active `claim_token`.
* If a worker experiences a slow provider call and its lease expires, another worker may reclaim the session. When the original worker resumes, its mutation is rejected with `StaleClaimError`, ensuring it cannot overwrite newer owner state.

#### Required Schema Migrations (for live PostgreSQL)
Updating [`cloud/db/schema.sql`](cloud/db/schema.sql) does not automatically modify existing databases. Run:
```sql
ALTER TABLE scheduled_sessions
    ADD COLUMN IF NOT EXISTS delivery_attempts INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_failure_reason TEXT,
    ADD COLUMN IF NOT EXISTS last_failure_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_sessions_retry
ON scheduled_sessions (notification_status, next_retry_at);
```
and execute the stored procedures `record_delivery_success`, `record_delivery_retry`, and `record_delivery_failure` from [`cloud/db/schema.sql`](cloud/db/schema.sql).

### 7. Phase 3.6 — Full Lifecycle End-to-End Integration & Recipient Data Flow

Phase 3.6 verifies the complete lifecycle connecting approval, staging, authenticated API persistence, background scheduling, atomic claiming, and simulated notification delivery.

#### Recipient Data Contract
* **Opaque Push Token**: For this phase, `recipient` is an opaque mobile-device push token string (e.g., APNs device token or FCM registration token).
* **Validation**:
  * Cannot be empty or whitespace-only.
  * Maximum length is capped at 2048 characters.
  * Treated strictly as an opaque string without provider-specific structure assumptions.
* **Security & Privacy**:
  * **Never logged**: Neither worker logs, API logs, nor debug output print recipient tokens.
  * **Never leaked in error responses**: API exception messages sanitize token contents.
  * **No hardcoded secrets**: Synthetic tokens are generated for integration fixtures.
* **Consistency & Idempotency**:
  * Parent-child consistency: A `CommitPlanRequest` with a top-level `recipient` verifies that all child actions match that recipient.
  * Fingerprint protection: Plan hashing (`compute_plan_fingerprint`) incorporates `recipient`. Any commit attempt reusing an existing `approval_id` with an altered recipient triggers an `IdempotencyConflictError` (`409 Conflict`).

#### Data Flow Across Pipeline Boundaries
```text
Phase 2.5: Approved Schedule
          |
          v
Phase 2.6: StagedAction(recipient="token_abc")
          |
          v
shared: CommitPlanRequest(recipient="token_abc", actions=[...])
          |
          v
cloud: POST /api/v1/plans/commit (authenticated via X-API-Key)
          |
          v
cloud: scheduled_sessions.recipient (persisted atomically)
          |
          v
cloud: claim_due_sessions() RPC (CTE FOR UPDATE SKIP LOCKED RETURNING recipient)
          |
          v
cloud: ClaimedSession.recipient
          |
          v
cloud: NotificationDeliveryRequest.recipient
          |
          v
cloud: NotificationProvider.deliver() (FakeNotificationProvider in offline test)
          |
          v
cloud: record_delivery_success() -> notification_status = 'delivered'
```

#### Atomic Claiming & Recipient Preservation
* `claim_due_sessions` returns `recipient` directly in the atomic CTE `RETURNING` clause.
* There is no secondary, unprotected read to fetch recipients after claiming, eliminating race conditions.

#### Schema Migration Requirements (for live PostgreSQL)
Updating [`cloud/db/schema.sql`](cloud/db/schema.sql) does not automatically modify existing databases. For live Supabase/PostgreSQL instances, execute:
```sql
ALTER TABLE scheduled_sessions
    ADD COLUMN IF NOT EXISTS recipient TEXT;
```
and re-run the updated `commit_action_plan` and `claim_due_sessions` functions from [`cloud/db/schema.sql`](cloud/db/schema.sql).

#### Running Offline Full-Lifecycle Integration Tests
Run the dedicated Phase 3.6 integration suite:
```bash
pytest tests/integration/test_full_lifecycle_e2e.py -v
```
Or run the full test suite:
```bash
pytest -v
```

#### Outstanding Production Validations
1. **Live Supabase PostgreSQL Verification**: Offline tests use `InMemorySessionRepository` and mocked Supabase RPC client calls. Testing against a live Supabase instance requires configuring valid `SUPABASE_URL` and `SUPABASE_KEY` credentials.
2. **Real Mobile Device Push Transport**: The mobile client and production APNs / FCM push transports have not been implemented. Deliveries in this phase are verified via `FakeNotificationProvider` simulated delivery.

## Known Limitations

The following limitations have been verified directly in the codebase:

* **Shared Cloud API Key (No Per-User Authentication)**: The cloud API verifies incoming requests against a single shared server-side secret (`CLOUD_API_KEY`) using `secrets.compare_digest`. There is no per-user authentication, user account model, or multi-tenant authorization (verified in `cloud/api/dependencies.py:24-52`).
* **No Production Push Provider**: Only the offline simulation provider (`FakeNotificationProvider`) is implemented. No production mobile push transport (e.g. APNs, FCM, or Expo Push Service) exists in the cloud backend (verified in `cloud/notifications/provider.py:57-121`).
* **Local SQLite Not Encrypted at Rest**: Application-level database encryption at rest (such as SQLCipher) is not implemented for the mobile application SQLite database; storage security relies solely on device-level OS application sandboxing (verified in `frontend/src/db/database.ts:39-53` and disclosed in `frontend/src/screens/SettingsScreen.tsx:587`).
* **Android Local Notifications Verified Only with Mocks**: Android notification scheduling, permissions, and channels are tested exclusively via Jest mocks (`jest.mock('expo-notifications')`) without validation on physical Android hardware (verified in `frontend/src/__tests__/notifications.test.ts:10-40`).
* **Cloud Commit Client Unreachable from UI**: While `CloudCommitClient` and `commitApprovedCloudProposal()` are implemented in frontend services, the mobile Chat UI approval flow handles cloud proposals by deferring them (`execution_status: 'deferred_to_phase_4_6'`) without calling `CloudCommitClient` (verified in `frontend/src/services/cloudCommitClient.ts:103`, `frontend/src/services/proposalExecutionService.ts:90-106, 263`, and `frontend/src/screens/ChatScreen.tsx:141-161`).
* **Recurrence Is Python-Only**: Recurrence rules and calculation engines exist strictly in the Python backend (`local/math/recurrence.py:1-223`). No recurrence parsing, schema, or scheduling engine is implemented in the mobile TypeScript client (`frontend/src/`).
* **Python Planning Extractor Requires an LLM**: The planning extractor (`extract_planning_intent`) requires an active `LLMProvider` instance to convert natural language queries into goals and constraints; no offline deterministic extractor fallback is available (verified in `local/agent/reasoning/extractor.py:192-235`).
* **Python Solver Does Not Validate Session Duration Bounds**: The deterministic solver (`solve_schedule`) accepts `max_session_mins` and `min_session_mins` parameters without validating non-positive values or checking that `min_session_mins <= max_session_mins` (verified in `local/agent/reasoning/solver.py:246-270`).
