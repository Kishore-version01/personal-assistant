# Architectural Decisions (ADR)

## ADR-001: Separation of Local AI Agent and Always-On Cloud Services
* **Status:** Accepted
* **Context:** Running a 12B parameter model 24/7 on a 16 GB RAM workstation consumes prohibitive power, heat, and memory. However, scheduled tasks and notifications must be reliable 24/7.
* **Decision:** Decouple local on-demand AI reasoning from always-on scheduling. The local AI is invoked only when user interaction occurs, while a lightweight cloud service (deployable to Railway) monitors timers and delivers notifications.
* **Consequences:** Low energy and hardware cost; scheduled jobs execute even when the laptop is closed or offline.

---

## ADR-002: Supabase for Operational Cloud Persistence (Superseded in Scope by ADR-007)
* **Status:** Modified / Scoped by ADR-007
* **Context:** The system needs a shared, reliable persistence layer for cloud scheduling, atomic worker leases, and remote notification dispatching.
* **Decision:** Use Supabase (PostgreSQL) strictly for **operational cloud execution** (action plans, scheduled sessions, claim leases, device tokens). As established in ADR-007, personal memories and conversations are stored exclusively on the user's device.
* **Consequences:** Eliminates cloud storage of personal memories. Retains robust PostgreSQL features, atomic RPC locks (`FOR UPDATE SKIP LOCKED`), and lease management for explicitly authorized cloud background jobs.

---

## ADR-003: Model-Agnostic LLM Provider Abstraction
* **Status:** Accepted
* **Context:** Hardware constraints (16 GB RAM, integrated graphics) dictate that the local model must be carefully benchmarked. Relying rigidly on one specific model or runtime risks performance bottlenecks.
* **Decision:** Introduce `LLMProvider` interface. Model name and runtime (Ollama, llama.cpp, mock) are controlled strictly via configuration.
* **Consequences:** Allows evaluating candidate models (Gemma 12B, Gemma 2 9B, Gemma 3 4B) and rapid automated testing with deterministic mocks without code modifications.

---

## ADR-004: Monorepo with Strict Physical Directory Boundaries
* **Status:** Accepted
* **Context:** Maintaining separate repositories for early MVP increases synchronization friction. However, mingling local and cloud code risks dependency leaks.
* **Decision:** Use a single monorepo with strict isolation:
  - `agent/`: Local agent runtime only.
  - `cloud/`: FastAPI and scheduler only.
  - `shared/`: Shared schemas and contracts only.
* **Consequences:** Atomic commits across contracts and implementations, while preserving clean independent deployment paths (e.g. Dockerfile for Railway in `cloud/`).

---

## ADR-005: Application-Controlled Tool Execution (Zero Direct LLM Access)
* **Status:** Accepted
* **Context:** Granting LLMs direct tool execution, raw DB query execution, or filesystem access creates severe security and hallucination vulnerabilities.
* **Decision:** The LLM only proposes structured action requests (`{"tool": "...", "arguments": {...}}`). The host application validates parameters via Pydantic schemas, evaluates permissions (`READ`/`SUGGEST`/`PREPARE`/`EXECUTE`), and executes the action.
* **Consequences:** Complete isolation, deterministic security enforcement, and high auditability.

---

## ADR-006: Gemini API Free Tier as Optional Fast Inference Provider (Hybrid Architecture)
* **Status:** Accepted
* **Context:** Running 8B–12B models purely on a 16 GB machine with integrated graphics relies heavily on CPU inference, which can introduce noticeable response latency (5–15s) and memory pressure. Meanwhile, the Google AI Studio Gemini API offers a free tier (e.g. 15 RPM, 1,500 RPD for Gemini Flash) with near-instant responses (<1s) and zero local memory consumption.
* **Decision:** Add `GeminiProvider` to the existing `LLMProvider` abstraction layer. Users can toggle between `MODEL_PROVIDER=gemini` (fast, free cloud reasoning) and `MODEL_PROVIDER=ollama` (100% private, local offline execution) via configuration.
* **Consequences:** Preserves the core architecture unchanged (request router, schema validation, permissions, Supabase persistence, cloud scheduler). Deterministic operations continue to bypass the LLM, preserving the user's free API quota. Offline privacy remains fully supported as a first-class configuration option.

