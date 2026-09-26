from datetime import datetime, timezone, timedelta
import pytest

from cloud.scheduler.worker import ReminderSchedulerWorker
from cloud.services.repository import InMemoryReminderRepository
from cloud.services.notification import NotificationHandler, NotificationDispatcher
from shared.enums.reminder import ReminderStatus
from shared.schemas.reminder import ReminderCreate, ReminderResponse


class MockNotificationHandler(NotificationHandler):
    def __init__(self):
        self.dispatched_reminders: list[ReminderResponse] = []

    async def send(self, reminder: ReminderResponse) -> bool:
        self.dispatched_reminders.append(reminder)
        return True


@pytest.mark.asyncio
async def test_scheduler_worker_processes_due_reminders():
    repo = InMemoryReminderRepository()
    test_handler = MockNotificationHandler()
    dispatcher = NotificationDispatcher(handlers=[test_handler])
    worker = ReminderSchedulerWorker(repository=repo, dispatcher=dispatcher, poll_interval=1.0)

    past = datetime.now(timezone.utc) - timedelta(minutes=5)
    future = datetime.now(timezone.utc) + timedelta(hours=2)

    # 1. Insert one overdue reminder and one future reminder
    due_reminder = await repo.create(ReminderCreate(title="Due study task", scheduled_at=past))
    future_reminder = await repo.create(ReminderCreate(title="Future task", scheduled_at=future))

    # 2. Trigger check_due_reminders
    await worker.check_due_reminders()

    # 3. Assert notification delivered only for the due reminder
    assert len(test_handler.dispatched_reminders) == 1
    assert test_handler.dispatched_reminders[0].id == due_reminder.id

    # 4. Assert due reminder marked COMPLETED
    updated_due = await repo.get_by_id(due_reminder.id)
    assert updated_due.status == ReminderStatus.COMPLETED

    # 5. Assert future reminder remains PENDING
    updated_future = await repo.get_by_id(future_reminder.id)
    assert updated_future.status == ReminderStatus.PENDING
