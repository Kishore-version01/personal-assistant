# Personal AI Assistant

## 1. Project Overview

A personal AI assistant designed to act as a persistent, tool-using assistant across the user's devices.

The assistant combines a **local AI model** with **always-on cloud services** so that intelligent interaction can happen locally without requiring a paid LLM API for every message, while scheduled tasks and notifications continue working even when the local AI is offline.

### Core Idea

> **Local AI for intelligence. Cloud services for persistence and availability.**

The assistant should be able to:

* Understand natural-language requests
* Reason about them
* Use controlled tools
* Remember relevant information
* Perform approved actions
* Schedule actions for the future
* Continue operating when the local AI is offline

---

## 2. Primary Goals

### Must Have

* Run the primary LLM locally.
* Support multiple candidate local LLMs through a common abstraction.
* Provide a conversational AI interface.
* Support tool/function calling.
* Support persistent tasks and reminders.
* Run scheduled/background services independently of the local AI.
* Use **Supabase** as the shared cloud database.
* Store persistent user data and memories.
* Validate and permission-check AI actions before execution.
* Keep the LLM replaceable through an abstraction layer.
* Keep local and cloud responsibilities physically separated in the repository.
* Stress-test candidate local models before selecting the production model.

### Future Goals

* Calendar integration.
* Email integration.
* Notes and knowledge management.
* Web access.
* File-system tools.
* Mobile client.
* Voice interaction.
* Cross-device synchronization.
* More advanced memory and retrieval.
* Additional LLM providers.

---

## 3. Core Architectural Principle

The system is divided into two major environments.

### Local Environment

Responsible for:

* LLM inference
* Agent reasoning
* Context construction
* Local memory/cache
* Memory retrieval
* Tool selection
* User interaction
* Local tools

The local AI does **not** need to remain running continuously.

### Cloud Environment

Responsible for:

* Persistent shared data
* Scheduled jobs
* Reminder processing
* Notifications
* Synchronization
* Authentication
* Webhooks
* Lightweight APIs
* Other always-on services

The cloud environment must be able to continue operating even when the local AI is offline.

---

## 4. High-Level Architecture

```text
                         USER
                           │
                    Chat / Voice / UI
                           │
                           ▼
                  ┌─────────────────┐
                  │  CLIENT / UI    │
                  └────────┬────────┘
                           │
                           ▼
                  ┌─────────────────┐
                  │  LOCAL AGENT    │
                  │                 │
                  │  Local LLM      │
                  │  Context        │
                  │  Planning       │
                  │  Memory         │
                  │  Tool Selection │
                  └────────┬────────┘
                           │
                 Structured tool calls
                           │
                           ▼
                  ┌─────────────────┐
                  │ TOOL EXECUTION  │
                  │ + VALIDATION    │
                  │ + PERMISSIONS   │
                  └────────┬────────┘
                           │
                 ┌─────────┴─────────┐
                 │                   │
                 ▼                   ▼
          LOCAL SERVICES       CLOUD SERVICES
                                 │
                         ┌───────▼───────┐
                         │   SUPABASE    │
                         │               │
                         │ Data / Memory │
                         │ Tasks         │
                         │ Reminders     │
                         │ Tool Records  │
                         └───────┬───────┘
                                 │
                         ┌───────▼───────┐
                         │   SCHEDULER   │
                         │ NOTIFICATIONS │
                         │     SYNC      │
                         └───────┬───────┘
                                 │
                                 ▼
                            USER DEVICE
```

---

## 5. AI Agent and Tool Execution

The AI agent is the layer surrounding the LLM.

The LLM itself must **never directly access**:

* The database
* The filesystem
* The network
* External APIs
* Operating-system commands
* Other privileged resources

Instead:

```text
User
  ↓
Agent
  ↓
LLM
  ↓
Structured tool request
  ↓
Schema validation
  ↓
Permission check
  ↓
Confirmation check
  ↓
Tool execution
  ↓
Tool result
  ↓
LLM
  ↓
User
```

Example:

```json
{
  "tool": "create_reminder",
  "arguments": {
    "title": "Study algorithms",
    "scheduled_at": "2026-09-26T19:00:00"
  }
}
```

The application validates and executes this request rather than allowing the LLM to perform the action directly.

