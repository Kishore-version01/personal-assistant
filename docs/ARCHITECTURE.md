# ARCHITECTURE.md

## 1. Architecture Overview

The Personal AI Assistant is divided into three primary layers:

```text
                         USER
                           │
                           ▼
                  ┌─────────────────┐
                  │ Lightweight     │
                  │ Request Router  │
                  └────────┬────────┘
                           │
              ┌────────────┼─────────────┐
              │            │             │
              ▼            ▼             ▼
        Deterministic   Structured    AI-required
           Request       Planning       Request
              │            │             │
              ▼            ▼             ▼
            CODE        CODE / AI     Local / Gemini
              │            │             │
              └────────────┼─────────────┘
                           │
                           ▼
                    Validation Layer
                           │
                           ▼
                    User Approval
                    (when required)
                           │
              ┌────────────┴────────────┐
              ▼                         ▼
      [MODE A: Local Delivery]  [MODE B: Cloud Delivery]
      ┌──────────────────────┐  ┌──────────────────────┐
      │ Local SQLite Store   │  │ POST /plans/commit   │
      │ + Native OS Notify   │  │ (Cloud Supabase)     │
      └──────────────────────┘  └──────────┬───────────┘
                                           ▼
                                ┌──────────────────────┐
                                │ Cloud Scheduler      │
                                │ + Push Dispatcher    │
                                └──────────────────────┘
```

The architecture follows two core principles:

1. > **Personal data and memories belong to the user and remain on the user's device.**
2. > **Use the simplest reliable mechanism capable of solving the request.**

The local LLM should not be involved in operations that ordinary application code can perform reliably.

---

# 2. System Components

The system consists of four major components:

```text
Local Machine
    ├── Request Router
    ├── Local Agent
    ├── Local LLM
    └── Local Tools

Supabase
    └── Persistent application state

Cloud
    ├── Event Processor
    ├── Scheduler
    └── Notification Service

Frontend
    └── User interface
```

Each component has a clearly defined responsibility.

---

# 3. Local System

The local system runs on the user's machine.

Its primary responsibilities are:

* Accepting user requests
* Determining how the request should be handled
* Using deterministic code for simple operations
* Calling the local LLM when reasoning or natural-language interpretation is required
* Validating proposed actions
* Requesting user approval when required
* Writing approved persistent data to Supabase
* Reading relevant information from Supabase

The local system does **not** need to remain running for scheduled events after the required data has been stored in Supabase.

---

# 4. Lightweight Request Router

The Request Router is intentionally lightweight.

Its purpose is to determine whether a request can be handled deterministically or should be passed to the local LLM.

Example:

```text
User:
"Remind me to study at 7 PM."

        │
        ▼

Request Router

        │
        ▼

CREATE_REMINDER

        │
        ▼

Deterministic Code
```

No LLM is required.

Another example:

```text
User:
"I have classes until 4, want to study for
three hours and exercise every day. Make me
a schedule."

        │
        ▼

Request Router

        │
        ▼

AI_REQUIRED

        │
        ▼

Local LLM
```

The router should favor deterministic handling when confidence is sufficient.

If a request is ambiguous or cannot be safely classified, it should be escalated to the local LLM rather than guessed.

---

# 5. Deterministic Operations

Operations that have clear rules should be implemented as ordinary application code.

Examples include:

* Creating a reminder
* Deleting a reminder
* Listing reminders
* Snoozing a reminder
* Creating a basic calendar event
* Modifying a known event
* Calculating dates and times
* Detecting schedule overlaps
* Checking whether a reminder is due
* Reading structured database information
* Validating data
* Applying recurrence rules

Example:

```text
"Remind me every Monday at 7 PM."

        │
        ▼
Router
        │
        ▼
Recurring reminder handler
        │
        ▼
Validate recurrence
        │
        ▼
Supabase
```

There is no reason to use an LLM for the underlying recurrence calculation.

---

# 6. AI-Required Operations

The local LLM is used when the request requires interpretation, reasoning, planning, or handling multiple interacting constraints.

Examples:

