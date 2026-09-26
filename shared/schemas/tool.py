from typing import Any
from pydantic import BaseModel, Field
from shared.enums.permission import PermissionLevel


class ToolCallRequest(BaseModel):
    """Structured tool invocation proposed by the LLM."""
    tool: str = Field(..., description="Name of the tool to invoke")
    arguments: dict[str, Any] = Field(default_factory=dict, description="Arguments to pass to the tool")


class ToolResult(BaseModel):
    """Result of an executed or staged tool."""
    tool: str = Field(..., description="Name of the executed tool")
    success: bool = Field(..., description="Whether the tool execution succeeded")
    data: Any = Field(default=None, description="Returned payload from tool")
    error: str | None = Field(default=None, description="Error message if execution failed")


class ToolDefinition(BaseModel):
    """Metadata and JSON-schema definition exposed to the LLM."""
    name: str = Field(..., description="Unique tool name")
    description: str = Field(..., description="Description of tool behavior and purpose")
    parameters: dict[str, Any] = Field(..., description="JSON Schema of acceptable parameters")
    required_permission: PermissionLevel = Field(
        default=PermissionLevel.EXECUTE,
        description="Permission level required to execute this tool"
    )
