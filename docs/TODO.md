# Project Roadmap & Backlog

## Milestone 1: Core Foundation & Initial Architecture (Completed)
- [x] Initial monorepo layout and documentation suite
- [x] Cloud service with FastAPI & APScheduler
- [x] Supabase schema & repository abstraction
- [x] Local agent runtime with Pydantic tool validation & permissions
- [x] Swappable LLM providers: `GeminiProvider` (Free tier) + `OllamaProvider` (Offline) + `MockLLMProvider`
- [x] Automated unit, integration, and E2E tests passing

---

## Phase 1: Mathematical & Deterministic Execution Layer (Completed)
> **Goal:** Zero-AI execution for all solvable, rule-based, and calculated operations.

### Phase 1.1: Temporal & Date/Time Arithmetic Engine
- [x] Date arithmetic, duration calculations, time boundaries (start of week/month) (`local/math/datetime_utils.py`)
- [x] Unambiguous temporal expressions ("tomorrow at 7 PM", "in 15 mins", "next Monday at 8 AM")
- [x] Timezone-aware conversions and normalizations

### Phase 1.2: Deterministic Recurrence Engine
- [x] Calendar-aware recurrence rule engine (`local/math/recurrence.py`)
- [x] DAILY, WEEKLY, WEEKDAYS, SPECIFIC_DAYS, and MONTHLY recurrence frequencies
- [x] Accurate month-end leap year and next occurrence calculations

### Phase 1.3: Schedule Conflict & Constraint Mathematics
- [x] Overlap detection algorithm (`local/math/conflicts.py`)
- [x] Free/occupied time slot discovery across intervals
- [x] Workload & duration summation (`local/math/allocation.py`)
- [x] Feasibility validator (verifying if N hours can fit into available windows with required breaks)

### Phase 1.4: Deterministic Parsers
- [x] Reminder command parser (Create, Delete, List, Snooze) (`local/router/parsers/reminder_parser.py`)
- [x] Task command parser (Create, Complete, Delete, List, Search) (`local/router/parsers/task_parser.py`)
- [x] Calendar query parser (Free time, Conflicts, Schedule summary) (`local/router/parsers/calendar_parser.py`)

### Phase 1.5: Global Request Router & Runtime Wiring
- [x] Intent classifier implementing 3-way routing hierarchy (`local/router/router.py`)
- [x] Agent Runtime integration (`agent/runtime/agent.py`) with zero-cost deterministic bypass

---

## Phase 2: AI Reasoning & Hybrid Planning Modules (Completed)
> **Goal:** Use AI strictly for interpretation, goal extraction, and complex constraint reasoning.

### Phase 2.1: Planning Schemas & Domain Contracts
- [x] Strict Pydantic contracts for `ScheduleGoal`, `ScheduleConstraint`, `ProposedSession`, `ScheduleProposal` (`shared/schemas/planning.py`)
- [x] Case-insensitive enums, duration boundaries, and timezone awareness

### Phase 2.2: AI Goal & Constraint Extractor
- [x] Information extraction from natural language into `ExtractedPlanningIntent` (`local/agent/reasoning/extractor.py`)
- [x] Zero timestamp hallucination; purely identifies goals, durations, and restrictions

### Phase 2.3: Deterministic Hybrid Solver
- [x] Greedy priority-based slot allocation with zero overlaps (`local/agent/reasoning/solver.py`)
- [x] Enforces half-open intervals $[start, end)$, break buffers, cutoffs, and session boundaries

### Phase 2.4: Trade-Off & Schedule Explainer
- [x] Generates clear conversational explanations and pinpoints over-constrained trade-offs (`local/agent/reasoning/explainer.py`)

### Phase 2.5 & 2.6: Approval Gate & Action Staging
- [x] Human-in-the-loop approval gate with cryptographic tokens (`local/agent/reasoning/approval.py`)
- [x] Immutable `ActionPlan` staging with recipient push token association (`local/agent/reasoning/staging.py`)

---

## Phase 3: AI-Credential-Isolated Persistence & Scheduling Engine (Completed)
> **Goal:** Cloud-based persistence, background scheduling, and notification delivery with zero AI credential exposure.

### Phase 3.1: PostgreSQL Schema & Persistence Contracts
- [x] DDL for `action_plans` and `scheduled_sessions` with indexing and constraints (`cloud/db/schema.sql`)
- [x] Transport contracts: `CommitPlanRequest`, `CommitPlanResponse`, `ClaimedSession` (`shared/schemas/commit.py`)

### Phase 3.2: Dual-Mode Session Repository
- [x] Thread-safe `InMemorySessionRepository` with atomic rollback and idempotency testing (`cloud/db/in_memory_session_repo.py`)
- [x] Production `SupabaseSessionRepository` backed by atomic RPC functions (`cloud/db/supabase_session_repo.py`)

