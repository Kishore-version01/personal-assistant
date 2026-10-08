# AI Routing Specification

The assistant must NOT send every user request to an AI model.

Before invoking an AI model, the system should determine whether the request can be handled reliably by deterministic application code.

The core principle is:

> **Use deterministic code whenever the request can be resolved through rules, database operations, calculations, or predefined logic. Use AI only when interpretation, reasoning, planning, or ambiguity requires it.**

---

## 1. Requests That Should NOT Require an AI Model

These should be handled directly by application code.

### Time and Date
* Current date/time
* Date arithmetic
* Time arithmetic
* Timezone conversion
* Duration calculation
* Countdown calculation
* Day-of-week calculation
* Week/month/year boundaries
* "Tomorrow", "next week", etc. when unambiguous
* Checking whether a date/time has passed

### Reminders
* Create reminder
* Delete reminder
* Edit reminder
* List reminders
* Complete/dismiss reminder
* Snooze reminder
* Recurring reminders
* Reminder status
* Reminder due-time calculation
* Reminder notification timing

Examples:
```text
"Remind me at 7 PM."
"Remind me tomorrow at 8."
"Remind me every Monday at 7."
"Delete my 7 PM reminder."
"Show my reminders."
```
These should use deterministic handlers whenever the request can be parsed unambiguously.

---

### Tasks
* Create task
* Edit task
* Delete task
* Complete task
* Reopen task
* List tasks
* Filter tasks
* Sort tasks
* Search structured task data
* Calculate task completion percentage
* Calculate remaining tasks
* Calculate overdue tasks

Examples:
```text
"Add Maths assignment."
"Mark Maths assignment complete."
"Show unfinished tasks."
"Show tasks due this week."
```

---

### Calendar / Schedule Operations
* Create event
* Delete event
* Modify event
* List events
* Find available time
* Detect overlapping events
* Calculate event duration
* Calculate gaps between events
* Detect double-booking
* Determine whether a proposed schedule is valid
* Determine whether a schedule is feasible
* Calculate notification times

Examples:
```text
"What's on my calendar tomorrow?"
"Do I have anything at 5 PM?"
"Am I free between 6 and 8?"
"Does this schedule have conflicts?"
```

---

### Mathematical / Numerical Operations
* Arithmetic
* Percentages
* Ratios
* Averages
* Totals
* Differences
* Unit conversions
* Duration calculations
* Statistics
* Progress calculations
* Workload calculations
* Time allocation
* Required completion rate

The system should use normal mathematical code rather than asking an AI model to calculate these values.

---

### Schedule Validation
The application should deterministically validate schedules for:
* Time conflicts
* Overlapping events
* Invalid durations
* Events outside allowed availability
* Insufficient required breaks
* Impossible time constraints
* Invalid recurrence rules
* Missing required fields
* Duplicate events
* Invalid timestamps

AI-generated schedules must also pass these checks before being accepted.

---

### Schedule / Constraint Mathematics
The application can perform deterministic calculations for:
* Available time
* Occupied time
* Free time
* Required time
* Remaining time
* Workload distribution
* Deadline feasibility
* Priority-weighted allocation
* Schedule scoring
* Constraint satisfaction
* Basic schedule optimization

The AI may provide the user's goals or preferences, but the deterministic layer should perform the actual calculations where possible.

---

### Notifications
* Calculate when a notification should fire
* Schedule notification
* Cancel notification
* Retry notification
* Determine whether an event is due
* Determine whether an event is overdue
* Update notification status

---

### Database Operations
Direct structured operations should not require AI:
* Create record
* Read record
* Update record
* Delete record
* Filter records
* Sort records
* Aggregate records
* Search structured fields
* Check existence
* Check status
* Retrieve user settings

The database layer should never require an LLM simply to perform a database operation.

---

### User Settings
* Change timezone
* Change notification preferences
* Enable/disable notifications
* Change reminder defaults
* Change scheduling preferences
* Retrieve settings
* Update structured preferences

---

## 2. Requests That SHOULD Be Sent to an AI Model

The AI model should be used when the request requires interpretation, reasoning, planning, or understanding ambiguous natural language.

### Complex Natural-Language Understanding
Examples:
```text
"Can you remind me about that thing I mentioned earlier?"
"Put something in my schedule after physics but don't make it too late."
```
If deterministic parsing cannot confidently resolve the request, escalate to AI.

---

