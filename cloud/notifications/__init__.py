"""Notification module for delivery contracts, fake provider, and dispatcher (Phase 3.5)."""

from cloud.notifications.dispatcher import NotificationDispatcher, RetryPolicy
from cloud.notifications.provider import (
    DeliveryStatus,
    FakeNotificationProvider,
    NotificationDeliveryRequest,
    NotificationDeliveryResult,
    NotificationProvider,
)

__all__ = [
    "DeliveryStatus",
    "FakeNotificationProvider",
    "NotificationDeliveryRequest",
    "NotificationDeliveryResult",
    "NotificationDispatcher",
    "NotificationProvider",
    "RetryPolicy",
]
