from datetime import datetime
from pydantic import BaseModel, Field
import httpx
import logging

from agent.tools.base import BaseTool
from shared.enums.permission import PermissionLevel
from shared.schemas.tool import ToolResult
from agent.config.settings import agent_settings

logger = logging.getLogger("agent.tools.reminder")


class CreateReminderArguments(BaseModel):
    """Parameters required to schedule a reminder."""
    title: str = Field(..., description="Actionable title or note for the reminder", min_length=1)
    scheduled_at: datetime = Field(..., description="ISO 8601 formatted datetime when reminder should trigger")
    recipient: str | None = Field(default=None, description="Optional target recipient identifier")


class CreateReminderTool(BaseTool):
    """Tool that interacts with the Cloud API to persist a reminder."""

    name: str = "create_reminder"
    description: str = (
        "Schedule a reminder or task for a specific future date and time. "
        "Use this tool whenever the user asks to be reminded of something at a particular time."
    )
    parameters_schema = CreateReminderArguments
    required_permission: PermissionLevel = PermissionLevel.EXECUTE

    def __init__(self, cloud_api_url: str | None = None, http_client: httpx.AsyncClient | None = None):
        self.cloud_api_url = (cloud_api_url or agent_settings.CLOUD_API_URL).rstrip("/")
        self._http_client = http_client

    async def execute(self, arguments: CreateReminderArguments) -> ToolResult:
        payload = {
            "title": arguments.title,
            "scheduled_at": arguments.scheduled_at.isoformat(),
            "recipient": arguments.recipient,
        }

        url = f"{self.cloud_api_url}/api/v1/reminders"
        logger.info("Posting reminder to Cloud API: scheduled_at=%s", arguments.scheduled_at.isoformat())

        try:
            if self._http_client:
                response = await self._http_client.post(url, json=payload, timeout=10.0)
            else:
                async with httpx.AsyncClient() as client:
                    response = await client.post(url, json=payload, timeout=10.0)

            if response.status_code in (200, 201):
                data = response.json()
                return ToolResult(
                    tool=self.name,
                    success=True,
                    data=data,
                )
            else:
                return ToolResult(
                    tool=self.name,
                    success=False,
                    error=f"Cloud API returned status {response.status_code}: {response.text}",
                )
        except Exception as e:
            logger.error("Failed to communicate with Cloud API: exception_type=%s", type(e).__name__)
            return ToolResult(
                tool=self.name,
                success=False,
                error=f"Network error communicating with Cloud API: {str(e)}",
            )
