from abc import ABC, abstractmethod
from typing import Any, Type
import logging
from pydantic import BaseModel, ValidationError

from shared.enums.permission import PermissionLevel
from shared.schemas.tool import ToolDefinition, ToolResult

logger = logging.getLogger("agent.tools")


class BaseTool(ABC):
    """Abstract base class for all tools accessible by the agent."""

    name: str
    description: str
    parameters_schema: Type[BaseModel]
    required_permission: PermissionLevel = PermissionLevel.EXECUTE

    def to_definition(self) -> ToolDefinition:
        """Export tool metadata and JSON Schema for LLM tool selection."""
        schema = self.parameters_schema.model_json_schema()
        # Clean up internal pydantic titles if present
        schema.pop("title", None)
        return ToolDefinition(
            name=self.name,
            description=self.description,
            parameters=schema,
            required_permission=self.required_permission,
        )

    def to_prompt_dict(self) -> dict[str, Any]:
        """Convert tool to format passed to LLM system context."""
        definition = self.to_definition()
        return {
            "name": definition.name,
            "description": definition.description,
            "parameters": definition.parameters,
            "required_permission": definition.required_permission.value,
        }

    @abstractmethod
    async def execute(self, arguments: BaseModel) -> ToolResult:
        """Execute the tool with validated arguments."""
        ...


class ToolRegistry:
    """Registry managing available tools, argument validation, and permission checks."""

    def __init__(self):
        self._tools: dict[str, BaseTool] = {}
        self._max_allowed_permission: PermissionLevel = PermissionLevel.EXECUTE

    def register(self, tool: BaseTool):
        self._tools[tool.name] = tool
        logger.info(f"Registered tool: '{tool.name}' (permission: {tool.required_permission.value})")

    def get(self, name: str) -> BaseTool | None:
        return self._tools.get(name)

    def list_tools(self) -> list[BaseTool]:
        return list(self._tools.values())

    def get_definitions_for_llm(self) -> list[dict[str, Any]]:
        return [tool.to_prompt_dict() for tool in self._tools.values()]

    async def execute_tool(self, tool_name: str, raw_arguments: dict[str, Any]) -> ToolResult:
        """
        Validate arguments, check permissions, and execute the tool.
        Enforces:
        1. Tool existence check
        2. Permission check
        3. Pydantic schema validation
        4. Tool execution
        """
        tool = self._tools.get(tool_name)
        if not tool:
            return ToolResult(
                tool=tool_name,
                success=False,
                error=f"Tool '{tool_name}' is not recognized or registered.",
            )

        # Permission check
        # Permission hierarchy: READ (0) < SUGGEST (1) < PREPARE (2) < EXECUTE (3)
        permission_weights = {
            PermissionLevel.READ: 0,
            PermissionLevel.SUGGEST: 1,
            PermissionLevel.PREPARE: 2,
            PermissionLevel.EXECUTE: 3,
        }
        if permission_weights[tool.required_permission] > permission_weights[self._max_allowed_permission]:
            return ToolResult(
                tool=tool_name,
                success=False,
                error=(
                    f"Permission denied: Tool '{tool_name}' requires permission '{tool.required_permission.value}', "
                    f"but current granted permission is '{self._max_allowed_permission.value}'."
                ),
            )

        # Validate arguments against Pydantic schema
        try:
            validated_args = tool.parameters_schema(**raw_arguments)
        except ValidationError as val_err:
            logger.warning(f"Validation failed for tool '{tool_name}': {val_err}")
            return ToolResult(
                tool=tool_name,
                success=False,
                error=f"Schema validation error: {val_err.errors()}",
            )
        except Exception as e:
            return ToolResult(
                tool=tool_name,
                success=False,
                error=f"Invalid arguments provided: {str(e)}",
            )

        # Execute
        try:
            return await tool.execute(validated_args)
        except Exception as e:
            logger.error(f"Error executing tool '{tool_name}': {e}", exc_info=True)
            return ToolResult(
                tool=tool_name,
                success=False,
                error=f"Execution error in tool '{tool_name}': {str(e)}",
            )