### Non-Negotiable Rule

> **The LLM proposes actions. The application decides whether those actions are valid and permitted.**

This rule applies even during development and testing.

---

## 6. Permission Model

The assistant distinguishes between understanding an action and actually performing it.

Initial permission levels:

```text
READ
  ↓
SUGGEST
  ↓
PREPARE
  ↓
EXECUTE
```

### Meaning

**READ**  
The assistant may retrieve information.

**SUGGEST**  
The assistant may propose an action but does not perform it.

**PREPARE**  
The assistant may prepare an action for execution, but execution requires approval.

**EXECUTE**  
The assistant may perform the action without an additional confirmation when the action has been explicitly authorized for that tool/action class.

### Confirmation

Confirmation is an application-level responsibility, not an LLM responsibility.

For actions requiring confirmation:

```text
LLM
 ↓
Tool request
 ↓
Validation
 ↓
Permission check
 ↓
Confirmation required
 ↓
Pending action stored
 ↓
User confirmation
 ↓
Tool execution
```

Confirmation must be representable independently of the local AI so that an action can be approved from another connected client in the future.

For example:

```text
Local AI creates pending action
        ↓
Cloud stores pending action
        ↓
User receives notification
        ↓
User confirms from available client
        ↓
Cloud executes / authorizes execution
```

The exact cross-device confirmation mechanism will be defined in `ARCHITECTURE.md`.

### Default Safety Principle

New tools should default to the **least privileged permission level necessary**.

High-impact actions such as sending messages, deleting data, or performing irreversible operations should require explicit authorization unless the user has deliberately configured otherwise.

---

## 7. Tool System

Tools provide the assistant with controlled capabilities.

Initial tool categories may include:

* Tasks
* Reminders
* Notes
* Memory
* Calendar
* Files
* Web
* Notifications

Each tool should expose a consistent interface:

```python
class Tool:
    name: str
    description: str
    parameters: dict

    async def execute(self, arguments):
        ...
```

The internal implementation of a tool remains separate from the LLM.

This allows tools to evolve without changing the agent architecture.

---

## 8. Memory Architecture

Conversation history and persistent memory are separate concepts.

### Conversation History

Short/medium-term context required to continue a conversation.

### Persistent Memory

Information intentionally retained because it is useful across conversations.

Examples:

* User preferences
* Long-term goals
* Projects
* Important people
* Recurring commitments
* Decisions
* Useful personal context

### Memory Location

**Supabase is the source of truth for persistent memory.**

The local agent may maintain a local cache of relevant memories for performance and offline operation, but the cloud database remains the authoritative persistent store.

```text
                  SUPABASE
               Source of Truth
                     │
          ┌──────────┴──────────┐
          │                     │
          ▼                     ▼
     Cloud Services       Local Agent
                               │
                         Local Memory
                            Cache
```

The local agent should not require a network connection for every inference.

When synchronization is available:

```text
Local memory changes
        ↓
Sync
        ↓
Supabase
        ↓
Updated persistent state
```

Conflict resolution and offline synchronization rules will be defined in `ARCHITECTURE.md`.

A vector database is **not required initially**.

---

## 9. Local Model and Hardware

The project is **model-agnostic by design**.

A model in the approximate capability/size range of **Gemma 12B** is the initial development target, with Gemma 12B serving as one candidate rather than the final model selection.

The initial target machine has:

* 16 GB system memory
* Integrated graphics
* No dedicated GPU assumed

Candidate models must therefore be evaluated under the actual hardware constraints rather than selected purely from benchmark reputation.

### Model Stress Testing

Before selecting the production model, multiple suitable local models will be evaluated using a common test suite.

Testing should consider:

* Tool-call reliability
* Structured-output accuracy
* Instruction following
* Reasoning quality
* Context handling
* Memory/context usage
* Hallucination rate
* Response latency
* Cold-start time
* Sustained inference performance
* RAM usage
* Stability during extended sessions
* Compatibility with the agent runtime

The goal is not simply to find the model with the highest general benchmark score.

The goal is to find the model that performs well **as the assistant's local agent under the project's actual hardware and tool-use requirements**.

### Candidate Models

Gemma 12B is one initial candidate.

Other models of similar or smaller size may be evaluated depending on:

