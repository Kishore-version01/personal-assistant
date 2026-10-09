"""Abstract LLM provider protocol."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from local.llm.models import LLMRequest, LLMResponse


@runtime_checkable
class LLMProvider(Protocol):
    """Protocol for provider-independent language model execution."""

    def generate(self, request: LLMRequest) -> LLMResponse:
        """Execute text generation synchronously.

        Args:
            request: The generation parameters and prompt.

        Returns:
            LLMResponse containing the generated text.

        Raises:
            LLMProviderError: On network, auth, or provider outages.
        """
        ...