### Phase 3.3: Planning Commit API Endpoint
- [x] `POST /api/v1/plans/commit` with constant-time API key verification (`cloud/api/routes/planning.py`)
- [x] Stripe-style idempotency (200 OK replay on match, 409 Conflict on payload mismatch)

### Phase 3.4: Cloud Event Scheduler with Tokenized Leases
- [x] Single-worker `SessionSchedulerWorker` with atomic status claiming (`cloud/scheduler/worker.py`)
- [x] Lease expiration recovery and stale worker protection (`StaleClaimError`)

### Phase 3.5: Notification Delivery Pipeline
- [x] Provider abstraction (`NotificationProvider`) and deterministic simulator (`FakeNotificationProvider`)
- [x] `NotificationDispatcher` with bounded exponential backoff retries (`cloud/notifications/dispatcher.py`)
- [x] Fail-closed production check (disallows fake provider in production)

### Phase 3.6: Full Lifecycle E2E Integration Suite
- [x] Comprehensive integration suite connecting Phase 2.5 approval to confirmed notification delivery (`tests/integration/test_full_lifecycle_e2e.py`)
- [x] Verified recipient push token flow through entire pipeline
- [x] 789 passing tests across full repository suite

---

## Phase 4: Frontend UI (Mobile App / React Native & Expo) (Active Focus)
> **Goal:** Build the cross-platform mobile app that executes local reasoning, safely stores credentials, persists memories locally, and delivers native notifications.

### Phase 4.1: Mobile Application Scaffolding (Completed)
- [x] React Native / Expo project setup with TypeScript (`frontend/`)
- [x] Safe local storage for credentials via `Expo.SecureStore` (`frontend/src/config/storage.ts`)
- [x] Native push notification token registration with SDK 53+ guards (`frontend/src/services/notifications.ts`)
- [x] 32 unit tests passing

### Phase 4.2: Secure Credentials & Settings Interface (Completed)
- [x] Settings screen for Gemini API key, Cloud API key, and Cloud URL (`frontend/src/screens/SettingsScreen.tsx`)
- [x] Direct connectivity verification for Gemini and Cloud Health (`frontend/src/services/connection.ts`)
- [x] Runtime configuration store (`AppConfigStore`)
- [x] 68 frontend unit tests and 789 backend tests passing

### Phase 4.3: Local SQLite Persistence & Native OS Scheduling Engine (Next)
- [ ] Local SQLite database setup via `expo-sqlite` with SecureStore encryption key
- [ ] Schema for `local_conversations`, `local_messages`, `local_memories`, and `local_reminders`
- [ ] Native OS local notification scheduler (`Mode A: Local`) via `expo-notifications`
- [ ] App-wake reconciliation service to resynchronize scheduled OS notifications

### Phase 4.4: Conversational Chat Interface & Strict Privacy Mode
- [ ] Conversational chat screen with real-time execution pills (*"Deterministic"*, *"Gemini / External"*)
- [ ] Local memory retrieval from SQLite into reasoning context
- [ ] Deterministic request router wiring (0ms, zero-cost local reminder handling)
- [ ] Direct Gemini inference integration with "Strict Privacy Mode" toggle

### Phase 4.5: Schedule Proposal Card & Human Approval Flow (Completed)
- [x] Interactive Schedule Proposal card with visual breakdown and explanations (`frontend/src/components/ProposalCard.tsx`)
- [x] Human approval gate ("Approve" / "Reject") with atomic state transitions in SQLite (`proposalRepository.ts`, `proposalExecutionService.ts`)
- [x] Delivery channel selector with mutual exclusion enforcement
- [x] Session duration persistence on reminders (schema migration v3) and scheduler concurrency locking (`schedulerLock.ts`)

### Phase 4.6: End-to-End Cloud Push Wiring (Active Focus - docs/PHASE_4_6_SPEC.md)
- [ ] Task 1 (Backend): Real Expo Push Provider (`cloud/notifications/expo_provider.py`)
- [ ] Task 2 (Backend): Device Registration API Endpoint (`cloud/api/routes/devices.py`)
- [ ] Task 3 (Frontend): Device Push Token Sync & Handshake with Network Resilience (`frontend/src/services/notifications.ts`, `connection.ts`)
- [ ] Task 4 (Frontend): Set Proposal Default to Cloud (`frontend/src/services/proposalService.ts`, `ProposalCard.tsx`)
- [ ] Task 5 (Frontend): Execution Bridge with Graceful Local Fallback (`frontend/src/services/proposalExecutionService.ts`)
