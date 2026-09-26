from datetime import datetime
from uuid import UUID
from pydantic import BaseModel, Field, ConfigDict
from shared.enums.reminder import ReminderStatus


class ReminderCreate(BaseModel):
    """Schema for creating a reminder."""
    title: str = Field(..., description="Description or title of the reminder", min_length=1)
    scheduled_at: datetime = Field(..., description="Timestamp when the reminder should trigger (ISO 8601)")
    recipient: str | None = Field(default=None, description="Optional target user/device identifier")


class ReminderUpdate(BaseModel):
    """Schema for updating reminder state."""
    status: ReminderStatus | None = Field(default=None, description="Updated reminder status")
    scheduled_at: datetime | None = Field(default=None, description="Updated trigger timestamp")


class ReminderResponse(BaseModel):
    """Schema returned by the Cloud API representing a stored reminder."""
    id: str = Field(..., description="Unique reminder ID (UUID)")
    title: str = Field(..., description="Reminder title/description")
    scheduled_at: datetime = Field(..., description="Timestamp when reminder triggers")
    status: ReminderStatus = Field(default=ReminderStatus.PENDING, description="Current reminder status")
    created_at: datetime = Field(..., description="Creation timestamp")
    recipient: str | None = Field(default=None, description="Target recipient")

    model_config = ConfigDict(from_attributes=True)
