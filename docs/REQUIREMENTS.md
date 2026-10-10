# System Requirements

## 1. Functional Requirements

### FR-1: Natural Language Understanding
* The system shall accept natural language input from the user (e.g. CLI or API).
* The system shall infer intent and temporal expressions (e.g., "tomorrow at 7 PM", "in 15 minutes") relative to the current local datetime.

### FR-2: Local LLM Execution & Abstraction
* The local AI runtime shall interface with a local LLM through a provider abstraction (`LLMProvider`).
* The system shall support swappable providers (e.g., `OllamaProvider`, `MockLLMProvider`).
* Model selection shall be configurable without code changes via environment variables.

### FR-3: Structured Tool Proposing
* The LLM shall only propose actions in structured JSON format according to provided tool schemas.
* The LLM shall never directly execute commands, database queries, or network requests.

### FR-4: Schema Validation & Parameter Enforcement
* All tool requests proposed by the LLM shall be validated against Pydantic schemas before invocation.
* Invalid parameters shall result in rejection with an error returned to the agent loop.

### FR-5: Permission Checking & Action Confirmation
* The system shall enforce permission levels: `READ`, `SUGGEST`, `PREPARE`, `EXECUTE`.
* Actions requiring confirmation shall be held in a pending state until explicitly approved.
* `create_reminder` shall execute directly once validated if permitted at the `EXECUTE` level.

### FR-6: Cloud API & Operational Persistence
* The cloud service shall expose REST endpoints to manage operational scheduled sessions (`POST /api/v1/plans/commit`, device registration).
* The cloud database (Supabase) shall store strictly operational scheduling metadata (`action_plans`, `scheduled_sessions`, `accounts`, `devices`).
* The cloud database shall **never** store personal memories, conversation logs, or private notes.

### FR-7: Always-On Independent Scheduler
* The cloud scheduler shall operate continuously and independently of whether the local AI agent is online or offline.
* The scheduler shall periodically check for due sessions using atomic row locking (`FOR UPDATE SKIP LOCKED`) and tokenized leases.

### FR-8: Notification Delivery & Channel Separation
* **Mode A (Local Notifications - Default):** Reminders shall schedule directly with the on-device OS notification manager.
* **Mode B (Cloud Push Notifications - Opt-in):** Authorized cloud schedules shall dispatch generic notification copy (`"Personal Reminder Due"`) via the Expo push gateway to registered account devices.
* Mutual exclusion shall be enforced so reminders do not trigger duplicate alerts.

### FR-9: Local Agent Lifecycle Independence
* The local AI process must be able to shut down or terminate immediately after scheduling actions.
* Scheduled notifications (local or cloud) must fire reliably when due.

### FR-10: Model Stress Testing Framework
* A dedicated test harness shall evaluate candidate local models on tool-call accuracy, latency, memory usage, and instruction compliance.

### FR-11: Local-First Authoritative Storage
* The client device shall maintain an encrypted local SQLite database as the authoritative store for conversations, personal memories, and local reminder state.
* Keys shall be stored in platform secure storage (`Expo.SecureStore`).

### FR-12: Strict Privacy Mode & AI Credential Isolation
* Gemini API keys shall reside exclusively in on-device secure storage and communicate directly with Google's API, never passing through the project's cloud backend.
* The client shall provide a "Strict Privacy Mode" toggle that completely disables external network AI transmission.

---

## 2. Non-Functional Requirements

### NFR-1: Hardware Constraints (16 GB RAM / Integrated Graphics)
* Local components must be viable on a 16 GB RAM system without a dedicated GPU.
* The architecture must support quantized local models (e.g., Q4/Q5) or lightweight fallback models for development.

### NFR-2: Physical Repository Separation
* Local agent code (`agent/`), cloud services (`cloud/`), and shared contracts (`shared/`) must maintain strict dependency boundaries in the monorepo.
* Cloud code must have no dependencies on local LLM drivers or Ollama.
* Agent code must interact with the cloud only through standard HTTP/API contracts.

### NFR-3: Testability & Mockability
* 100% of core agent loops, tool validation, and cloud scheduling logic must be testable without requiring live LLM inference or live cloud infrastructure via mocks (`MockLLMProvider`, in-memory DB repository).

### NFR-4: Security & Principle of Least Privilege
* The LLM must have zero privileged direct access to system resources.
* All tool capabilities must default to the least privileged permission level required.

---

## 3. MVP Acceptance Criteria

1. User inputs: `"Remind me to study algorithms tomorrow at 7 PM"`.
2. Agent requests tool call `create_reminder` with ISO-8601 timestamp and title.
3. Parameter schema validates successfully.
4. Tool posts reminder to Cloud API.
5. Cloud API saves reminder to Supabase with status `pending`.
6. Agent returns confirmation message to user and exits.
7. Cloud scheduler triggers reminder alert when due and marks status `completed` without local agent running.
