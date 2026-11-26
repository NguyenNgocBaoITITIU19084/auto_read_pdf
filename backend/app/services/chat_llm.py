import asyncio
import json
import logging
from dataclasses import dataclass
from typing import Any, AsyncIterator, Optional

import httpx

from backend.app.core.database import get_system_setting
from backend.app.services.image_extractor import DEFAULT_MODEL

logger = logging.getLogger("backend.services.chat_llm")

PROVIDER_DEFAULTS = {
    "gemini": {
        "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
        "model": "gemini-3.1-flash-lite",
    },
    "groq": {
        "base_url": "https://api.groq.com/openai/v1",
        "model": "llama-3.3-70b-versatile",
    },
}

GEMINI_FALLBACK_MODELS = [
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemini-flash-lite-latest",
    "gemini-flash-latest",
]

# Models verified to accept reasoning_effort="none" on Gemini's OpenAI endpoint for ~1s responses.
_FAST_NO_THINKING_MODELS = {"gemini-3.1-flash-lite", "gemini-3.8-flash"}

_shared_client: Optional[httpx.AsyncClient] = None


def _get_http_client() -> httpx.AsyncClient:
    global _shared_client
    if _shared_client is None or _shared_client.is_closed:
        _shared_client = httpx.AsyncClient(
            timeout=httpx.Timeout(60.0, connect=15.0),
            limits=httpx.Limits(max_keepalive_connections=10, max_connections=20),
        )
    return _shared_client