---

## ADR-007: Local-First Personal Data Authority and Cloud Data Minimization
* **Status:** Accepted
* **Context:** The original prototype treated Supabase as the source of truth for all persistent state, including personal memories and conversations. Storing personal life data in the cloud creates privacy risks, cloud vendor dependency, and breaks full offline utility.
* **Decision:** Establish a strict Local-First Personal Data principle:
  1. **Personal data and memories belong to the user and remain exclusively on the user's device.** The local database (SQLite with SecureStore encryption key) is the authoritative store for memories, conversation history, personal preferences, and reminders.
  2. **The cloud is not a repository of the user's personal life.** Cloud persistence (Supabase) is strictly operational, storing only explicitly authorized cloud delivery workloads (`action_plans`, `scheduled_sessions`), account/device routing associations (`accounts`, `devices`), and atomic lease/retry states. The cloud database must never store memories, conversation histories, or private notes.
  3. **Local Notifications by Default (Mode A):** Ordinary reminders schedule directly with the on-device operating system notification daemon. Cloud delivery (Mode B) is strictly opt-in and mutually exclusive to prevent duplicate alerts.
  4. **Notification Content Privacy:** Cloud-assisted reminders receive generic, privacy-preserving notification copy (`"Personal Reminder Due"`); detailed private context stays on the phone.
  5. **Direct External AI Calls:** When Gemini is optionally used, the API key remains in on-device SecureStore and calls Google REST endpoints directly; the key is never sent to the project's cloud backend.
* **Consequences:** Guarantees full offline functionality and complete data ownership for the user. Eliminates the cloud `memories` table. Preserves existing cloud atomic lease claiming and notification dispatch while decoupling them from personal life data.

---

## ADR-008: Cloud-First Notification Delivery with Graceful Local Fallback
* **Status:** Accepted
* **Context:** Modern mobile operating systems (iOS and Android) aggressively suspend background tasks and throttle local notification timers when apps remain closed or after device reboots. A purely local reminder scheduler risks dropped or delayed notifications for real-world reminder programs.
* **Decision:**
  1. Set **Cloud delivery (Mode B)** as the default delivery method for schedule proposals.
  2. Implement an automated **Graceful Local Fallback (Mode A)**: If the device is offline, has no internet connectivity, or the cloud server fails, the client automatically schedules via local OS `expo-notifications` with zero dropped alerts, recording the status as `executed_with_local_fallback`.
  3. Ensure privacy is 100% maintained: Cloud receives strictly anonymous push tokens (`ExponentPushToken[...]`), timing envelopes (`start`, `end`, `duration_mins`), and generic notification copy. No personal context leaves the device.
* **Consequences:** Provides production-grade notification delivery reliability while guaranteeing that offline devices still receive their scheduled alerts locally.

---

## ADR-009: Accountless Architecture and Device-Token Pairing
* **Status:** Accepted
* **Context:** Consideration was given to introducing a traditional user account/login system (Supabase Auth, email/passwords, OAuth).
* **Decision:** Explicitly **REJECT** user accounts and login screens. The assistant remains strictly accountless:
  1. The phone hardware is the identity. Authentication between client and cloud scheduler uses a pre-shared secret (`CLOUD_API_KEY`) and an anonymous hardware device ID.
  2. The cloud backend functions as a pure headless execution worker with zero user profiling, email tracking, or identity management.
* **Consequences:** Maximum privacy; eliminates identity credential management and security attack surfaces associated with user databases.

---

## ADR-010: Client Network Resilience & Diagnostic Logging
* **Status:** Accepted
* **Context:** Network-dependent operations (device registration, cloud commits) can fail due to dropped cellular or Wi-Fi connections.
* **Decision:**
  1. Detect network unavailability using platform connectivity APIs and catch connection/timeout exceptions gracefully without crashing.
  2. Present user-friendly, non-blocking UI popups or toast notifications.
  3. Log diagnostic details (operation, timestamp, exception type) using `console.error` for native device logs.
  4. Strictly forbid logging sensitive credentials (API keys, authorization headers) or personal notes in error objects. Preserve current app state and allow retry upon reconnection.
* **Consequences:** Robust mobile UX in unstable network conditions without credential leakage.
