from datetime import datetime, timezone, timedelta
import pytest

from cloud.services.repository import InMemoryReminderRepository
from shared.enums.reminder import ReminderStatus
from shared.schemas.reminder import ReminderCreate, ReminderUpdate


@pytest.mark.asyncio
async def test_in_memory_repository_crud():
    repo = InMemoryReminderRepository()
    now = datetime.now(timezone.utc)
    future = now + timedelta(hours=1)

    # 1. Create reminder
    created = await repo.create(
        ReminderCreate(title="Test algorithms study", scheduled_at=future, recipient="user-1")
    )
    assert created.id is not None
    assert created.title == "Test algorithms study"
    assert created.status == ReminderStatus.PENDING

    # 2. Get by ID
    fetched = await repo.get_by_id(created.id)
    assert fetched is not None
    assert fetched.title == created.title

    # 3. List
    all_reminders = await repo.list_reminders()
    assert len(all_reminders) == 1

    # 4. Due reminders check (future should NOT be due now)
    due_now = await repo.get_due_reminders(cutoff_time=now)
    assert len(due_now) == 0

    # 5. Due reminders check (cutoff in future SHOULD be due)
    due_future = await repo.get_due_reminders(cutoff_time=future + timedelta(minutes=1))
    assert len(due_future) == 1

    # 6. Update status
    updated = await repo.update(created.id, ReminderUpdate(status=ReminderStatus.COMPLETED))
    assert updated is not None
    assert updated.status == ReminderStatus.COMPLETED

    # 7. Completed items are no longer returned in get_due_reminders
    due_after_complete = await repo.get_due_reminders(cutoff_time=future + timedelta(minutes=1))
    assert len(due_after_complete) == 0
