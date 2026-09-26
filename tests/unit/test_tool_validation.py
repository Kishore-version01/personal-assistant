from datetime import datetime, timezone
import pytest
from pydantic import BaseModel, Field

from agent.tools.base import BaseTool, ToolRegistry
from shared.enums.permission import PermissionLevel
from shared.schemas.tool import ToolResult


class DummyArgs(BaseModel):
    note: str = Field(..., min_length=2)
    count: int = Field(default=1, ge=1)


class DummyTool(BaseTool):
    name = "dummy_tool"
    description = "A dummy test tool"
    parameters_schema = DummyArgs
    required_permission = PermissionLevel.EXECUTE

    async def execute(self, arguments: DummyArgs) -> ToolResult:
        return ToolResult(tool=self.name, success=True, data={"echo": arguments.note, "count": arguments.count})


class RestrictedTool(BaseTool):
    name = "restricted_tool"
    description = "Restricted tool requiring highest permission"
    parameters_schema = DummyArgs
    required_permission = PermissionLevel.EXECUTE

    async def execute(self, arguments: DummyArgs) -> ToolResult:
        return ToolResult(tool=self.name, success=True)


@pytest.mark.asyncio
async def test_tool_execution_success():
    registry = ToolRegistry()
    registry.register(DummyTool())

    result = await registry.execute_tool("dummy_tool", {"note": "Test note", "count": 3})
    assert result.success is True
    assert result.data == {"echo": "Test note", "count": 3}
    assert result.error is None


@pytest.mark.asyncio
async def test_tool_validation_failure():
    registry = ToolRegistry()
    registry.register(DummyTool())

    # Invalid: 'note' is too short and 'count' is less than 1
    result = await registry.execute_tool("dummy_tool", {"note": "x", "count": 0})
    assert result.success is False
    assert "Schema validation error" in result.error


@pytest.mark.asyncio
async def test_unrecognized_tool():
    registry = ToolRegistry()
    result = await registry.execute_tool("non_existent_tool", {})
    assert result.success is False
    assert "not recognized or registered" in result.error


@pytest.mark.asyncio
async def test_permission_denial():
    registry = ToolRegistry()
    registry.register(RestrictedTool())
    # Restrict registry to READ only
    registry._max_allowed_permission = PermissionLevel.READ

    result = await registry.execute_tool("restricted_tool", {"note": "hello"})
    assert result.success is False
    assert "Permission denied" in result.error
