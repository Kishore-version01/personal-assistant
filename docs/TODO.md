# Project Backlog & Tasks

## Milestone 1: End-to-End Reminder MVP

### Phase 1: Repository Foundation & Structure
- [x] Initialize Git repository
- [x] Create directory hierarchy (`agent/`, `cloud/`, `shared/`, `frontend/`, `tests/`, `docs/`)
- [x] Create project documentation suite in `docs/`
- [x] Configure `.gitignore`, `.env.example`, and `pyproject.toml`
- [ ] Create Python virtual environment and install base dependencies

### Phase 2: Shared Contracts & Supabase Setup
- [ ] Define shared enums (`PermissionLevel`, `ReminderStatus`) in `shared/enums/`
- [ ] Define shared Pydantic schemas (`ReminderCreate`, `ReminderResponse`, `ToolCallRequest`, `ToolResult`) in `shared/schemas/`
- [ ] Draft Supabase migration SQL (`migrations/001_create_reminders.sql`)
- [ ] Implement Supabase client configuration and repository interface

### Phase 3: Cloud Service & Scheduler
- [ ] Implement FastAPI server with health check and reminder endpoints (`cloud/api/`)
- [ ] Implement repository pattern for Supabase (with in-memory fallback for testing)
- [ ] Implement background scheduler worker (`cloud/scheduler/`)
- [ ] Implement notification delivery handler (console / webhook)

### Phase 4: Local Agent Runtime & Tool System
- [ ] Implement `LLMProvider` abstraction (`agent/llm/provider.py`)
- [ ] Implement `OllamaProvider` and `MockLLMProvider`
- [ ] Implement `Tool` base class and parameter validation engine (`agent/tools/base.py`)
- [ ] Implement `CreateReminderTool` calling the Cloud API (`agent/tools/reminder.py`)
- [ ] Implement Agent loop (`agent/runtime/agent.py`)

### Phase 5: Testing & Model Benchmarking
- [ ] Unit tests for tool validation and permissions
- [ ] Unit tests for cloud API and scheduler
- [ ] Integration test for complete end-to-end reminder loop
- [ ] Create model stress test harness for candidate local LLMs

---

## Future Milestones (Post-MVP)
- [ ] Persistent memory store in Supabase (`memories` table)
- [ ] Cross-device action confirmation (`pending_actions` table)
- [ ] Web and calendar tool integrations
- [ ] React + TypeScript frontend
- [ ] Push notification service integration
