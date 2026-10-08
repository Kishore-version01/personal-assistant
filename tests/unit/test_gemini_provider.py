import pytest
import httpx
from unittest.mock import patch, AsyncMock
from agent.llm.provider import GeminiProvider
from shared.schemas.tool import ToolCallRequest


def test_gemini_provider_missing_key_raises_error():
    with pytest.raises(ValueError, match="GEMINI_API_KEY is not configured"):
        GeminiProvider(api_key="")


def test_gemini_provider_message_conversion():
    provider = GeminiProvider(api_key="dummy-key")
    messages = [
        {"role": "user", "content": "Hello"},
        {"role": "assistant", "content": "Hi there!"},
        {"role": "user", "content": "Set a reminder"},
    ]
    converted = provider._convert_messages(messages)
    assert len(converted) == 3
    assert converted[0]["role"] == "user"
    assert converted[0]["parts"][0]["text"] == "Hello"
    assert converted[1]["role"] == "model"
    assert converted[1]["parts"][0]["text"] == "Hi there!"
    assert converted[2]["role"] == "user"


def test_gemini_provider_strip_markdown_fences():
    provider = GeminiProvider(api_key="dummy-key")
    raw = '```json\n{"tool": "test", "arguments": {}}\n```'
    assert provider._strip_markdown_fences(raw) == '{"tool": "test", "arguments": {}}'


@pytest.mark.asyncio
async def test_gemini_provider_generate_tool_call_parsed():
    provider = GeminiProvider(api_key="dummy-key", model_name="gemini-1.5-flash")

    fake_response = {
        "candidates": [
            {
                "content": {
                    "parts": [
                        {
                            "text": '```json\n{\n  "tool": "create_reminder",\n  "arguments": {\n    "title": "Study algorithms",\n    "scheduled_at": "2026-10-09T19:00:00"\n  }\n}\n```'
                        }
                    ]
                }
            }
        ]
    }

    mock_resp = AsyncMock(spec=httpx.Response)
    mock_resp.status_code = 200
    mock_resp.json.return_value = fake_response
    mock_resp.raise_for_status.return_value = None

    with patch("httpx.AsyncClient.post", return_value=mock_resp):
        res = await provider.generate_tool_call(
            messages=[{"role": "user", "content": "Remind me to study algorithms tomorrow at 7 PM"}],
            tools=[{"name": "create_reminder", "description": "test", "parameters": {}}],
        )

        assert isinstance(res, ToolCallRequest)
        assert res.tool == "create_reminder"
        assert res.arguments["title"] == "Study algorithms"
        assert res.arguments["scheduled_at"] == "2026-10-09T19:00:00"


@pytest.mark.asyncio
async def test_gemini_provider_conversational_text():
    provider = GeminiProvider(api_key="dummy-key")

    fake_response = {
        "candidates": [
            {
                "content": {
                    "parts": [
                        {
                            "text": "Hello! How can I help you today?"
                        }
                    ]
                }
            }
        ]
    }

    mock_resp = AsyncMock(spec=httpx.Response)
    mock_resp.status_code = 200
    mock_resp.json.return_value = fake_response
    mock_resp.raise_for_status.return_value = None

    with patch("httpx.AsyncClient.post", return_value=mock_resp):
        res = await provider.generate(
            messages=[{"role": "user", "content": "Hello"}],
            system_prompt="You are helpful",
        )
        assert res == "Hello! How can I help you today?"
