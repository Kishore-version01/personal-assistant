# Multi-Event Study Plan & Complex Schedule Proposals Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable the conversational AI (Google Gemini) to transform freeform study plans, exam timetables, and multi-session routines into actionable, human-approvable `LocalProposal` schedule cards with concrete dates, times, and durations that commit into real device and cloud notifications.

**Architecture:** 
1. `GeminiChatService` incorporates Gemini Function Calling (`create_schedule_proposal`) and contextual reference time (`current_time_iso`, `timezone`). When users ask for study plans, schedules, or multi-session routines, Gemini provides strategic guidance alongside a structured tool call.
2. `ChatPipelineService` intercepts the structured proposal from Gemini, saves the advice into chat history, stages an immutable `LocalProposal` of type `schedule` in SQLite with `pending_approval` state, and links it to the assistant message.
3. `ProposalCard` visually renders the multi-session breakdown (sessions list, start times, durations, and feasibility badges) with the Human Approval Gate (`Approve`, `Reject`, `Edit`).
4. Upon approval, `ProposalExecutionService` commits each individual session into `ReminderRepository` (local alarms) and `CloudCommitClient` (cloud push notifications) with full idempotency.

**Tech Stack:** React Native, Expo, TypeScript, Google Gemini REST API (`generateContent` with Function Calling), SQLite (`expo-sqlite`), Jest.

**Spec:** `docs/agent-rules.md`, `docs/ARCHITECTURE.md`, `docs/TODO.md` (Phase 2 & 4.5).

## Global Constraints

- **Rule 1 (Zero-AI Cloud Backend):** Gemini inference occurs strictly on-device using the user's stored Gemini API key in `SecureCredentialStore`. The cloud backend receives zero AI prompts and holds zero AI keys.
- **Rule 2 (Invariable Human Approval Gate):** The AI cannot silently write reminders or alarms to the user's calendar/phone based on raw chat prose. An explicit `LocalProposal` must be staged in `pending_approval` state, requiring the user to tap "Approve".
- **Rule 3 (Zero Timestamp Hallucination):** The model must receive the exact current reference timestamp and user timezone in ISO-8601 UTC format, ensuring session dates match reality.
- **Rule 4 (No Regressions):** All 513 existing frontend tests across 29 suites and all backend tests must remain green.

## Review Focus

1. **Pure conversational queries without scheduling intent (e.g. "Explain theory of gravity"):** Gemini must return standard text without emitting a spurious schedule proposal.
2. **Relative time parsing (e.g. "Exam next Monday, revision tomorrow at 10 AM"):** Must resolve to future timestamps relative to the provided reference timestamp.
3. **Multi-session rendering in ProposalCard:** Must cleanly display all session titles, dates, times, and durations without overflowing or truncating the list.
4. **Offline / Missing Gemini API key:** Fails gracefully with user-friendly error banner without crashing the chat pipeline.
5. **Atomic approval execution:** When approved, all sessions in the proposal must be committed transactionally, with partial failure handled truthfully if OS notification limits are hit.

---

### Task 1: Gemini Function Calling & Structured Proposal Output in `geminiClient.ts`

**Files:**
- Modify: `frontend/src/services/geminiClient.ts`
- Test: `frontend/src/__tests__/gemini.test.ts`

**Interfaces:**
- Consumes: `GeminiChatRequest` from `geminiClient.ts`
- Produces: `GeminiChatResponse.proposalPlan?: ProposedSchedulePlan`
  ```typescript
  export interface ProposedSessionItem {
    title: string;
    scheduled_at: string; // ISO-8601 UTC
    duration_minutes: number;
  }

  export interface ProposedSchedulePlan {
    title: string;
    explanation: string;
    sessions: ProposedSessionItem[];
  }
  ```

- [ ] **Step 1: Write failing unit tests in `frontend/src/__tests__/gemini.test.ts` for function calling**
  Add tests asserting that:
  - When Gemini response contains `functionCall` for `create_schedule_proposal`, `geminiService.generateResponse` parses it and returns `proposalPlan`.
  - When Gemini returns standard text (e.g. gravity explanation), `proposalPlan` is `undefined` and `text` contains the response.
  - When Gemini returns a JSON code block fallback, `proposalPlan` is safely parsed.