* Planning a weekly schedule
* Rearranging activities around constraints
* Understanding complex natural-language instructions
* Prioritizing activities based on user-provided preferences
* Explaining schedule trade-offs
* Transforming an unstructured request into a structured plan
* Handling ambiguous requests that require contextual interpretation

Example:

```text
"I have classes from 9 to 4, need two hours
of study, want an hour for exercise, and don't
want to study late at night. Plan my weekday."

        │
        ▼
Local LLM

        │
        ▼
Structured Schedule Proposal

        │
        ▼
Validation

        │
        ▼
User Approval

        │
        ▼
Supabase
```

The LLM proposes the solution.

The application remains responsible for validating and executing it.

---

# 7. Code vs AI Boundary

The system follows the rule:

> **Use code to calculate. Use AI to interpret and reason.**

For example, detecting a conflict:

```text
Class:
09:00 ───────── 10:00

Study:
09:30 ───────────── 11:00
```

The application can determine the overlap directly.

```python
if a.start < b.end and b.start < a.end:
    conflict = True
```

An LLM is unnecessary.

However:

> "Move my study session so I don't have conflicts while keeping my evenings mostly free."

This requires interpretation and planning.

The LLM can propose a new schedule, after which deterministic code verifies that the proposal actually satisfies the constraints.

---

# 8. Local LLM

The local LLM is an optional reasoning component rather than the foundation of every operation.

The architecture must remain model-agnostic.

The selected model may change during development based on:

* Reasoning quality
* Tool-call reliability
* Structured-output accuracy
* Instruction following
* Context handling
* Latency
* RAM usage
* Stability
* Cold-start performance
* Sustained inference performance

The application must not depend on a specific model.

The model should communicate with the application through a defined provider interface.

```text
Local Agent
     │
     ▼
LLM Provider Interface
     │
     ├── Local Models (Ollama: Gemma 12B, Gemma 2, etc. - Offline / Private)
     ├── Gemini Free Tier (Google AI Studio - Fast Cloud Reasoning)
     └── Mock Provider (Automated Testing)
```

---

# 9. LLM Safety Boundary

The LLM must never directly access:

* Supabase
* The filesystem
* External APIs
* Operating-system commands
* Notification systems
* Other privileged resources

Instead:

```text
LLM
 │
 ▼
Structured Action
 │
 ▼
Schema Validation
 │
 ▼
Permission Check
 │
 ▼
Approval if required
 │
 ▼
Application Tool
 │
 ▼
External System
```

The LLM proposes actions.

Application code executes actions.

---

# 10. Tool System

Tools provide controlled capabilities to the local agent.

A tool has a defined interface:

```python
class Tool:
    name: str
    description: str
    parameters: dict

    async def execute(self, arguments):
        ...
```

Example tools:

```text
create_reminder
delete_reminder
list_reminders

create_schedule
modify_schedule
delete_schedule

create_task
complete_task
list_tasks

search_memory
store_memory
```

Tools must validate their inputs before performing operations.

---

# 11. Permission Model

The application controls permissions.

The permission levels are:

```text
READ
  │
  ▼
SUGGEST
  │
  ▼
PREPARE
  │
  ▼
EXECUTE
```

### READ

The system may retrieve information.

Example:

> "What reminders do I have?"

### SUGGEST

The system may propose an action without executing it.

Example:

> "You have a conflict between these two events."

### PREPARE

The system creates a proposed action that is ready for execution.

Example:

> "I've prepared a new weekly schedule."

### EXECUTE

The application performs the action.

Actions requiring explicit approval must not move from PREPARE to EXECUTE without the required approval.

The approval mechanism is controlled by application code, not by the LLM.

---

# 12. Schedule Approval

Complex schedules should normally follow this flow:

```text
User Request
     │
     ▼
Local Router
     │
     ▼
Local LLM
     │
     ▼
Schedule Proposal
     │
     ▼
Deterministic Validation
     │
     ├── Invalid ──> Return for correction
     │
     ▼
User Approval
     │
     ├── Rejected ──> Discard / revise
     │
     ▼
Supabase
```

The validation layer should check things such as:

* Invalid timestamps
* Overlapping events
* Invalid recurrence rules
* Missing required fields
* Impossible durations
* Conflicting constraints
* Unauthorized operations

