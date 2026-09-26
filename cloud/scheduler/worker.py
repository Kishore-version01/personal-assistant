import asyncio
from datetime import datetime, timezone
import logging
from apscheduler.schedulers.asyncio import AsyncIOScheduler

from cloud.services.repository import ReminderRepository, get_reminder_repository
from cloud.services.notification import NotificationDispatcher, default_dispatcher
from cloud.config.settings import cloud_settings
from shared.enums.reminder import ReminderStatus
from shared.schemas.reminder import ReminderUpdate

logger = logging.getLogger("cloud.scheduler")


class ReminderSchedulerWorker:
    """Always-on scheduler worker that polls due reminders and triggers notifications."""

    def __init__(
        self,
        repository: ReminderRepository | None = None,
        dispatcher: NotificationDispatcher | None = None,
        poll_interval: float | None = None,
    ):
        self.repository = repository or get_reminder_repository()
        self.dispatcher = dispatcher or default_dispatcher
        self.poll_interval = poll_interval or cloud_settings.SCHEDULER_POLL_INTERVAL_SECONDS
        self._scheduler = AsyncIOScheduler()
        self._is_running = False

    async def check_due_reminders(self):
        """Poll repository for due reminders, notify user, and mark completed."""
        now = datetime.now(timezone.utc)
        try:
            due_reminders = await self.repository.get_due_reminders(cutoff_time=now)
            if due_reminders:
                logger.info(f"Found {len(due_reminders)} due reminder(s) to process.")

            for reminder in due_reminders:
                logger.info(f"Triggering due reminder: '{reminder.title}' (ID: {reminder.id})")
                delivered = await self.dispatcher.dispatch(reminder)
                if delivered:
                    await self.repository.update(
                        reminder.id,
                        ReminderUpdate(status=ReminderStatus.COMPLETED)
                    )
                    logger.info(f"Marked reminder {reminder.id} as COMPLETED.")
                else:
                    logger.warning(f"Notification dispatch failed for reminder {reminder.id}.")
        except Exception as e:
            logger.error(f"Error checking due reminders: {e}", exc_info=True)

    def start(self):
        """Start the scheduler worker."""
        if self._is_running:
            return
        self._scheduler.add_job(
            self.check_due_reminders,
            "interval",
            seconds=self.poll_interval,
            id="poll_due_reminders",
            replace_existing=True,
        )
        self._scheduler.start()
        self._is_running = True
        logger.info(f"ReminderSchedulerWorker started (polling every {self.poll_interval}s).")

    def stop(self):
        """Stop the scheduler worker."""
        if not self._is_running:
            return
        self._scheduler.shutdown(wait=False)
        self._is_running = False
        logger.info("ReminderSchedulerWorker stopped.")


_scheduler_instance: ReminderSchedulerWorker | None = None


def get_scheduler_worker() -> ReminderSchedulerWorker:
    global _scheduler_instance
    if _scheduler_instance is None:
        _scheduler_instance = ReminderSchedulerWorker()
    return _scheduler_instance
