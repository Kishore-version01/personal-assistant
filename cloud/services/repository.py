from abc import ABC, abstractmethod
from datetime import datetime, timezone
from uuid import UUID, uuid4
import logging

from shared.enums.reminder import ReminderStatus
from shared.schemas.reminder import ReminderCreate, ReminderResponse, ReminderUpdate
from cloud.config.settings import cloud_settings

logger = logging.getLogger(__name__)


class ReminderRepository(ABC):
    """Abstract interface for reminder persistence."""

    @abstractmethod
    async def create(self, reminder: ReminderCreate) -> ReminderResponse:
        """Create and persist a new reminder."""
        ...

    @abstractmethod
    async def get_by_id(self, reminder_id: str) -> ReminderResponse | None:
        """Retrieve a reminder by its ID."""
        ...

    @abstractmethod
    async def list_reminders(self, status: ReminderStatus | None = None) -> list[ReminderResponse]:
        """List reminders, optionally filtered by status."""
        ...

    @abstractmethod
    async def get_due_reminders(self, cutoff_time: datetime) -> list[ReminderResponse]:
        """Fetch all pending reminders scheduled at or before cutoff_time."""
        ...

    @abstractmethod
    async def update(self, reminder_id: str, update_data: ReminderUpdate) -> ReminderResponse | None:
        """Update a reminder's status or trigger time."""
        ...


class InMemoryReminderRepository(ReminderRepository):
    """In-memory reminder repository for offline development, mocking, and automated tests."""

    def __init__(self):
        self._reminders: dict[str, ReminderResponse] = {}

    async def create(self, reminder: ReminderCreate) -> ReminderResponse:
        record_id = str(uuid4())
        created_at = datetime.now(timezone.utc)
        record = ReminderResponse(
            id=record_id,
            title=reminder.title,
            scheduled_at=reminder.scheduled_at,
            status=ReminderStatus.PENDING,
            created_at=created_at,
            recipient=reminder.recipient,
        )
        self._reminders[record_id] = record
        return record

    async def get_by_id(self, reminder_id: str) -> ReminderResponse | None:
        return self._reminders.get(reminder_id)

    async def list_reminders(self, status: ReminderStatus | None = None) -> list[ReminderResponse]:
        items = list(self._reminders.values())
        if status is not None:
            items = [r for r in items if r.status == status]
        return sorted(items, key=lambda r: r.scheduled_at)

    async def get_due_reminders(self, cutoff_time: datetime) -> list[ReminderResponse]:
        due = []
        for r in self._reminders.values():
            if r.status == ReminderStatus.PENDING and r.scheduled_at <= cutoff_time:
                due.append(r)
        return sorted(due, key=lambda r: r.scheduled_at)

    async def update(self, reminder_id: str, update_data: ReminderUpdate) -> ReminderResponse | None:
        record = self._reminders.get(reminder_id)
        if not record:
            return None

        updated_dict = record.model_dump()
        if update_data.status is not None:
            updated_dict["status"] = update_data.status
        if update_data.scheduled_at is not None:
            updated_dict["scheduled_at"] = update_data.scheduled_at

        updated_record = ReminderResponse(**updated_dict)
        self._reminders[reminder_id] = updated_record
        return updated_record


