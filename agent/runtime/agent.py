from datetime import datetime, timezone
import logging
from typing import Any

from agent.llm.provider import GeminiProvider, LLMProvider, MockLLMProvider, OllamaProvider
from agent.tools.base import ToolRegistry
from agent.tools.reminder import CreateReminderTool
from agent.config.settings import agent_settings
from shared.schemas.tool import ToolCallRequest, ToolResult

logger = logging.getLogger("agent.runtime")


class AgentRuntime:
    """Core agent orchestration loop executing user requests on-demand."""

    def __init__(
        self,
        llm_provider: LLMProvider | None = None,
        tool_registry: ToolRegistry | None = None,
    ):
        self.tool_registry = tool_registry or self._create_default_registry()
        self.llm_provider = llm_provider or self._create_default_provider()

    def _create_default_registry(self) -> ToolRegistry:
        registry = ToolRegistry()
        registry.register(CreateReminderTool(cloud_api_url=agent_settings.CLOUD_API_URL))
        return registry

    def _create_default_provider(self) -> LLMProvider:
        if agent_settings.MODEL_PROVIDER == "mock":
            return MockLLMProvider()
        elif agent_settings.MODEL_PROVIDER == "gemini":
            return GeminiProvider(
                api_key=agent_settings.GEMINI_API_KEY,
                model_name=agent_settings.MODEL_NAME,
            )
        return OllamaProvider(
            model_name=agent_settings.MODEL_NAME,
            base_url=agent_settings.OLLAMA_BASE_URL,
        )

    def _build_system_prompt(self, current_time: datetime | None = None) -> str:
        now = current_time or datetime.now().astimezone()
        return (
            f"You are the Personal AI Assistant.\n"
            f"Current date and time: {now.strftime('%A, %Y-%m-%d %H:%M:%S %Z')}.\n"
            f"When scheduling reminders, accurately compute the target ISO 8601 timestamp based on this reference time."
        )

    async def process_user_input(
        self,
        user_input: str,
        current_time: datetime | None = None,
    ) -> str:
        """
        Execute one turn of the agent lifecycle:
        1. Contextualize prompt with current time & tools
        2. Query LLM provider
        3. Validate and execute proposed tool (if any)
        4. Return user-facing confirmation
        """
        system_prompt = self._build_system_prompt(current_time)
        messages = [{"role": "user", "content": user_input}]
        tools = self.tool_registry.get_definitions_for_llm()

        logger.info(f"Processing user input: '{user_input}'")
        llm_response = await self.llm_provider.generate_tool_call(
            messages=messages,
            tools=tools,
            system_prompt=system_prompt,
        )

        # Case 1: LLM proposed a structured tool call
        if isinstance(llm_response, ToolCallRequest):
            logger.info(f"LLM proposed tool '{llm_response.tool}' with arguments: {llm_response.arguments}")
            tool_result: ToolResult = await self.tool_registry.execute_tool(
                tool_name=llm_response.tool,
                raw_arguments=llm_response.arguments,
            )

            if tool_result.success:
                if llm_response.tool == "create_reminder":
                    data = tool_result.data or {}
                    title = data.get("title", "your reminder")
                    scheduled_at = data.get("scheduled_at", "")
                    return f"Got it. I've scheduled a reminder to '{title}' at {scheduled_at}."
                return f"Successfully executed {tool_result.tool}: {tool_result.data}"
            else:
                return f"Could not perform action '{llm_response.tool}': {tool_result.error}"

        # Case 2: LLM responded conversationally as text
        return str(llm_response)
