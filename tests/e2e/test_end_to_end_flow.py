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

        agent = AgentRuntime(llm_provider=mock_llm, tool_registry=registry)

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
