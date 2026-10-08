"""Unit tests for AgentRuntime deterministic routing and execution."""

from datetime import datetime, timezone
import pytest

from agent.llm.provider import MockLLMProvider
from agent.runtime.agent import AgentRuntime
from agent.tools.base import BaseTool, ToolRegistry
from pydantic import BaseModel, Field
from shared.schemas.tool import ToolCallRequest, ToolResult


class DummyReminderTool(BaseTool):
    name: str = "create_reminder"
    description: str = "Test reminder tool"
    parameters_schema: type[BaseModel]

    def __init__(self):
        class Schema(BaseModel):
            title: str
            scheduled_at: str
            recipient: str | None = None

        self.parameters_schema = Schema
        self.calls: list[dict] = []

    async def execute(self, arguments: BaseModel) -> ToolResult:
        data = arguments.model_dump()
        self.calls.append(data)
        return ToolResult(tool=self.name, success=True, data=data)


@pytest.fixture
def ref_time() -> datetime:
    return datetime(2026, 10, 8, 12, 0, 0, tzinfo=timezone.utc)


@pytest.mark.asyncio
async def test_deterministic_reminder_bypasses_llm(ref_time: datetime):
    tool = DummyReminderTool()
    registry = ToolRegistry()
    registry.register(tool)
    mock_llm = MockLLMProvider()

    runtime = AgentRuntime(llm_provider=mock_llm, tool_registry=registry, enable_router=True)
    response = await runtime.process_user_input("Remind me to study algorithms tomorrow at 7 PM", current_time=ref_time)

    assert "Got it. I've scheduled a reminder to 'study algorithms'" in response
    assert len(tool.calls) == 1
    assert tool.calls[0]["title"] == "study algorithms"
    assert tool.calls[0]["scheduled_at"] == "2026-10-09T19:00:00+00:00"
    assert len(mock_llm.recorded_calls) == 0  # Zero LLM calls!


@pytest.mark.asyncio
async def test_ai_escalation_calls_llm(ref_time: datetime):
    tool = DummyReminderTool()
    registry = ToolRegistry()
    registry.register(tool)
    mock_llm = MockLLMProvider(predefined_response="Here is your study plan.")

    runtime = AgentRuntime(llm_provider=mock_llm, tool_registry=registry, enable_router=True)
    response = await runtime.process_user_input("Plan my week around classes and gym", current_time=ref_time)

    assert response == "Here is your study plan."
    assert len(mock_llm.recorded_calls) == 1
    assert len(tool.calls) == 0


@pytest.mark.asyncio
async def test_ambiguous_and_empty_queries_ask_clarification(ref_time: datetime):
    mock_llm = MockLLMProvider()
    runtime = AgentRuntime(llm_provider=mock_llm, enable_router=True)

    # Ambiguous query
    res_ambiguous = await runtime.process_user_input("Do something sometime", current_time=ref_time)
    assert "clarify" in res_ambiguous.lower()

    # Empty query
    res_empty = await runtime.process_user_input("", current_time=ref_time)
    assert "clarify" in res_empty.lower()

    # Whitespace query
    res_ws = await runtime.process_user_input("   ", current_time=ref_time)
    assert "clarify" in res_ws.lower()

    # None of them called LLM
    assert len(mock_llm.recorded_calls) == 0


@pytest.mark.asyncio
async def test_unregistered_deterministic_action(ref_time: datetime):
    mock_llm = MockLLMProvider()
    # Tool registry has no task tool registered yet
    runtime = AgentRuntime(llm_provider=mock_llm, enable_router=True)

    response = await runtime.process_user_input("Add task finish the assignment", current_time=ref_time)
    assert "not yet registered" in response
    assert len(mock_llm.recorded_calls) == 0


@pytest.mark.asyncio
async def test_router_disabled_routes_directly_to_llm(ref_time: datetime):
    mock_llm = MockLLMProvider(predefined_response="Direct LLM answer")
    runtime = AgentRuntime(llm_provider=mock_llm, enable_router=False)

    response = await runtime.process_user_input("Remind me tomorrow at 7 PM", current_time=ref_time)
    assert response == "Direct LLM answer"
    assert len(mock_llm.recorded_calls) == 1
