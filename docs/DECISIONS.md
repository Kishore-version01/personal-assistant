# Architectural Decisions (ADR)

## ADR-001: Separation of Local AI Agent and Always-On Cloud Services
* **Status:** Accepted
* **Context:** Running a 12B parameter model 24/7 on a 16 GB RAM workstation consumes prohibitive power, heat, and memory. However, scheduled tasks and notifications must be reliable 24/7.
* **Decision:** Decouple local on-demand AI reasoning from always-on scheduling. The local AI is invoked only when user interaction occurs, while a lightweight cloud service (deployable to Railway) monitors timers and delivers notifications.
* **Consequences:** Low energy and hardware cost; scheduled jobs execute even when the laptop is closed or offline.

---

## ADR-002: Supabase as the Primary Persistent Database
* **Status:** Accepted
* **Context:** The system needs a shared, reliable persistence layer for reminders, future persistent memories, and sync. Local SQLite files on OneDrive risk file lock conflicts and cannot be accessed easily by a cloud scheduler on Railway.
* **Decision:** Use Supabase (PostgreSQL) as the authoritative shared database. Local components may cache state, but Supabase is the source of truth.
* **Consequences:** Eliminates cloud-to-local file sync problems, provides instant PostgreSQL features, row-level security, and future real-time event subscriptions.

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