- [ ] **Step 2: Run test to verify failure**
  Run: `cd frontend; npx jest src/__tests__/gemini.test.ts -t "Function Calling"`
  Expected: FAIL with `proposalPlan is undefined` or property does not exist on `GeminiChatResponse`.

- [ ] **Step 3: Implement Function Calling declaration and response parser in `frontend/src/services/geminiClient.ts`**
  - Define `CREATE_SCHEDULE_PROPOSAL_TOOL` schema with `title`, `explanation`, and `sessions` array.
  - Pass `tools` in the request body to `${GEMINI_API_BASE_URL}/${model}:generateContent`.
  - Pass system instruction containing `Current reference time: ${referenceTimeISO} (Timezone: ${timezone})`.
  - In response handler, check for `part.functionCall` matching `create_schedule_proposal`, extract `args`, and populate `proposalPlan`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `cd frontend; npx jest src/__tests__/gemini.test.ts`
  Expected: PASS all tests in `gemini.test.ts`.

- [ ] **Step 5: Commit**
  ```bash
  git add frontend/src/services/geminiClient.ts frontend/src/__tests__/gemini.test.ts
  git commit -m "feat(gemini): add function calling for structured schedule proposals"
  ```

---

### Task 2: Multi-Session Proposal Staging in Chat Pipeline (`chatPipeline.ts`)

**Files:**
- Modify: `frontend/src/services/chatPipeline.ts`
- Test: `frontend/src/__tests__/chat.test.ts`

**Interfaces:**
- Consumes: `geminiResult.proposalPlan` from `GeminiChatService`
- Produces: Staged `LocalProposal` of type `'schedule'` linked to `assistantMessage.id` in `ChatPipelineResult`

- [ ] **Step 1: Write failing unit test in `frontend/src/__tests__/chat.test.ts`**
  Add a test:
  - User submits: "Plan my exam sprint: Maths on Dec 1, Physics on Dec 3".
  - Mock Gemini returns `proposalPlan` with 2 sessions.
  - Verify `chatPipelineService.processMessage`:
    1. Creates user message and assistant message.
    2. Calls `proposalService.createScheduleProposal`.
    3. Returns `proposal` in result with status `'pending_approval'`, type `'schedule'`, and 2 proposed actions.

- [ ] **Step 2: Run test to verify failure**
  Run: `cd frontend; npx jest src/__tests__/chat.test.ts -t "Plan my exam sprint"`
  Expected: FAIL with `proposal: undefined`.

- [ ] **Step 3: Update `processMessage` in `frontend/src/services/chatPipeline.ts`**
  - When `geminiResult.success && geminiResult.proposalPlan`:
    - Persist `assistantMessage` with `geminiResult.proposalPlan.explanation || geminiResult.text`.
    - Call `this.proposalSvc.createScheduleProposal(...)` with:
      - `conversationId: conversation.id`
      - `messageId: assistantMessage.id`
      - `title: geminiResult.proposalPlan.title`
      - `description: geminiResult.proposalPlan.title`
      - `sessions: geminiResult.proposalPlan.sessions.map(...)`
      - `referenceTime: options?.referenceTime`
    - Return `proposal` attached to `ChatPipelineResult`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `cd frontend; npx jest src/__tests__/chat.test.ts`
  Expected: PASS all tests in `chat.test.ts`.

- [ ] **Step 5: Commit**
  ```bash
  git add frontend/src/services/chatPipeline.ts frontend/src/__tests__/chat.test.ts
  git commit -m "feat(chat): automatically stage multi-session proposals from Gemini plans"
  ```

---

### Task 3: Multi-Session Schedule Rendering in `ProposalCard.tsx`

**Files:**
- Modify: `frontend/src/components/ProposalCard.tsx`
- Test: `frontend/src/__tests__/proposals.test.ts`

**Interfaces:**
- Consumes: `LocalProposal` where `proposal_type === 'schedule'` and `proposed_actions` contains an array of `ProposedActionItem`
- Produces: Rendered UI displaying total sessions count and an itemized session breakdown with times and durations

