from datetime import datetime, timezone, timedelta
import pytest
import httpx
from httpx import ASGITransport

from agent.runtime.agent import AgentRuntime
from agent.tools.base import ToolRegistry
from agent.tools.reminder import CreateReminderTool
from agent.llm.provider import MockLLMProvider
from cloud.api.app import app
from cloud.scheduler.worker import ReminderSchedulerWorker
from cloud.services.notification import NotificationHandler, NotificationDispatcher
from cloud.services.repository import InMemoryReminderRepository
import cloud.services.repository as repo_module
from shared.enums.reminder import ReminderStatus
from shared.schemas.tool import ToolCallRequest, ToolResult


class CapturingNotificationHandler(NotificationHandler):
    def __init__(self):
        self.delivered: list[str] = []

    async def send(self, reminder) -> bool:
        self.delivered.append(reminder.title)
        return True


@pytest.mark.asyncio
async def test_milestone1_end_to_end_reminder_flow():
    """
    Demonstrates the complete Milestone 1 user journey:
    1. User request -> Agent Runtime
    2. LLM proposes create_reminder tool call
    3. Tool validated and executed against Cloud API
    4. Local Agent receives confirmation and completes
    5. Cloud Scheduler independently fires notification when due
    """
    # 1. Setup Cloud Service with In-Memory Repository
    shared_repo = InMemoryReminderRepository()
    repo_module._global_repository = shared_repo

    captured_notifications = CapturingNotificationHandler()
    dispatcher = NotificationDispatcher(handlers=[captured_notifications])
    scheduler = ReminderSchedulerWorker(repository=shared_repo, dispatcher=dispatcher, poll_interval=0.1)

    # 2. Setup Local Agent talking to Cloud API via in-process ASGI client
    transport = ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as test_http_client:
        tool = CreateReminderTool(cloud_api_url="http://test", http_client=test_http_client)
        registry = ToolRegistry()
        registry.register(tool)

        # Target time: 10 seconds into the future
        target_time = datetime.now(timezone.utc) + timedelta(seconds=10)

        # Mock LLM simulates interpreting: "Remind me to study algorithms tomorrow at 7 PM"
        mock_tool_call = ToolCallRequest(
            tool="create_reminder",
            arguments={
                "title": "Study algorithms",
                "scheduled_at": target_time.isoformat(),
            },
        )
        mock_llm = MockLLMProvider(predefined_tool_call=mock_tool_call)

        agent = AgentRuntime(llm_provider=mock_llm, tool_registry=registry, enable_router=False)

        # 3. User makes request
        user_prompt = "Remind me to study algorithms tomorrow at 7 PM"
        response = await agent.process_user_input(user_prompt)

        # 4. Verify Local Agent output and termination
        assert "Got it. I've scheduled a reminder to 'Study algorithms'" in response

        # 5. Verify reminder persisted in Cloud repository with status 'pending'
        reminders = await shared_repo.list_reminders()
        assert len(reminders) == 1
        stored_reminder = reminders[0]
        assert stored_reminder.title == "Study algorithms"
        assert stored_reminder.status == ReminderStatus.PENDING

        # 6. Verify Local Agent is now offline/terminated.
        # Cloud Scheduler checks before due time -> no notification yet
        await scheduler.check_due_reminders()
        assert len(captured_notifications.delivered) == 0

        # 7. Fast forward time: reminder is now due
        # Scheduler checks due reminders independently of local agent
        await scheduler.repository.update(
            stored_reminder.id,
            # simulate time passing by setting scheduled_at to past
            update_data=type("Args", (), {"status": None, "scheduled_at": datetime.now(timezone.utc) - timedelta(seconds=1)})(),
        )
        await scheduler.check_due_reminders()

        # 8. Notification delivered by Cloud Service
        assert len(captured_notifications.delivered) == 1
        assert captured_notifications.delivered[0] == "Study algorithms"

        # 9. Status updated to COMPLETED in database
        final_state = await shared_repo.get_by_id(stored_reminder.id)
        assert final_state.status == ReminderStatus.COMPLETED


@pytest.mark.asyncio
async def test_phase1_deterministic_and_escalation_flow():
    """
    Demonstrates Phase 1 Router integration into AgentRuntime:
    1. Deterministic reminder -> executes directly in Python (< 1ms, zero LLM calls)
    2. Complex planning -> escalates cleanly to AI model
    3. Ambiguous / empty input -> asks for clarification immediately without LLM calls
    """
    shared_repo = InMemoryReminderRepository()
    repo_module._global_repository = shared_repo

    transport = ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as test_http_client:
        tool = CreateReminderTool(cloud_api_url="http://test", http_client=test_http_client)
        registry = ToolRegistry()
        registry.register(tool)

        mock_llm = MockLLMProvider(predefined_response="AI plan proposal")
        agent = AgentRuntime(llm_provider=mock_llm, tool_registry=registry, enable_router=True)

        ref_time = datetime(2026, 10, 8, 12, 0, 0, tzinfo=timezone.utc)

        # 1. Deterministic command: Zero LLM calls
        user_prompt = "Remind me to study algorithms tomorrow at 7 PM"
        res_deterministic = await agent.process_user_input(user_prompt, current_time=ref_time)
        assert "Got it. I've scheduled a reminder to 'study algorithms'" in res_deterministic
        assert len(mock_llm.recorded_calls) == 0  # Zero LLM provider calls!

        reminders = await shared_repo.list_reminders()
        assert len(reminders) == 1
        assert reminders[0].title == "study algorithms"
        assert reminders[0].status == ReminderStatus.PENDING

        # 2. Complex planning: Escalates to AI
        plan_prompt = "Plan my week around classes and gym"
        res_plan = await agent.process_user_input(plan_prompt, current_time=ref_time)
        assert res_plan == "AI plan proposal"
        assert len(mock_llm.recorded_calls) == 1  # Escalated to LLM!

        # 3. Ambiguous input: Asks for clarification immediately (zero LLM calls)
        ambiguous_prompt = "Do something sometime"
        res_ambiguous = await agent.process_user_input(ambiguous_prompt, current_time=ref_time)
        assert "clarify" in res_ambiguous.lower()
        assert len(mock_llm.recorded_calls) == 1  # Still 1, zero LLM calls for clarification!

        # 4. Empty / whitespace input: Asks for clarification immediately
        res_empty = await agent.process_user_input("   ", current_time=ref_time)
        assert "clarify" in res_empty.lower()
        assert len(mock_llm.recorded_calls) == 1  # Still 1!