---

# 13. Persistence Architecture: Local-First vs. Cloud Operations
 
### Authoritative Local Store (On-Device SQLite)
The user's mobile device is the authoritative source of truth for all personal data:
* `local_conversations` and `local_messages`: Full chat history.
* `local_memories`: Personal preferences, habits, commitments, and facts.
* `local_reminders`: Authoritative reminder state, notes, and local OS notification references.

Encryption keys are held in `Expo.SecureStore` (`AFTER_FIRST_UNLOCK`). This data is never sent to the cloud backend.

### Cloud Persistence (Supabase PostgreSQL - Operational Only)
Supabase stores strictly the metadata necessary for explicitly authorized cloud services:
* `accounts`: Internal account identity and lifecycle.
* `devices`: Platform, device status, and sensitive Expo push tokens.
* `action_plans`: Account-scoped approved plan fingerprints for idempotency.
* `scheduled_sessions`: Account-scoped scheduled execution windows, atomic worker claim tokens, leases, and retry backoff states.

The cloud database does **not** store personal memories or chat history.

---

# 14. Local → Supabase Flow

For a simple reminder:

```text
User
 │
 ▼
Router
 │
 ▼
Reminder Handler
 │
 ▼
Validation
 │
 ▼
Approval if required
 │
 ▼
Supabase
```

For an AI-generated schedule:

```text
User
 │
 ▼
Router
 │
 ▼
Local LLM
 │
 ▼
Structured Schedule
 │
 ▼
Validation
 │
 ▼
User Approval
 │
 ▼
Supabase
```

Once the data is successfully persisted, the local system is no longer responsible for executing the future event.

---

# 15. Cloud System

The cloud system exists primarily for operations that must continue when the user's local machine is offline.

The cloud is **not another general-purpose AI agent**.

Its primary responsibilities are:

* Monitoring scheduled application state
* Processing due events
* Executing deterministic scheduled operations
* Sending notifications
* Handling cloud-side event processing
* Maintaining reliable operation independent of the user's local machine

The cloud should remain lightweight and deterministic wherever possible.

---

# 16. Event-Based Cloud Architecture

The cloud system works from persistent state.

Conceptually:

```text
                 SUPABASE
                     │
                     ▼
             Event / Scheduler
                     │
              Is event due?
                /       \
              No         Yes
              │           │
              ▼           ▼
           Wait       Process Event
                           │
                           ▼
                    Send Notification
                           │
                           ▼
                    Update Event State
```

The cloud does not need the local LLM to be running.

---

# 17. Reminder Lifecycle

Example:

> "Remind me to study algorithms tomorrow at 7 PM."

### Local

```text
User
  ↓
Router
  ↓
Reminder handler
  ↓
Validation
  ↓
Supabase
```

### Local machine shuts down

```text
LOCAL AI: OFF
```

### Cloud

```text
Cloud scheduler
       ↓
Check due events
       ↓
Reminder becomes due
       ↓
Notification service
       ↓
User receives notification
```

The reminder therefore survives the local machine being offline.

---

# 18. Schedule Lifecycle

Schedules are more complex than individual reminders.

Example:

> "Organize my week around classes, studying and exercise."

The local system:

```text
User
 ↓
Router
 ↓
Local LLM
 ↓
Schedule proposal
 ↓
Validation
 ↓
Approval
 ↓
Supabase
```

The cloud system then handles the resulting scheduled events.

The cloud does not need to understand the user's original natural-language request.

It only needs the structured schedule data.

---

# 19. Cloud Does Not Need AI for Normal Execution

The cloud should avoid using an LLM for ordinary event processing.

For example:

```text
Event:
2026-09-27 19:00
Action:
SEND_REMINDER
```

The cloud does not need to ask an AI:

> "Is this reminder due?"

It can simply compare timestamps.

```python
if event.scheduled_at <= current_time:
    process(event)
```

This makes cloud execution:

* Faster
* Cheaper
* More predictable
* Easier to test
* Easier to recover from failures

---

# 20. Failure Boundaries

The system should assume that components can fail independently.

### Local AI unavailable

Cloud reminders and schedules should continue operating.

### Cloud unavailable

