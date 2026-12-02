import asyncio
from datetime import datetime, timezone
import logging
from typing import Any
from apscheduler.schedulers.asyncio import AsyncIOScheduler

from cloud.db.base import SessionRepository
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
                logger.info("Triggering due reminder: id=%s", reminder.id)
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
            logger.error("Error checking due reminders: exception_type=%s", type(e).__name__)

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
        self._scheduler = AsyncIOScheduler()
        logger.info("ReminderSchedulerWorker stopped.")



_scheduler_instance: ReminderSchedulerWorker | None = None


def get_scheduler_worker() -> ReminderSchedulerWorker:
    global _scheduler_instance
    if _scheduler_instance is None:
        _scheduler_instance = ReminderSchedulerWorker()
    return _scheduler_instance


class SessionSchedulerWorker:
    """Always-on scheduler worker that polls due scheduled sessions, claims them, and dispatches notifications (Phase 3.4 & 3.5)."""

    def __init__(
        self,
        repository: Any = None,
        dispatcher: Any = None,
        poll_interval: float | None = None,
        batch_size: int | None = None,
        lease_seconds: int | None = None,
        worker_id: str | None = None,
        clock: Any = None,
    ):
        import uuid
        import threading
        self.repository = repository
        self.dispatcher = dispatcher
        self.poll_interval = poll_interval or cloud_settings.SCHEDULER_POLL_INTERVAL_SECONDS
        self.batch_size = batch_size or cloud_settings.SCHEDULER_BATCH_SIZE
        self.lease_seconds = lease_seconds or cloud_settings.SCHEDULER_LEASE_SECONDS
        self.worker_id = worker_id or cloud_settings.SCHEDULER_WORKER_ID or f"session-worker-{uuid.uuid4()}"
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self._scheduler = AsyncIOScheduler()
        self._is_running = False
        self._lock = threading.Lock()
        self.last_claimed_count = 0
        self.total_claimed = 0

    def _get_repository(self):
        if self.repository is not None:
            return self.repository
        from cloud.api.dependencies import get_session_repository
        return get_session_repository()

    def _get_dispatcher(self):
        if self.dispatcher is False:
            return None
        if self.dispatcher is not None:
            return self.dispatcher
        if getattr(cloud_settings, "ENABLE_DISPATCHER", True):
            try:
                from cloud.notifications.dispatcher import get_notification_dispatcher
                repo = self._get_repository()
                return get_notification_dispatcher(repository=repo)
            except Exception as e:
                logger.warning("Could not initialize notification dispatcher: %s", e)
                return None
        return None

    async def poll_and_claim_due_sessions(self, now_utc: datetime | None = None):
        """Poll repository for due sessions, claim them atomically, and dispatch notifications."""
        now = now_utc or self.clock()
        repo = self._get_repository()
        try:
            claimed = repo.claim_due_sessions(
                now_utc=now,
                batch_size=self.batch_size,
                lease_seconds=self.lease_seconds,
                worker_id=self.worker_id,
            )
            count = len(claimed)
            self.last_claimed_count = count
            self.total_claimed += count
            if count > 0:
                logger.info(
                    "Worker %s successfully claimed %d due session(s) (lease=%ds).",
                    self.worker_id,
                    count,
                    self.lease_seconds,
                )
                dispatcher = self._get_dispatcher()
                if dispatcher is not None:
                    await dispatcher.dispatch_batch(claimed)
            return claimed
        except Exception as e:
            # Resiliency: a single failed iteration must not terminate future scheduling
            logger.error("Error claiming or dispatching due sessions: %s", str(e), exc_info=False)
            return []

    def start(self) -> None:
        """Start the session scheduler worker."""
        with self._lock:
            if self._is_running:
                logger.warning("SessionSchedulerWorker is already running.")
                return
            self._scheduler.add_job(
                self.poll_and_claim_due_sessions,
                "interval",
                seconds=self.poll_interval,
                id="poll_due_sessions",
                replace_existing=True,
            )
            self._scheduler.start()
            self._is_running = True
            logger.info(
                "SessionSchedulerWorker started (polling every %.1fs, batch_size=%d, lease=%ds).",
                self.poll_interval,
                self.batch_size,
                self.lease_seconds,
            )

    def stop(self) -> None:
        """Stop the session scheduler worker."""
        with self._lock:
            if not self._is_running:
                return
            self._scheduler.shutdown(wait=False)
            self._is_running = False
            self._scheduler = AsyncIOScheduler()
            logger.info("SessionSchedulerWorker stopped.")


    @property
    def is_running(self) -> bool:
        return self._is_running


_session_scheduler_instance: SessionSchedulerWorker | None = None


def get_session_scheduler_worker() -> SessionSchedulerWorker:
    global _session_scheduler_instance
    if _session_scheduler_instance is None:
        _session_scheduler_instance = SessionSchedulerWorker()
    return _session_scheduler_instance


async def run_worker(stop_event: asyncio.Event | None = None) -> None:
    """Validate production config, start both scheduler workers, and wait until stop_event is set."""
    import signal

    cloud_settings.validate_production_config()

    owns_stop_event = stop_event is None
    if stop_event is None:
        stop_event = asyncio.Event()

    if owns_stop_event:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, stop_event.set)
            except NotImplementedError:
                signal.signal(sig, lambda *_args: loop.call_soon_threadsafe(stop_event.set))

    reminder_worker = get_scheduler_worker()
    session_worker = get_session_scheduler_worker()
    reminder_worker.start()
    session_worker.start()
    try:
        await stop_event.wait()
    finally:
        reminder_worker.stop()
        session_worker.stop()


def main() -> None:
    """CLI entrypoint for `python -m cloud.scheduler.worker`."""
    logging.basicConfig(level=cloud_settings.LOG_LEVEL)
    asyncio.run(run_worker())


if __name__ == "__main__":
    main()