class ChatLLMError(Exception):
    """Structured error raised when calling the LLM provider fails."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class ChatConfig:
    provider: str
    api_key: str
    model: str
    base_url: str


def resolve_chat_config() -> ChatConfig:
    """Resolve active LLM config from system_settings, falling back to Gemini OCR settings."""
    provider = (get_system_setting("chat_provider", "gemini") or "gemini").strip().lower()
    defaults = PROVIDER_DEFAULTS.get(provider, PROVIDER_DEFAULTS["gemini"])

    chat_key = (get_system_setting("chat_api_key", "") or "").strip()
    gemini_key = (get_system_setting("gemini_api_key", "") or "").strip()
    api_key = chat_key or (gemini_key if provider == "gemini" else "")

    chat_model = (get_system_setting("chat_model", "") or "").strip()
    gemini_model = (get_system_setting("gemini_model", "") or "").strip()
    model = chat_model or (gemini_model if provider == "gemini" and gemini_model else defaults["model"])

    base_url = (get_system_setting("chat_base_url", "") or "").strip() or defaults["base_url"]
    return ChatConfig(
        provider=provider,
        api_key=api_key,
        model=model,
        base_url=base_url.rstrip("/"),
    )


async def _stream_single_model(
    model: str,
    messages: list[dict[str, Any]],
    tools: Optional[list[dict[str, Any]]],
    cfg: ChatConfig,
) -> AsyncIterator[dict[str, Any]]:
    url = f"{cfg.base_url}/chat/completions"
    headers = {
        "Authorization": f"Bearer {cfg.api_key}",
        "Content-Type": "application/json",
    }
    payload: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "stream": True,
        "temperature": 0.2,
    }
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"
    if cfg.provider == "gemini" and model in _FAST_NO_THINKING_MODELS:
        payload["reasoning_effort"] = "none"

    tool_calls_acc: dict[int, dict[str, Any]] = {}

    try:
        client = _get_http_client()
        async with client.stream("POST", url, headers=headers, json=payload) as resp:
                if resp.status_code in (401, 403):
                    raise ChatLLMError(
                        "invalid_key",
                        "API Key không hợp lệ hoặc đã hết quyền truy cập. Vui lòng kiểm tra lại trong Cài đặt AI.",
                    )
                if resp.status_code == 429:
                    raise ChatLLMError(
                        "rate_limit",
                        "Đã chạm giới hạn lượt/phút của gói miễn phí (429). Vui lòng đợi vài giây rồi thử lại.",
                    )
                if resp.status_code == 503:
                    raise ChatLLMError(
                        "overloaded",
                        f"Model '{model}' đang quá tải tạm thời (503). Vui lòng thử lại sau vài giây.",
                    )
                if resp.status_code == 404:
                    raise ChatLLMError(
                        "model_not_found",
                        f"Model '{model}' không khả dụng (404).",
                    )
                if resp.status_code >= 400:
                    body = (await resp.aread()).decode("utf-8", errors="ignore")[:300]
                    raise ChatLLMError(
                        "provider_error",
                        f"Lỗi từ nhà cung cấp AI ({resp.status_code}): {body}",
                    )

                async for raw_line in resp.aiter_lines():
                    line = raw_line.strip()
                    if not line or not line.startswith("data:"):
                        continue
                    data_str = line[5:].strip()
                    if data_str == "[DONE]":
                        break
                    try:
                        chunk = json.loads(data_str)
                    except json.JSONDecodeError:
                        continue

                    choices = chunk.get("choices") or []
                    if not choices:
                        continue
                    delta = choices[0].get("delta") or {}

                    content = delta.get("content")
                    if content:
                        yield {"type": "delta", "content": content}

                    for tc in delta.get("tool_calls") or []:
                        idx = int(tc.get("index", 0))
                        entry = tool_calls_acc.setdefault(
                            idx,
                            {
                                "id": tc.get("id") or f"call_{idx}",
                                "type": "function",
                                "function": {"name": "", "arguments": ""},
                            },
                        )
                        if tc.get("id"):
                            entry["id"] = tc["id"]
                        if tc.get("extra_content"):
                            entry["extra_content"] = tc["extra_content"]
                        fn = tc.get("function") or {}
                        if fn.get("name"):
                            entry["function"]["name"] += fn["name"]
                        if fn.get("arguments"):
                            entry["function"]["arguments"] += fn["arguments"]
    except ChatLLMError:
        raise
    except httpx.TimeoutException as exc:
        raise ChatLLMError("timeout", f"Kết nối tới AI bị quá thời gian: {exc}") from exc
    except httpx.HTTPError as exc:
        raise ChatLLMError("network_error", f"Lỗi mạng khi gọi AI: {exc}") from exc

    if tool_calls_acc:
        ordered = [tool_calls_acc[k] for k in sorted(tool_calls_acc)]
        yield {"type": "tool_calls", "tool_calls": ordered}
    yield {"type": "done"}


async def stream_chat_completion(
    messages: list[dict[str, Any]],
    tools: Optional[list[dict[str, Any]]] = None,
    config: Optional[ChatConfig] = None,
) -> AsyncIterator[dict[str, Any]]:
    """Stream an OpenAI-compatible chat completion with automatic fallback on transient Gemini errors."""
    cfg = config or resolve_chat_config()
    if not cfg.api_key:
        raise ChatLLMError(
            "missing_key",
            "Chưa có API Key cho AI. Vui lòng vào Cài đặt AI để nhập Gemini API Key (miễn phí trên Google AI Studio) hoặc Groq API Key.",
        )

    candidates = [cfg.model]
    if cfg.provider == "gemini":
        for m in GEMINI_FALLBACK_MODELS:
            if m not in candidates:
                candidates.append(m)

    last_error: Optional[ChatLLMError] = None
    for idx, model in enumerate(candidates):
        yielded_any = False
        try:
            async for ev in _stream_single_model(model, messages, tools, cfg):
                if ev["type"] in ("delta", "tool_calls"):
                    yielded_any = True
                yield ev
            return
        except ChatLLMError as exc:
            last_error = exc
            retryable = exc.code in ("overloaded", "rate_limit", "model_not_found")
            if yielded_any or not retryable or idx == len(candidates) - 1:
                raise
            logger.warning("Chat model %s failed (%s), falling back to next model", model, exc.code)
            await asyncio.sleep(0.4)

    if last_error:
        raise last_error
