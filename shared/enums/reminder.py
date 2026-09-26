from enum import Enum


class ReminderStatus(str, Enum):
    """
    Lifecycle status of a reminder:
    - PENDING: Scheduled and waiting for trigger time.
    - COMPLETED: Notification delivered to user.
    - CANCELLED: Explicitly cancelled by user.
    """
    PENDING = "pending"
    COMPLETED = "completed"
    CANCELLED = "cancelled"