- [ ] **Step 1: Write failing unit tests in `frontend/src/__tests__/proposals.test.ts`**
  Add tests asserting that:
  - When `proposal.proposal_type === 'schedule'` with 3 sessions, `ProposalCard` renders:
    - Badge: `"📅 Schedule Plan v1"`
    - Count: `"3 Scheduled Sessions"`
    - Every individual session title (e.g. `"Maths Exam"`, `"Physics Revision"`)
    - Duration badges (e.g. `"90 min"`)
  - Approval and rejection functions receive the correct `proposal.id` and `proposal.version`.

- [ ] **Step 2: Run test to verify failure**
  Run: `cd frontend; npx jest src/__tests__/proposals.test.ts -t "Schedule Plan"`
  Expected: FAIL with missing session titles in output markup.

- [ ] **Step 3: Update `ProposalCard.tsx` rendering for multi-session proposals**
  - When `proposal.proposal_type === 'schedule'` or `actions.length > 1`:
    - Render a `sessionsContainer` listing each action:
      - Index pill (1, 2, 3...)
      - Action title
      - Formatted scheduled time (`toLocaleDateString` + `toLocaleTimeString`)
      - Duration badge if `action.duration_mins` is present
  - Maintain the existing single-time box when `proposal.proposal_type === 'reminder'` and `actions.length === 1`.
  - Keep the Human Approval Gate buttons (`✓ Approve`, `✕ Reject`, `✎ Edit`) responsive and accessible.

- [ ] **Step 4: Run test to verify it passes**
  Run: `cd frontend; npx jest src/__tests__/proposals.test.ts`
  Expected: PASS all tests in `proposals.test.ts`.

- [ ] **Step 5: Commit**
  ```bash
  git add frontend/src/components/ProposalCard.tsx frontend/src/__tests__/proposals.test.ts
  git commit -m "feat(ui): render itemized multi-session schedule proposals in ProposalCard"
  ```

---

### Task 4: End-to-End Multi-Event Scheduling Integration Test

**Files:**
- Create: `frontend/src/__tests__/studyPlanScheduling.test.ts`

**Interfaces:**
- Consumes: Full stack: `chatPipelineService.processMessage` &rarr; `proposalExecutionService.approveAndExecute` &rarr; `reminderRepo` / `cloudCommitClient`
- Produces: Confirmed scheduled reminders for every session in SQLite and verified cloud commitment

- [ ] **Step 1: Write end-to-end integration test in `frontend/src/__tests__/studyPlanScheduling.test.ts`**
  ```typescript
  it('processes complex study plan from Gemini, stages proposal, and executes all sessions upon user approval', async () => { ... })
  ```
  Test flow:
  1. Mock Gemini responding with `create_schedule_proposal` containing 3 sessions:
     - "Maths Deep Dive" at `2026-11-25T10:00:00Z` (120 mins)
     - "Physics Formula Revision" at `2026-11-26T14:00:00Z` (90 mins)
     - "Chemistry Past Papers" at `2026-11-27T09:00:00Z` (120 mins)
  2. Send message: `"Create a study plan for my exams next week"` to `chatPipelineService.processMessage`.
  3. Assert result has `route: 'gemini'`, assistant message explains strategy, and `proposal` is staged with `status: 'pending_approval'`.
  4. Assert `reminderRepo.list()` is initially empty (Zero silent execution before approval).
  5. User calls `proposalExecutionService.approveAndExecute(proposal.id, proposal.version)`.
  6. Assert `reminderRepo.list()` contains all 3 reminders with exact titles, timestamps, and durations.
  7. Assert proposal status is updated to `'executed'`.

- [ ] **Step 2: Run test to verify it passes**
  Run: `cd frontend; npx jest src/__tests__/studyPlanScheduling.test.ts`
  Expected: PASS.

- [ ] **Step 3: Run full regression test suite**
  Run: `cd frontend; npx jest` and `python -m pytest tests/`
  Expected: 100% pass across all frontend and backend suites.

- [ ] **Step 4: Commit**
  ```bash
  git add frontend/src/__tests__/studyPlanScheduling.test.ts
  git commit -m "test: add comprehensive end-to-end multi-session study plan scheduling suite"
  ```