* Hardware requirements
* Quantization availability
* Tool-calling capabilities
* Context-window requirements
* Inference speed
* License and deployment constraints
* Observed assistant performance

A lightweight model may also be used for development and automated testing.

### Model Selection

No final model is assumed at the architecture stage.

The selected model should be treated as a **configuration choice**, not an architectural dependency.

---

## 10. LLM Provider Abstraction

The agent should communicate with an abstract LLM provider rather than directly coupling itself to one model runtime.

Conceptually:

```python
class LLMProvider:
    async def generate(self, messages):
        ...

    async def generate_structured(self, messages, schema):
        ...
```

Possible implementations:

```text
LLMProvider
    │
    ├── LocalModelProvider
    │       └── Ollama / llama.cpp (Private / Offline)
    │
    ├── GeminiProvider
    │       └── Google AI Studio (Free Tier / Ultra-Fast)
    │
    ├── MockProvider
    │       └── Automated testing
    │
    └── Future providers
```

The actual model and provider are selected through configuration.

For example:

```text
MODEL_PROVIDER=gemini # or "ollama", "mock"
MODEL_NAME=gemini-1.5-flash
GEMINI_API_KEY=...
```

This allows the model to be changed without rewriting the agent.

---

## 11. Local / Cloud Repository Boundary

The project will use a **monorepo**, while keeping local and cloud responsibilities physically separated.

```text
/
├── agent/
│   ├── runtime/
│   ├── llm/
│   ├── tools/
│   ├── memory/
│   └── ...
│
├── cloud/
│   ├── api/
│   ├── scheduler/
│   ├── services/
│   ├── models/
│   └── ...
│
├── shared/
│   ├── schemas/
│   ├── contracts/
│   └── ...
│
├── frontend/
│
└── docs/
    ├── PROJECT.md
    ├── ARCHITECTURE.md
    ├── REQUIREMENTS.md
    ├── DECISIONS.md
    ├── TODO.md
    └── CURRENT_TASK.md
```

### `agent/`

Local AI runtime.

Contains:

* Agent loop
* LLM abstraction
* Local model integration
* Local tools
* Memory retrieval
* Local context management

### `cloud/`

Standalone cloud service designed for deployment to Railway.

Contains:

* FastAPI service
* Scheduler
* Reminder processing
* Database access
* Authentication
* Cloud-side services

### `shared/`

Contains contracts shared between local and cloud components.

Examples:

* Pydantic models
* API request/response schemas
* Reminder schemas
* Tool-call schemas
* Shared enums

The shared layer must remain lightweight and should not create accidental dependencies between local and cloud runtime code.

---

## 12. Always-On Services

The local AI must not be responsible for time-sensitive background operations.

For example:

```text
User:
"Remind me to work on RailOS tomorrow at 7 PM."

        ↓

Local Agent
        ↓
Local LLM
        ↓
create_reminder()
        ↓
Validation
        ↓
Cloud API
        ↓
Supabase

        ...time passes...

        ↓

Cloud Scheduler
        ↓
Reminder becomes due
        ↓
Notification Service
        ↓
User
```

The local LLM can be completely offline when the reminder fires.

---

## 13. Cloud Database

**Supabase is the project's primary persistent database.**

It will initially store concepts such as:

* Users
* Conversations
* Messages
* Memories
* Tasks
* Reminders
* Pending actions
* Tool calls
* Settings
* Synchronization metadata

Supabase provides the shared persistence layer required by the local/cloud architecture.

The application should interact with Supabase through controlled application services rather than allowing the LLM to access Supabase directly.

---

## 14. Initial Technology Direction

### Local

* Python
* FastAPI where a local API is useful
* Configurable local LLM
* Ollama or llama.cpp
* SQLite only where local transient/cache storage is useful
* React + TypeScript + Vite for the frontend

### Cloud

* Python / FastAPI
* Supabase / PostgreSQL
* Railway
* Lightweight scheduler/background worker

### Repository

* Monorepo
* Git
* Shared Pydantic/API contracts

Technology choices may change as implementation reveals better options.

---

## 15. MVP

The first useful milestone is:

> The user can tell the assistant to create a reminder in natural language, and that reminder will fire even when the local AI is not running.

Example:

