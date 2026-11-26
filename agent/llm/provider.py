from abc import ABC, abstractmethod
import json
import logging
from typing import Any
import httpx

from shared.schemas.tool import ToolCallRequest

logger = logging.getLogger("agent.llm")


class LLMProvider(ABC):
    """Abstract interface decoupling the agent from specific LLM models and inference engines."""

    @abstractmethod
    async def generate(self, messages: list[dict[str, str]], system_prompt: str | None = None) -> str:
        """Generate a natural-language text response."""
        ...

    @abstractmethod
    async def generate_tool_call(
        self,
        messages: list[dict[str, str]],
        tools: list[dict[str, Any]],
        system_prompt: str | None = None,
    ) -> ToolCallRequest | str:
        """
        Generate a structured tool call or conversational text response.
        Returns a ToolCallRequest if the model selects a tool, or str if conversational.
        """
        ...


class MockLLMProvider(LLMProvider):
    """Deterministic mock provider for unit tests, offline development, and automated pipelines."""

    def __init__(self, predefined_tool_call: ToolCallRequest | None = None, predefined_response: str = "Mock response"):
        self.predefined_tool_call = predefined_tool_call
        self.predefined_response = predefined_response
        self.recorded_calls: list[dict[str, Any]] = []

    async def generate(self, messages: list[dict[str, str]], system_prompt: str | None = None) -> str:
        self.recorded_calls.append({"type": "generate", "messages": messages, "system_prompt": system_prompt})
        return self.predefined_response

    async def generate_tool_call(
        self,
        messages: list[dict[str, str]],
        tools: list[dict[str, Any]],
        system_prompt: str | None = None,
    ) -> ToolCallRequest | str:
        self.recorded_calls.append({
            "type": "generate_tool_call",
            "messages": messages,
            "tools": tools,
            "system_prompt": system_prompt,
        })
        if self.predefined_tool_call:
            return self.predefined_tool_call
        return self.predefined_response


class OllamaProvider(LLMProvider):
    """Local inference provider communicating with Ollama."""

    def __init__(self, model_name: str = "gemma:2b", base_url: str = "http://localhost:11434"):
        self.model_name = model_name
        self.base_url = base_url.rstrip("/")

    async def generate(self, messages: list[dict[str, str]], system_prompt: str | None = None) -> str:
        full_messages = []
        if system_prompt:
            full_messages.append({"role": "system", "content": system_prompt})
        full_messages.extend(messages)

        async with httpx.AsyncClient(timeout=60.0) as client:
            response = await client.post(
                f"{self.base_url}/api/chat",
                json={
                    "model": self.model_name,
                    "messages": full_messages,
                    "stream": False,
                },
            )
            response.raise_for_status()
            data = response.json()
            return data.get("message", {}).get("content", "")

    async def generate_tool_call(
        self,
        messages: list[dict[str, str]],
        tools: list[dict[str, Any]],
        system_prompt: str | None = None,
    ) -> ToolCallRequest | str:
        """
        Requests the local LLM to choose between answering or proposing a structured tool call.
        Uses JSON mode and structured instructions.
        """
        tool_instructions = (
            "You are a helpful personal AI assistant.\n"
            "You have access to the following tools:\n"
            f"{json.dumps(tools, indent=2)}\n\n"
            "INSTRUCTIONS:\n"
            "- If the user request requires invoking one of the available tools, respond with ONLY a valid JSON object in this format:\n"
            '  {"tool": "<tool_name>", "arguments": {<arguments matching parameter schema>}}\n'
            "- Note: For datetime parameters, use ISO 8601 format (YYYY-MM-DDTHH:MM:SS).\n"
            "- If no tool is needed or you are answering a regular conversation question, respond normally as text.\n"
            "- Do NOT wrap your JSON in markdown fences (```json ... ```) if producing a tool call; return pure JSON."
        )

        full_system = f"{system_prompt}\n\n{tool_instructions}" if system_prompt else tool_instructions
        full_messages = [{"role": "system", "content": full_system}]
        full_messages.extend(messages)

        async with httpx.AsyncClient(timeout=60.0) as client:
            response = await client.post(
                f"{self.base_url}/api/chat",
                json={
                    "model": self.model_name,
                    "messages": full_messages,
                    "format": "json",
                    "stream": False,
                },
            )
            response.raise_for_status()
            data = response.json()
            content = data.get("message", {}).get("content", "").strip()

        # Attempt to parse as ToolCallRequest
        try:
            parsed = json.loads(content)
            if isinstance(parsed, dict) and "tool" in parsed and "arguments" in parsed:
                return ToolCallRequest(tool=parsed["tool"], arguments=parsed["arguments"])
        except Exception:
            logger.debug("LLM output could not be parsed as ToolCallRequest JSON (length=%d)", len(content))

        return content


