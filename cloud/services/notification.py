from abc import ABC, abstractmethod
import logging
from shared.schemas.reminder import ReminderResponse

logger = logging.getLogger("cloud.notification")


class NotificationHandler(ABC):
    """Interface for dispatching notifications."""

    @abstractmethod
    async def send(self, reminder: ReminderResponse) -> bool:
        """Send notification for a due reminder."""
        ...


class ConsoleNotificationHandler(NotificationHandler):
    """Outputs notifications to stdout/logger for local/dev environments."""

    async def send(self, reminder: ReminderResponse) -> bool:
        message = (
            f"\n"
            f"╔════════════════════════════════════════════════════════════════════╗\n"
            f"║                      ⏰ REMINDER NOTIFICATION                      ║\n"
            f"╠════════════════════════════════════════════════════════════════════╣\n"
            f"║  Title: {reminder.title:<58} ║\n"
            f"║  Scheduled At: {reminder.scheduled_at.isoformat():<51} ║\n"
            f"║  Reminder ID:  {reminder.id:<51} ║\n"
            f"╚════════════════════════════════════════════════════════════════════╝\n"
        )
        print(message, flush=True)
        logger.info(f"Notification dispatched for reminder {reminder.id}: {reminder.title}")
        return True


class NotificationDispatcher:
    """Manages notification handlers and dispatches due alerts."""

    def __init__(self, handlers: list[NotificationHandler] | None = None):
        self._handlers = handlers or [ConsoleNotificationHandler()]

    def add_handler(self, handler: NotificationHandler):
        self._handlers.append(handler)

    async def dispatch(self, reminder: ReminderResponse) -> bool:
        success = True
        for handler in self._handlers:
            try:
                res = await handler.send(reminder)
                if not res:
                    success = False
            except Exception as e:
                logger.error(f"Failed to dispatch notification via {handler.__class__.__name__}: {e}")
                success = False
        return success


default_dispatcher = NotificationDispatcher()
