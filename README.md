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
