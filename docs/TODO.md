# Project Roadmap & Backlog

## Milestone 1: Core Foundation & Initial Architecture (Completed)
- [x] Initial monorepo layout and documentation suite
- [x] Cloud service with FastAPI & APScheduler
- [x] Supabase schema & repository abstraction
- [x] Local agent runtime with Pydantic tool validation & permissions
- [x] Swappable LLM providers: `GeminiProvider` (Free tier) + `OllamaProvider` (Offline) + `MockLLMProvider`
- [x] 14 automated unit, integration, and E2E tests passing

---

## Milestone 2: Mathematical & Deterministic Execution Layer (Next)
> **Goal:** Zero-AI execution for all solvable, rule-based, and calculated operations.

### Phase 2.1: Temporal & Date/Time Arithmetic Engine
- [ ] Date arithmetic, duration calculations, time boundaries (start of week/month)
- [ ] Unambiguous temporal expressions ("tomorrow at 7 PM", "in 15 mins", "next Monday at 8 AM")
- [ ] Recurrence rule engine (daily, weekly, monthly, specific weekdays)

### Phase 2.2: Schedule Conflict & Constraint Mathematics
- [ ] Overlap detection algorithm (`start_a < end_b and start_b < end_a`)
- [ ] Free/occupied time slot finder across calendars
- [ ] Workload & duration summation (total study hours, percentage completed)
- [ ] Feasibility validator (verifying if N hours can fit into available windows with required breaks)

### Phase 2.3: Deterministic Rule Parsers
- [ ] Reminder command parser (Create, Delete, List, Snooze, Complete)
- [ ] Task command parser (Add, Complete, Reopen, Filter by status)
- [ ] Calendar query parser ("What's on my calendar tomorrow?", "Am I free at 5 PM?")

### Phase 2.4: Lightweight Request Router
- [ ] Intent classifier implementing 6-level routing hierarchy:
  1. Deterministic direct handler
  2. Structured parser
  3. Escalation to AI model
- [ ] Automatic fallback to AI when deterministic confidence is below threshold

---

## Milestone 3: AI Reasoning & Hybrid Planning Modules
> **Goal:** Use AI strictly for interpretation, goal extraction, and complex constraint reasoning.

### Phase 3.1: Unstructured Goal & Constraint Extractor
- [ ] Extract structured goals (e.g. "8 hours Maths") and constraints ("evenings only", "no study after 10 PM")
- [ ] Standardized structured output schema for proposals

### Phase 3.2: Hybrid Schedule Optimizer
- [ ] AI extracts goals & constraints -> Deterministic math engine generates/validates schedule -> AI summarizes trade-offs
- [ ] Explanation & reasoning generation for schedule proposals

### Phase 3.3: Application-Controlled Validation & Approval Layer
- [ ] Deterministic validation before any AI proposal is shown to user
- [ ] Staging pending actions (`PREPARE` state) for explicit user approval before execution

---

## Milestone 4: Cloud Persistence & Always-On Execution
- [ ] Expand Supabase schema for `tasks`, `schedules`, and `pending_actions`
- [ ] Cloud background scheduler for recurring reminders and scheduled events
- [ ] Multi-channel notification delivery (console, webhook, push)

---

## Milestone 5: Frontend Interface (React + TypeScript + Vite)
> **Goal:** User-friendly web/desktop interface for chat, schedules, and approvals.

### Phase 5.1: Frontend Setup & Component Architecture
- [ ] Vite + React + Tailwind CSS client
- [ ] API client communicating with Local Agent & Cloud API

### Phase 5.2: UI Capabilities
- [ ] Chat conversation view with status badges (Deterministic Code vs AI Reasoning)
- [ ] Interactive Calendar & Schedule Timeline view
- [ ] Task & Reminder management boards
- [ ] Pending Action Approval modals (Approve / Reject / Revise)
