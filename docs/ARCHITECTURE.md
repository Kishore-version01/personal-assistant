# Architecture Specification

## 1. System Overview

The Personal AI Assistant adheres strictly to the core principle:
> **Local AI for intelligence. Cloud services for persistence and availability.**

The system is partitioned into two physically distinct environments:

1. **Local Agent Runtime (`agent/`)**: Executes on-demand on the user's workstation. Houses the LLM provider interface, context manager, prompt builder, tool parser, validator, and permission enforcer. Shuts down when idle.
2. **Cloud Service (`cloud/`)**: Always-on lightweight backend deployable to Railway. Connects to Supabase PostgreSQL, manages scheduled tasks/reminders, runs background workers, and delivers notifications.
3. **Shared Contracts (`shared/`)**: Pure Pydantic models, enums, and API signatures that define boundaries between the two environments without leaking runtime dependencies.

```mermaid
flowchart TD
    subgraph UserInteraction ["User Interaction Layer"]
        CLI["CLI Client / Frontend UI"]
    end

    subgraph LocalAgent ["Local Environment (On-Demand)"]
        CLI --> AgentRuntime["Agent Runtime Loop"]
        AgentRuntime --> LLMProvider["LLMProvider (Ollama / Local Runtime)"]
        LLMProvider --> AgentRuntime
        AgentRuntime --> ToolEngine["Tool Engine (Validation & Permissions)"]
        ToolEngine --> LocalTools["Local Tools"]
        ToolEngine --> CloudTools["Cloud-Interfacing Tools (e.g., CreateReminderTool)"]
    end

    subgraph CloudService ["Cloud Environment (Always-On / Railway)"]
        CloudTools -- "HTTPS / JSON" --> CloudAPI["FastAPI REST API"]
        CloudAPI --> SupabaseService["Supabase Data Service"]
        Scheduler["Background Scheduler Worker"] -- "Poll / Due Reminders" --> SupabaseService
        Scheduler -- "Trigger" --> NotificationService["Notification Dispatcher"]
    end

    subgraph DataStore ["Cloud Persistence"]
        SupabaseService <--> SupabaseDB[(Supabase PostgreSQL)]
    end
```

---

## 2. Local Agent Architecture

### 2.1 The Agent Loop

The agent loop executes strictly in steps:
1. **Input Reception**: Receives user query and current temporal context (current time, timezone).
2. **Context Assembly**: Gathers relevant system prompts, tool definitions in JSON schema format, and short-term conversation context.
3. **LLM Inference**: Calls `LLMProvider.generate_structured(...)` or `LLMProvider.generate(...)`.
4. **Tool Call Extraction & Validation**:
   - The LLM proposes an action (e.g. `{"tool": "create_reminder", "arguments": {...}}`).
   - The Tool Engine parses arguments against the tool's Pydantic parameter schema.
5. **Permission & Confirmation Check**:
   - Compares required permission level against configured tool permissions (`READ`, `SUGGEST`, `PREPARE`, `EXECUTE`).
   - If `PREPARE` or confirmation required: registers a pending action and prompts user for approval.
   - If `EXECUTE`: executes tool immediately.
6. **Tool Execution & Result Handling**:
   - Tool completes and returns a structured result.
   - The result is optionally fed back to the LLM for a natural-language conversational response, or directly presented to the user.
7. **Process Termination**: Once complete, the local agent finishes its process.

### 2.2 LLM Provider Abstraction

The LLM is accessed solely through an abstract interface:

```python
class LLMProvider(ABC):
    @abstractmethod
    async def generate(self, messages: list[dict], system_prompt: str | None = None) -> str:
        ...

    @abstractmethod
    async def generate_tool_call(
        self,
        messages: list[dict],
        tools: list[dict],
        system_prompt: str | None = None
    ) -> ToolCallRequest | str:
        ...
```

Implementations:
- `OllamaProvider`: Communicates with the local Ollama instance (`http://localhost:11434`).
- `MockLLMProvider`: Deterministic provider for automated testing and CI.
- `LlamaCppProvider`: Direct local runtime binding (future option).

### 2.3 Tool Definition & Execution Engine

Each tool inherits from a base `Tool` contract:

```python
class Tool(ABC):
    name: str
    description: str
    parameters_schema: type[BaseModel]
    required_permission: PermissionLevel

    @abstractmethod
    async def execute(self, arguments: BaseModel) -> ToolResult:
        ...
```

The LLM never directly talks to the database, network, or OS. Only the verified application tool executes the authorized operation.

---

## 3. Cloud Architecture

### 3.1 Cloud API (`cloud/api`)
Built on FastAPI. Provides clean, authenticated REST endpoints:
- `POST /api/v1/reminders`: Create a reminder.
- `GET /api/v1/reminders`: List reminders (filterable by status: `pending`, `completed`, `cancelled`).
- `PATCH /api/v1/reminders/{id}`: Update reminder status or payload.
- `GET /api/v1/health`: Cloud service health check.

### 3.2 Supabase Persistence (`cloud/services`)
Supabase is the primary authoritative persistent store.
Database tables:
- `reminders`: Stores title, scheduled timestamp, status, recipient, metadata.
- `memories`: Stores persistent user preferences and knowledge (future phase).
- `pending_actions`: Stores actions requiring cross-device approval (future phase).

### 3.3 Scheduler & Notification Service (`cloud/scheduler`)
- Uses an asynchronous scheduler loop (APScheduler / asyncio worker).
- Periodically queries Supabase for `status = 'pending' AND scheduled_at <= NOW()`.
- Dispatches notification to the designated delivery handler (e.g. logging/console initially, extensible to push/webhooks).
- Marks reminder `status = 'completed'` in Supabase.

---

## 4. Permission Model & Action Confirmation

Permissions follow a hierarchy:
`READ` -> `SUGGEST` -> `PREPARE` -> `EXECUTE`

| Level | Capability | User Interaction |
| :--- | :--- | :--- |
| `READ` | Retrieve data/information (read-only) | Automatic |
| `SUGGEST` | Suggest an idea or action | Text only, no execution |
| `PREPARE` | Stage an action as a pending action | User confirmation required |
| `EXECUTE` | Perform authorized operation directly | Automatic for whitelisted tools |

---

## 5. Security & Isolation Principles

1. **Least Privilege by Default**: New tools default to `PREPARE` or require confirmation unless explicitly flagged for direct `EXECUTE`.
2. **Zero Direct Access for LLM**: Prompt injections cannot execute unauthorized shell commands or DB queries because no code execution capabilities are given to the model.
3. **Decoupled Deployment**: The `cloud/` service has no dependency on local model libraries or Ollama. The `agent/` service requires no cloud secret keys other than the Cloud API endpoint.