class GeminiProvider(LLMProvider):
    """
    Fast cloud inference provider using Google AI Studio Gemini API (Free Tier).
    Provides millisecond latency and zero local RAM/GPU consumption.
    """

    def __init__(self, api_key: str, model_name: str = "gemini-3.8-flash"):
        if not api_key:
            raise ValueError(
                "GEMINI_API_KEY is not configured. Please set GEMINI_API_KEY in your .env "
                "or switch MODEL_PROVIDER=ollama for local offline execution."
            )
        self.api_key = api_key
        self.model_name = model_name
        self.base_url = "https://generativelanguage.googleapis.com/v1beta/models"

    def _convert_messages(self, messages: list[dict[str, str]]) -> list[dict[str, Any]]:
        gemini_contents = []
        for msg in messages:
            role = "model" if msg.get("role") in ("assistant", "model") else "user"
            gemini_contents.append({
                "role": role,
                "parts": [{"text": msg.get("content", "")}],
            })
        return gemini_contents

    def _strip_markdown_fences(self, text: str) -> str:
        s = text.strip()
        if s.startswith("```json"):
            s = s[7:]
        elif s.startswith("```"):
            s = s[3:]
        if s.endswith("```"):
            s = s[:-3]
        return s.strip()

    async def generate(self, messages: list[dict[str, str]], system_prompt: str | None = None) -> str:
        url = f"{self.base_url}/{self.model_name}:generateContent"
        headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": self.api_key,
        }
        payload: dict[str, Any] = {
            "contents": self._convert_messages(messages),
            "generationConfig": {"temperature": 0.3},
        }
        if system_prompt:
            payload["system_instruction"] = {"parts": [{"text": system_prompt}]}

        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(url, json=payload, headers=headers)
            response.raise_for_status()
            data = response.json()

        try:
            return data["candidates"][0]["content"]["parts"][0]["text"].strip()
        except (KeyError, IndexError):
            return ""

    async def generate_tool_call(
        self,
        messages: list[dict[str, str]],
        tools: list[dict[str, Any]],
        system_prompt: str | None = None,
    ) -> ToolCallRequest | str:
        url = f"{self.base_url}/{self.model_name}:generateContent"
        headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": self.api_key,
        }

        tool_instructions = (
            "You are a helpful personal AI assistant.\n"
            "You have access to the following tools:\n"
            f"{json.dumps(tools, indent=2)}\n\n"
            "INSTRUCTIONS:\n"
            "- If the user request requires invoking one of the available tools, respond with ONLY a valid JSON object in this format:\n"
            '  {"tool": "<tool_name>", "arguments": {<arguments matching parameter schema>}}\n'
            "- Note: For datetime parameters, use ISO 8601 format (YYYY-MM-DDTHH:MM:SS).\n"
            "- If no tool is needed or you are answering a regular conversation question, respond normally as text.\n"
            "- Do NOT wrap your JSON in markdown fences (```json ... ```) if producing a tool call; return pure JSON."
        )

        full_system = f"{system_prompt}\n\n{tool_instructions}" if system_prompt else tool_instructions
        payload: dict[str, Any] = {
            "system_instruction": {"parts": [{"text": full_system}]},
            "contents": self._convert_messages(messages),
            "generationConfig": {
                "temperature": 0.1,
            },
        }

        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(url, json=payload, headers=headers)
            response.raise_for_status()
            data = response.json()

        try:
            raw_content = data["candidates"][0]["content"]["parts"][0]["text"].strip()
        except (KeyError, IndexError):
            return ""

        # Attempt to clean and parse JSON
        cleaned = self._strip_markdown_fences(raw_content)
        try:
            parsed = json.loads(cleaned)
            if isinstance(parsed, dict) and "tool" in parsed and "arguments" in parsed:
                return ToolCallRequest(tool=parsed["tool"], arguments=parsed["arguments"])
        except Exception:
            logger.debug("Gemini output could not be parsed as ToolCallRequest JSON (length=%d)", len(raw_content))

        return raw_content
