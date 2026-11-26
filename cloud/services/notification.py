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
        logger.info("Notification dispatched for reminder: id=%s", reminder.id)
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
