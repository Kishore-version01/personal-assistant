from datetime import datetime, timezone
import logging
from typing import Any

from agent.llm.provider import GeminiProvider, LLMProvider, MockLLMProvider, OllamaProvider
from agent.tools.base import ToolRegistry
from agent.tools.reminder import CreateReminderTool
from agent.config.settings import agent_settings
from local.math.recurrence import get_next_occurrence
from local.router import ActionType, ParsedIntent, RouteDecision, RouteType, route_request
from shared.schemas.tool import ToolCallRequest, ToolResult

logger = logging.getLogger("agent.runtime")


class AgentRuntime:
    """Core agent orchestration loop executing user requests on-demand."""

    def __init__(
        self,
        llm_provider: LLMProvider | None = None,
        tool_registry: ToolRegistry | None = None,
        enable_router: bool = True,
    ):
        self.tool_registry = tool_registry or self._create_default_registry()
        self.llm_provider = llm_provider or self._create_default_provider()
        self.enable_router = enable_router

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

    async def _execute_deterministic_intent(
        self,
        intent: ParsedIntent,
        ref_time: datetime,
    ) -> str:
        """Execute a deterministically parsed intent directly against the tool registry."""
        if intent.action == ActionType.CREATE_REMINDER:
            params = intent.parameters
            title = params.get("title", "reminder")
            scheduled_at = params.get("scheduled_at")
            if scheduled_at is None and "recurrence" in params:
                scheduled_at = get_next_occurrence(params["recurrence"], ref_time)

            if scheduled_at is None:
                return "Could not determine a valid schedule time for this reminder."

            iso_scheduled_at = scheduled_at.isoformat() if isinstance(scheduled_at, datetime) else str(scheduled_at)
            tool_result = await self.tool_registry.execute_tool(
                tool_name="create_reminder",
                raw_arguments={
                    "title": title,
                    "scheduled_at": iso_scheduled_at,
                    "recipient": params.get("recipient"),
                },
            )

            if tool_result.success:
                data = tool_result.data or {}
                res_title = data.get("title", title)
                res_scheduled_at = data.get("scheduled_at", iso_scheduled_at)
                return f"Got it. I've scheduled a reminder to '{res_title}' at {res_scheduled_at}."
            else:
                return f"Could not perform action 'create_reminder': {tool_result.error}"

        # Other deterministic actions if corresponding tools are registered in tool_registry
        tool_name = intent.action.value
        tool = self.tool_registry.get(tool_name)
        if tool:
            tool_result = await self.tool_registry.execute_tool(
                tool_name=tool_name,
                raw_arguments=intent.parameters,
            )
            if tool_result.success:
                return f"Successfully executed {tool_result.tool}: {tool_result.data}"
            else:
                return f"Could not perform action '{tool_name}': {tool_result.error}"

        return f"Action '{intent.action.value}' was recognized deterministically, but an execution tool is not yet registered for it."

    async def _process_via_llm(
        self,
        user_input: str,
        current_time: datetime,
    ) -> str:
        """Escalate to the LLM provider for complex planning or reasoning."""
        system_prompt = self._build_system_prompt(current_time)
        messages = [{"role": "user", "content": user_input}]
        tools = self.tool_registry.get_definitions_for_llm()

        logger.info(f"Processing via LLM: '{user_input}'")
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

    async def process_user_input(
        self,
        user_input: str,
        current_time: datetime | None = None,
    ) -> str:
        """
        Execute one turn of the agent lifecycle:
        1. Fast-path deterministic routing (zero LLM / zero CPU waste)
        2. Immediate clarification for ambiguous or empty queries
        3. Clean escalation to AI for complex planning and reasoning
        """
        ref_time = current_time or datetime.now().astimezone()

        if self.enable_router:
            decision: RouteDecision = route_request(user_input, reference_time=ref_time)
            logger.info(f"Router classified query as '{decision.route.value}' (confidence={decision.confidence:.2f})")

            # Route 1: Ambiguous or empty query -> immediate clarification
            if decision.route == RouteType.ASK_CLARIFICATION:
                return "I couldn't quite understand that. Could you please clarify your request with more specific details or a time?"

            # Route 2: Deterministic command -> pure Python fast-path (< 1ms)
            if decision.route == RouteType.DETERMINISTIC:
                if decision.intent is not None:
                    return await self._execute_deterministic_intent(decision.intent, ref_time)

        # Route 3: Complex planning / reasoning -> escalate to LLM
        return await self._process_via_llm(user_input, ref_time)