Local operations can continue where possible, but cloud-dependent operations may be delayed.

### Supabase unavailable

The application should not falsely report that persistent data was saved.

### LLM failure

Deterministic requests should still work.

For AI-required requests, the system should return a clear failure rather than executing an unvalidated action.

### Notification failure

The event should retain an appropriate state so that retry behavior can be implemented.

---

# 21. Repository Structure

```text
personal-ai-assistant/
│
├── local/
│   ├── agent/
│   │   ├── runtime/
│   │   ├── llm/
│   │   ├── reasoning/
│   │   └── tools/
│   │
│   ├── memory/
│   ├── db/
│   └── config/
│
├── cloud/
│   ├── events/
│   ├── scheduler/
│   ├── notifications/
│   ├── db/
│   └── config/
│
├── shared/
│   ├── schemas/
│   ├── contracts/
│   └── enums/
│
├── frontend/
│
├── tests/
│   ├── unit/
│   ├── integration/
│   └── e2e/
│
├── docs/
│   ├── PROJECT.md
│   ├── ARCHITECTURE.md
│   ├── REQUIREMENTS.md
│   ├── DECISIONS.md
│   ├── TODO.md
│   └── CURRENT_TASK.md
│
├── .env.example
├── .gitignore
├── README.md
└── pyproject.toml
```

---

# 22. Responsibility Boundaries

| Component            | Primary Responsibility                |
| -------------------- | ------------------------------------- |
| User                 | Provide intent and approve actions    |
| Router               | Decide whether AI is necessary        |
| Local LLM            | Interpret, reason and plan            |
| Local application    | Validate and execute approved actions |
| Tools                | Provide controlled capabilities       |
| Supabase             | Persistent source of truth            |
| Cloud scheduler      | Detect/process scheduled events       |
| Notification service | Deliver notifications                 |
| Frontend             | Present information and interactions  |

No component should silently assume another component's responsibilities.

---

# 23. Core Architectural Rules

### Rule 1 — Don't use AI when code is sufficient

Simple deterministic operations should remain deterministic.

### Rule 2 — AI proposes, application executes

The LLM does not directly control external systems.

### Rule 3 — Local device is authoritative for personal data; cloud is operational only

Personal memories, conversations, and private notes must remain on the user's device in local SQLite. The cloud database only stores operational execution state for explicitly authorized services.

### Rule 4 — Local AI is not required for cloud execution

Once a schedule or reminder has been persisted, the cloud must be capable of handling it independently.

### Rule 5 — Cloud execution should be deterministic

Normal scheduled events should not require an LLM.

### Rule 6 — Validate before execution

Every structured action must pass schema and permission validation.

### Rule 7 — Approval is application-controlled

The LLM cannot decide that an action is approved.

### Rule 8 — Keep boundaries replaceable

The local model, notification provider, frontend and other implementation details should be replaceable without redesigning the entire system.

---

# 24. Example End-to-End Flows

## Simple Reminder

```text
User
 ↓
Router
 ↓
Reminder Code
 ↓
Validation
 ↓
Supabase
 ↓
Cloud Scheduler
 ↓
Notification
```

## Complex Schedule

```text
User
 ↓
Router
 ↓
Local LLM
 ↓
Schedule Proposal
 ↓
Validation
 ↓
User Approval
 ↓
Supabase
 ↓
Cloud Scheduler
 ↓
Scheduled Events
 ↓
Notifications
```

## Schedule Conflict Analysis

```text
User
 ↓
Router
 ↓
Existing schedule retrieved
 ↓
Deterministic conflict detection
 ↓
Conflict found
 ↓
LLM only if interpretation/replanning is needed
 ↓
Proposed solution
 ↓
Validation
 ↓
User Approval
```

---

# 25. Architectural Goal

The final system should feel like one intelligent assistant to the user while internally separating:

```text
INTELLIGENCE
    ↓
Local AI

PERSISTENCE
    ↓
Supabase

AUTOMATION
    ↓
Cloud

EXECUTION
    ↓
Application Code
```

The user should not need to understand these boundaries.

The architecture exists so that the system remains reliable, efficient, maintainable and independent of any single local AI model.
