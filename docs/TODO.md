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
- [x] Intent classifier implementing 3-way routing hierarchy (`local/router/router.py`):
  1. `DETERMINISTIC`: Pure Python execution (< 1ms latency, zero LLM calls, zero Ollama CPU usage)
  2. `ASK_CLARIFICATION`: Immediate clarification for ambiguous or unparseable inputs
  3. `ESCALATE_TO_AI`: Clean escalation for complex planning, reasoning, and trade-offs
- [x] Agent Runtime integration (`agent/runtime/agent.py`) with zero-cost deterministic bypass
- [x] Comprehensive test suite: 294 passing tests (unit, integration, and E2E)

---

## Phase 2: AI Reasoning & Hybrid Planning Modules (Active Focus)
> **Goal:** Use AI strictly for interpretation, goal extraction, and complex constraint reasoning.

### Phase 2.1: Unstructured Goal & Constraint Extractor
- [ ] Extract structured goals (e.g. "8 hours Maths") and constraints ("evenings only", "no study after 10 PM")
- [ ] Standardized structured output schema for proposals

### Phase 2.2: Hybrid Schedule Optimizer
- [ ] AI extracts goals & constraints -> Deterministic math engine generates/validates schedule -> AI summarizes trade-offs
- [ ] Explanation & reasoning generation for schedule proposals

### Phase 2.3: Application-Controlled Validation & Approval Layer
- [ ] Deterministic validation before any AI proposal is shown to user
- [ ] Staging pending actions (`PREPARE` state) for explicit user approval before execution

---

## Phase 3: Cloud Persistence & Always-On Execution
- [ ] Expand Supabase schema for `tasks`, `schedules`, and `pending_actions`
- [ ] Cloud background scheduler for recurring reminders and scheduled events
- [ ] Multi-channel notification delivery (console, webhook, push)

---

## Phase 4: Frontend Interface (React + TypeScript + Vite)
> **Goal:** User-friendly web/desktop interface for chat, schedules, and approvals.

### Phase 4.1: Frontend Setup & Component Architecture
- [ ] Vite + React + Tailwind CSS client
- [ ] API client communicating with Local Agent & Cloud API

### Phase 4.2: UI Capabilities
- [ ] Chat conversation view with status badges (Deterministic Code vs AI Reasoning)
- [ ] Interactive Calendar & Schedule Timeline view
- [ ] Task & Reminder management boards
- [ ] Pending Action Approval modals (Approve / Reject / Revise)
