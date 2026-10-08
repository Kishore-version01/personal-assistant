# Project Backlog & Tasks

## Milestone 1: End-to-End Reminder MVP

### Phase 1: Repository Foundation & Structure
- [x] Initialize Git repository
- [x] Create directory hierarchy (`agent/`, `cloud/`, `shared/`, `frontend/`, `tests/`, `docs/`)
- [x] Create project documentation suite in `docs/`
- [x] Configure `.gitignore`, `.env.example`, and `pyproject.toml`
- [x] Create Python virtual environment and install base dependencies

### Phase 2: Shared Contracts & Supabase Setup
- [x] Define shared enums (`PermissionLevel`, `ReminderStatus`) in `shared/enums/`
- [x] Define shared Pydantic schemas (`ReminderCreate`, `ReminderResponse`, `ToolCallRequest`, `ToolResult`) in `shared/schemas/`
- [x] Draft Supabase migration SQL (`cloud/models/schema.sql`)
- [x] Implement Supabase client configuration and repository interface (`cloud/services/repository.py`)

### Phase 3: Cloud Service & Scheduler
- [x] Implement FastAPI server with health check and reminder endpoints (`cloud/api/app.py`)
- [x] Implement repository pattern for Supabase (with in-memory fallback for testing)
- [x] Implement background scheduler worker (`cloud/scheduler/worker.py`)
- [x] Implement notification delivery handler (console / dispatcher)

### Phase 4: Local Agent Runtime & Tool System
- [x] Implement `LLMProvider` abstraction (`agent/llm/provider.py`)
- [x] Implement `GeminiProvider` (Google AI Studio Free Tier) for low-latency reasoning
- [x] Implement `OllamaProvider` (Local/Offline) and `MockLLMProvider`
- [x] Implement `BaseTool` class and parameter validation engine (`agent/tools/base.py`)
- [x] Implement `CreateReminderTool` calling the Cloud API (`agent/tools/reminder.py`)
- [x] Implement Agent loop (`agent/runtime/agent.py`)
- [x] Implement CLI entrypoint (`agent/main.py`)

### Phase 5: Testing & Model Benchmarking
- [x] Unit tests for tool validation and permissions
- [x] Unit tests for cloud API and scheduler
- [x] Integration test for complete end-to-end reminder loop
- [ ] Create model stress test harness for candidate local LLMs

---

## Future Milestones (Post-MVP)
- [ ] Persistent memory store in Supabase (`memories` table)
- [ ] Cross-device action confirmation (`pending_actions` table)
- [ ] Web and calendar tool integrations
- [ ] React + TypeScript frontend
- [ ] Push notification service integration