class SupabaseReminderRepository(ReminderRepository):
    """Supabase PostgreSQL reminder repository."""

    def __init__(self, supabase_client):
        self.client = supabase_client

    async def create(self, reminder: ReminderCreate) -> ReminderResponse:
        payload = {
            "title": reminder.title,
            "scheduled_at": reminder.scheduled_at.isoformat(),
            "status": ReminderStatus.PENDING.value,
            "recipient": reminder.recipient,
        }
        res = self.client.table("reminders").insert(payload).execute()
        if not res.data:
            raise RuntimeError(f"Failed to insert reminder into Supabase: {res}")
        row = res.data[0]
        return ReminderResponse(
            id=str(row["id"]),
            title=row["title"],
            scheduled_at=datetime.fromisoformat(row["scheduled_at"]),
            status=ReminderStatus(row["status"]),
            created_at=datetime.fromisoformat(row["created_at"]),
            recipient=row.get("recipient"),
        )

    async def get_by_id(self, reminder_id: str) -> ReminderResponse | None:
        res = self.client.table("reminders").select("*").eq("id", reminder_id).execute()
        if not res.data:
            return None
        row = res.data[0]
        return ReminderResponse(
            id=str(row["id"]),
            title=row["title"],
            scheduled_at=datetime.fromisoformat(row["scheduled_at"]),
            status=ReminderStatus(row["status"]),
            created_at=datetime.fromisoformat(row["created_at"]),
            recipient=row.get("recipient"),
        )

    async def list_reminders(self, status: ReminderStatus | None = None) -> list[ReminderResponse]:
        query = self.client.table("reminders").select("*").order("scheduled_at", desc=False)
        if status is not None:
            query = query.eq("status", status.value)
        res = query.execute()
        return [
            ReminderResponse(
                id=str(row["id"]),
                title=row["title"],
                scheduled_at=datetime.fromisoformat(row["scheduled_at"]),
                status=ReminderStatus(row["status"]),
                created_at=datetime.fromisoformat(row["created_at"]),
                recipient=row.get("recipient"),
            )
            for row in (res.data or [])
        ]

    async def get_due_reminders(self, cutoff_time: datetime) -> list[ReminderResponse]:
        res = (
            self.client.table("reminders")
            .select("*")
            .eq("status", ReminderStatus.PENDING.value)
            .lte("scheduled_at", cutoff_time.isoformat())
            .order("scheduled_at", desc=False)
            .execute()
        )
        return [
            ReminderResponse(
                id=str(row["id"]),
                title=row["title"],
                scheduled_at=datetime.fromisoformat(row["scheduled_at"]),
                status=ReminderStatus(row["status"]),
                created_at=datetime.fromisoformat(row["created_at"]),
                recipient=row.get("recipient"),
            )
            for row in (res.data or [])
        ]

    async def update(self, reminder_id: str, update_data: ReminderUpdate) -> ReminderResponse | None:
        patch = {}
        if update_data.status is not None:
            patch["status"] = update_data.status.value
        if update_data.scheduled_at is not None:
            patch["scheduled_at"] = update_data.scheduled_at.isoformat()

        if not patch:
            return await self.get_by_id(reminder_id)

        res = self.client.table("reminders").update(patch).eq("id", reminder_id).execute()
        if not res.data:
            return None
        row = res.data[0]
        return ReminderResponse(
            id=str(row["id"]),
            title=row["title"],
            scheduled_at=datetime.fromisoformat(row["scheduled_at"]),
            status=ReminderStatus(row["status"]),
            created_at=datetime.fromisoformat(row["created_at"]),
            recipient=row.get("recipient"),
        )


_global_repository: ReminderRepository | None = None


def get_reminder_repository() -> ReminderRepository:
    """Factory returning the configured reminder repository."""
    global _global_repository
    if _global_repository is not None:
        return _global_repository

    if cloud_settings.is_supabase_configured:
        try:
            from cloud.db.supabase_client import create_supabase_client
            key = cloud_settings.SUPABASE_SERVICE_ROLE_KEY or cloud_settings.SUPABASE_KEY
            client = create_supabase_client(cloud_settings.SUPABASE_URL, key)
            logger.info("Initialized SupabaseReminderRepository with live Supabase client.")
            _global_repository = SupabaseReminderRepository(client)
            return _global_repository
        except Exception as e:
            logger.warning(f"Could not connect to Supabase: {e}. Falling back to InMemoryReminderRepository.")

    logger.info("Using InMemoryReminderRepository (offline/dev fallback).")
    _global_repository = InMemoryReminderRepository()
    return _global_repository
