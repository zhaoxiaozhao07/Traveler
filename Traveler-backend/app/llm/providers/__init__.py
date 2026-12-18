"""底层 LLM 协议驱动注册表与统一导出入口。"""

from __future__ import annotations

from app.llm.providers.anthropic_messages import AnthropicMessagesDriver
from app.llm.providers.base import (
    BaseDriver,
    StreamAccumulator,
    clamp_max_tokens_to_context,
    estimate_context_input_tokens,
)
from app.llm.providers.google_genai import GoogleGenAIDriver
from app.llm.providers.openai_completions import (
    OpenAICompletionsDriver,
    detect_openai_compat,
    resolve_openai_compat,
)
from app.llm.providers.openai_responses import OpenAIResponsesDriver
from app.llm.types import ApiType


def create_default_drivers() -> dict[ApiType, BaseDriver]:
    """创建全部 4 种内置底层协议驱动实例字典。"""
    return {
        "openai-completions": OpenAICompletionsDriver(),
        "openai-responses": OpenAIResponsesDriver(),
        "anthropic-messages": AnthropicMessagesDriver(),
        "google-genai": GoogleGenAIDriver(),
    }


API_DRIVERS: dict[ApiType, BaseDriver] = create_default_drivers()

__all__ = [
    "API_DRIVERS",
    "AnthropicMessagesDriver",
    "BaseDriver",
    "GoogleGenAIDriver",
    "OpenAICompletionsDriver",
    "OpenAIResponsesDriver",
    "StreamAccumulator",
    "clamp_max_tokens_to_context",
    "create_default_drivers",
    "detect_openai_compat",
    "estimate_context_input_tokens",
    "resolve_openai_compat",
]