### Complex Schedule Planning
Examples:
```text
"Plan my week around my classes."

"Fit two hours of Maths, one hour of exercise,
and my assignments into my available time."

"Reorganize my week so I have Friday evening free."

"Build me a study schedule that prioritizes Maths
but doesn't interfere with my classes."
```
The AI should interpret the user's goals and constraints and produce a structured schedule proposal.
The deterministic scheduling/validation layer must then verify the proposal.

---

### Planning and Reasoning
Use AI for requests such as:
* "How should I organize this?"
* "What should I prioritize?"
* "Help me plan this."
* "What's the best way to structure my week?"
* "How can I fit these things together?"
* "What should I change about my schedule?"

The AI provides reasoning or a proposal.
Application code remains responsible for validation and execution.

---

### Ambiguous Requests
If the system cannot confidently determine:
* Intent
* Target object
* Time
* Constraints
* Desired action
* Relevant context
then the request may be escalated to AI.
The system should prefer asking for clarification over making unsafe assumptions.

---

### Unstructured User Input
AI can convert unstructured text into structured information.
Example:
```text
"I've got Maths on Monday and Wednesday,
physics Tuesday morning, and I really need
to spend more time on programming."
```
The AI can extract:
```json
{
  "constraints": [...],
  "priorities": [...],
  "schedule_information": [...]
}
```
The application then validates and stores the structured information.

---

### Natural-Language Memory
AI may be used when the user asks something requiring semantic interpretation of memory.
Examples:
```text
"What did I say about my study goals?"
"What were we discussing about my project?"
"What do I usually prefer when scheduling things?"
```
The system should retrieve relevant memory/data first and provide it to the AI rather than blindly sending the entire memory database.

---

### Explanations and Conversational Reasoning
Use AI for:
* Explaining why something is recommended
* Explaining schedule trade-offs
* Summarizing complex information
* Answering open-ended questions
* Conversational responses
* Reasoning about user-provided information

---

## 3. Hybrid Requests

Some requests should use BOTH AI and deterministic code.
The AI should interpret the request, while deterministic code performs calculations, validation, and execution.

### Example: Complex Schedule
```text
User
 ↓
AI
 ↓
Extract goals + constraints
 ↓
Deterministic scheduling engine
 ↓
Generate/score valid candidates
 ↓
AI interprets or presents options
 ↓
User approval
 ↓
Application executes
 ↓
Supabase
```

### Example
User:
```text
"I need to study Maths for 8 hours this week,
prefer evenings, don't want to study after 10 PM,
and want Friday evening free."
```

AI determines:
```text
Goal:
8 hours Maths

Preferences:
Evening

Constraint:
No study after 22:00

Constraint:
Friday evening unavailable
```

The deterministic system then determines whether and where those 8 hours can fit.

---

## 4. Routing Priority

The router should follow this order:

```text
1. Can deterministic code handle it?
          │
         YES
          ↓
   Handle with code

          │ NO
          ▼

2. Can structured parsing resolve it?
          │
         YES
          ↓
   Use deterministic parser

          │ NO
          ▼

3. Does it require interpretation,
   reasoning, planning or ambiguity handling?
          │
         YES
          ↓
      Use AI model

          │
          ▼
4. Validate AI output
          │
          ▼
5. Ask for approval if required
          │
          ▼
6. Execute through application code
```

The AI should therefore be treated as an **escalation layer**, not the default processing layer.

---

## 5. Important Rule

Never use an AI model merely because the user used natural language.

Natural language does not automatically mean AI is required.

For example:
```text
"Remind me tomorrow at 7."
```
is natural language, but it can still be handled by deterministic code if the parser can reliably extract:
```text
action = CREATE_REMINDER
date = tomorrow
time = 19:00
```

AI should only be used when deterministic handling is insufficient or unreliable.

---

## 6. AI Output Boundary

Whenever AI is used to perform an action, it must produce structured output:
```json
{
  "intent": "CREATE_SCHEDULE",
  "parameters": {
    "duration": 120,
    "preferred_time": "evening"
  }
}
```

The application must then:
1. Validate the schema.
2. Validate business rules.
3. Check permissions.
4. Check schedule conflicts.
5. Request user approval when required.
6. Execute the operation through application code.

The AI must never directly access the database, filesystem, notification system, or external services.

---

## 7. Guiding Principle

The system should minimize AI usage without reducing usability.

Use:
* **Code for certainty.**
* **Mathematics for calculations.**
* **Database operations for data.**
* **Rules for validation.**
* **Optimization algorithms for solvable constraints.**
* **AI for interpretation, reasoning, planning, and ambiguity.**
