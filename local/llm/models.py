"""Data models and exception hierarchy for LLM providers."""

from __future__ import annotations

from typing import Any
from pydantic import BaseModel, Field


class LLMProviderError(Exception):
    """Raised when an LLM provider encounters an infrastructure, network, or API failure."""

    def __init__(self, message: str, original_error: Exception | None = None):
        super().__init__(message)
        self.original_error = original_error


class LLMRequest(BaseModel):
    """Provider-independent request for text generation."""

    prompt: str = Field(..., description="Prompt or query to pass to the model")
    system_prompt: str | None = Field(default=None, description="Optional system-level instructions")
    temperature: float = Field(default=0.1, description="Sampling temperature")
    model: str | None = Field(default=None, description="Optional override model name")


class LLMResponse(BaseModel):
    """Provider-independent response from text generation."""

    text: str = Field(..., description="Generated text content")
    raw: dict[str, Any] | None = Field(default=None, description="Raw provider metadata or payload")