```text
User:
"Remind me to study algorithms tomorrow at 7 PM."

Assistant:
"Got it. I'll remind you tomorrow at 7 PM."
```

Behind the scenes:

```text
Natural language
      ↓
Local LLM
      ↓
Structured tool call
      ↓
Validation
      ↓
Permission check
      ↓
Cloud API
      ↓
Supabase
      ↓
Scheduler
      ↓
Notification
```

This proves the most important architectural concept of the project.

---

## 16. What We Are NOT Building Yet

Avoid premature complexity.

The initial project will NOT include:

* Kubernetes
* Kafka
* Redis without a demonstrated need
* Distributed agent systems
* Multi-agent architecture
* Vector databases
* Complex RAG pipelines
* Autonomous long-running agents
* Full mobile application
* Voice assistant
* WhatsApp integration
* Full email automation
* Full calendar automation
* Browser automation
* Multiple LLMs running simultaneously in production

Multiple local models **may** be run during the evaluation/stress-testing phase.

These may become useful later, but they are not MVP requirements.

---

## 17. Development Philosophy

### Build First. Formalize Where Necessary.

The project should prioritize working software over excessive planning.

Architecture should be documented when it becomes important, but documentation must not become a substitute for implementation.

### Keep Components Replaceable.

The assistant should avoid tightly coupling itself to:

* One LLM
* One inference runtime
* One database interface
* One notification provider
* One cloud provider

### Keep the Agent Controlled.

The LLM proposes actions.

The application decides whether those actions are:

1. Valid
2. Authorized
3. Safe to execute

### Prefer Simple Systems.

A simple system that works is preferable to a sophisticated system that has not demonstrated a need to exist.

### Do Not Compromise the Tool Boundary.

Even during testing, the LLM should communicate through the same validation and permission boundary used by production actions.

Test providers and mock tools may be used, but bypassing the security boundary should not become the normal development architecture.

---

## 18. Project Documentation

The project documentation will initially use:

```text
/docs
    PROJECT.md
    ARCHITECTURE.md
    REQUIREMENTS.md
    DECISIONS.md
    TODO.md
    CURRENT_TASK.md
```

### Documentation Responsibilities

* **PROJECT.md**: What the project is, why it exists, its major principles, and current direction.
* **ARCHITECTURE.md**: How the system works technically.
* **REQUIREMENTS.md**: What the system must do.
* **DECISIONS.md**: Important architectural decisions and their reasoning.
* **TODO.md**: Known work that needs to be completed.
* **CURRENT_TASK.md**: The single source of truth for the task currently being implemented.

---

## 19. Current Status

### Phase

**Architecture / Initial Planning**

### Current Focus

Establish the project foundation and implement the smallest functional version of the local-agent + cloud-scheduler architecture.

### Immediate Next Steps

1. Create the repository structure.
2. Create the project documentation.
3. Define the initial API contracts.
4. Define the Supabase schema.
5. Set up the local agent.
6. Implement the LLM provider abstraction.
7. Set up the local model runtime.
8. Define the model stress-test suite.
9. Evaluate candidate local models.
10. Select the initial production model based on measured results.
11. Implement the tool interface.
12. Implement the reminder tool.
13. Implement cloud reminder storage.
14. Implement the scheduler.
15. Implement notification delivery.
16. Demonstrate an end-to-end reminder.

---

## 20. Success Criteria

The MVP is successful when:

* The user can communicate naturally with the assistant.
* A suitable local LLM can interpret the request.
* The agent can produce structured tool calls.
* Tool calls are validated before execution.
* Permissions are enforced.
* A reminder can be created.
* The reminder is persisted in Supabase.
* The local AI can be shut down.
* The cloud service continues operating.
* The reminder is delivered at the requested time.
* The system remains understandable and maintainable.
* The local/cloud boundary remains intact.
* The local LLM can be replaced without rewriting the core agent.
* Candidate models can be evaluated using the same test suite.

---

## 21. Guiding Principle

> **Build an assistant, not a chatbot.**

The LLM is only one component.

The actual product is the combination of:

```text
Intelligence
    +
Memory
    +
Tools
    +
Permissions
    +
Persistence
    +
Automation
```

The goal is to create a system that can **understand, remember, act, and follow through** — while keeping the user in control.
