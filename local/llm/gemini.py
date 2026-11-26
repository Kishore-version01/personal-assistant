"""Concrete Gemini LLM provider implementation."""

from __future__ import annotations

import logging
import os
from typing import Any
import httpx

from local.llm.models import LLMProviderError, LLMRequest, LLMResponse

logger = logging.getLogger("local.llm.gemini")


class GeminiLLMProvider:
    """Google Gemini cloud inference provider using the official REST endpoints."""

    def __init__(
        self,
        api_key: str | None = None,
        model_name: str = "gemini-3.8-flash",
        base_url: str = "https://generativelanguage.googleapis.com/v1beta/models",
        timeout: float = 30.0,
        http_client: httpx.Client | None = None,
    ):
        self._api_key = api_key or os.getenv("GEMINI_API_KEY")
        self.model_name = model_name
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self._http_client = http_client

    def generate(self, request: LLMRequest) -> LLMResponse:
        """Execute text generation with Gemini.

        Raises:
            LLMProviderError: When credentials are missing, API fails, or network errors occur.
        """
        if not self._api_key:
            raise LLMProviderError(
                "GEMINI_API_KEY is not configured. Please set GEMINI_API_KEY in your environment."
            )

        model = request.model or self.model_name
        url = f"{self.base_url}/{model}:generateContent"
        headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": self._api_key,
        }

        contents: list[dict[str, Any]] = [
            {"role": "user", "parts": [{"text": request.prompt}]}
        ]

        payload: dict[str, Any] = {
            "contents": contents,
            "generationConfig": {
                "temperature": request.temperature,
            },
        }

        if request.system_prompt:
            payload["system_instruction"] = {
                "parts": [{"text": request.system_prompt}]
            }

        try:
            if self._http_client:
                response = self._http_client.post(url, json=payload, headers=headers, timeout=self.timeout)
            else:
                with httpx.Client(timeout=self.timeout) as client:
                    response = client.post(url, json=payload, headers=headers)

            if response.status_code != 200:
                raise LLMProviderError(
                    f"Gemini API returned HTTP status {response.status_code}."
                )

            data = response.json()
            candidates = data.get("candidates", [])
            if not candidates:
                raise LLMProviderError("Gemini returned response with no candidates.")

            content_parts = candidates[0].get("content", {}).get("parts", [])
            if not content_parts or "text" not in content_parts[0]:
                raise LLMProviderError("Gemini candidate did not contain text content.")

            text = content_parts[0]["text"]
            return LLMResponse(text=text, raw=data)

        except LLMProviderError:
            raise
        except httpx.TimeoutException as te:
            logger.error("Gemini request timed out: exception_type=%s", type(te).__name__)
            raise LLMProviderError("Gemini API request timed out.", original_error=te) from te
        except httpx.HTTPError as he:
            logger.error("Gemini network error: exception_type=%s", type(he).__name__)
            raise LLMProviderError(f"Gemini HTTP connection error: {type(he).__name__}", original_error=he) from he
        except Exception as e:
            logger.error("Unexpected error communicating with Gemini API: exception_type=%s", type(e).__name__)
            raise LLMProviderError(f"Unexpected Gemini provider failure: {type(e).__name__}", original_error=e) from e
