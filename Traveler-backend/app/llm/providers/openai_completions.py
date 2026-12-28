"""OpenAI Chat Completions 底层协议驱动（api_type="openai-completions"）。

完整对齐工程规格书第 5.2 节与 pi-ai-notes.md 第 2.1、3、6.4 节：
- OpenAICompletionsCompat 自动探测矩阵与显式 compat_json 覆盖；
- Assistant 正文纯字符串防护（防 NIM/DeepSeek 递归嵌套）与无文本 content 兜底；
- 强制先 reasoning 后 content、三路 reasoning 字段按序去重（reasoning_content / reasoning / reasoning_text）、
  兼容 OpenRouter reasoning_details 与 Copilot reasoning_opaque 签名回放；
- stream_options.include_usage、prompt_cache_key 64 字符截断、OpenRouter Claude 3 断点 cache_control；
- Usage 提取支持 chunk.usage / choice.usage、三路缓存读取字段，严格执行 input = prompt - cache_read - cache_write；
- 可选 json_schema 走原生 response_format Structured Output。
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any

import httpx

from app.llm.handoff import is_same_model_origin, prepare_messages_for_model
from app.llm.providers.base import DEFAULT_THINKING_BUDGETS, BaseDriver, StreamAccumulator
from app.llm.types import (
    AssistantMessage,
    ImageBlock,
    LLMContext,
    Message,
    ModelConfig,
    OpenAICompletionsCompat,
    ProviderConfig,
    StopReason,
    StreamDoneEvent,
    StreamErrorEvent,
    StreamEvent,
    StreamOptions,
    StreamStartEvent,
    TextBlock,
    TextDeltaEvent,
    TextEndEvent,
    TextStartEvent,
    ThinkingBlock,
    ThinkingDeltaEvent,
    ThinkingEndEvent,
    ThinkingLevel,
    ThinkingStartEvent,
    ToolCallBlock,
    ToolCallDeltaEvent,
    ToolCallEndEvent,
    ToolCallStartEvent,
    ToolDef,
    ToolResultMessage,
    UserMessage,
)
from app.llm.utils import (
    AbortError,
    clamp_openai_prompt_cache_key,
    normalize_json_schema_spec,
    parse_json_with_repair,
    sanitize_surrogates,
)

# 思考增量字段按优先级顺序查找，命中首个非空字段即 break 防止代理重复输出双份思考
REASONING_DELTA_FIELDS: tuple[str, ...] = ("reasoning_content", "reasoning", "reasoning_text")
_MIN_ANSWER_TOKENS = 1024


def detect_openai_compat(
    provider_id: str,
    base_url: str,
    model_name: str = "",
) -> OpenAICompletionsCompat:
    """根据 provider_id、base_url 与 model_name 自动探测 OpenAI 兼容端点默认能力矩阵。"""
    pid = provider_id.lower()
    url = base_url.lower()
    mid = model_name.lower()

    is_openai = pid == "openai" or "api.openai.com" in url
    is_deepseek = pid == "deepseek" or "deepseek.com" in url
    is_zai = pid in ("zai", "zai-coding-cn") or "api.z.ai" in url or "open.bigmodel.cn" in url
    is_moonshot = pid in ("moonshotai", "moonshotai-cn") or "api.moonshot." in url
    is_openrouter = pid == "openrouter" or "openrouter.ai" in url
    is_together = pid == "together" or "api.together.ai" in url or "api.together.xyz" in url
    is_grok = pid == "xai" or "api.x.ai" in url
    is_nvidia = pid == "nvidia" or "integrate.api.nvidia.com" in url
    is_cerebras = pid == "cerebras" or "api.cerebras.ai" in url
    is_ant_ling = pid == "ant-ling" or "ling.tbox.cn" in url
    is_cf_workers = "api.cloudflare.com/client/v4/accounts" in url and "/ai/" in url
    is_cf_gateway = "gateway.ai.cloudflare.com" in url
    is_chutes = "chutes.ai" in url
    is_opencode = pid == "opencode" or "opencode.ai" in url

    is_non_standard = (
        is_nvidia
        or is_cerebras
        or is_grok
        or is_together
        or is_chutes
        or is_deepseek
        or is_zai
        or is_moonshot
        or is_opencode
        or is_cf_workers
        or is_cf_gateway
        or is_ant_ling
    )
    use_max_tokens = (
        is_chutes
        or is_deepseek
        or is_moonshot
        or is_cf_gateway
        or is_together
        or is_nvidia
        or is_ant_ling
        or is_zai
    )

    if is_deepseek or is_ant_ling:
        thinking_format = "deepseek"
    elif is_zai:
        thinking_format = "zai"
    elif is_together:
        thinking_format = "together"
    elif is_openrouter:
        thinking_format = "openrouter"
    else:
        thinking_format = "openai"

    cache_control_format = "anthropic" if (is_openrouter and mid.startswith("anthropic/")) else None
    supports_long_cache = not (
        is_together or is_cf_workers or is_cf_gateway or is_nvidia or is_ant_ling
    )

    return OpenAICompletionsCompat(
        supports_developer_role=is_openai,
        supports_reasoning_effort=(
            not is_grok
            and not is_zai
            and not is_moonshot
            and not is_together
            and not is_cf_gateway
            and not is_nvidia
            and not is_ant_ling
        ),
        supports_stream_usage=True,
        max_tokens_field="max_tokens" if use_max_tokens else "max_completion_tokens",
        tool_call_id_format="openai_40" if is_openai else "default",
        supports_store=not is_non_standard,
        supports_finish_reason=True,
        thinking_format=thinking_format,
        requires_reasoning_content_on_assistant=is_deepseek,
        cache_control_format=cache_control_format,
        supports_long_cache_retention=supports_long_cache,
        send_session_affinity_headers=is_openrouter,
        session_affinity_format="openrouter" if is_openrouter else "openai",
    )


# pi-ai 风格 camelCase 兼容配置别名到标准 snake_case 字段的映射表
_COMPAT_CAMEL_ALIASES: dict[str, str] = {
    "supportsDeveloperRole": "supports_developer_role",
    "supportsReasoningEffort": "supports_reasoning_effort",
    "supportsUsageInStreaming": "supports_stream_usage",
    "supportsStreamUsage": "supports_stream_usage",
    "maxTokensField": "max_tokens_field",
    "toolCallIdFormat": "tool_call_id_format",
    "reasoningContentField": "reasoning_content_field",
    "supportsStore": "supports_store",
    "supportsFinishReason": "supports_finish_reason",
    "thinkingFormat": "thinking_format",
    "thinkingTokenBudgetField": "thinking_token_budget_field",
    "chatTemplateKwargs": "chat_template_kwargs",
    "requiresToolResultName": "requires_tool_result_name",
    "requiresAssistantAfterToolResult": "requires_assistant_after_tool_result",
    "requiresNonNullAssistantContent": "requires_non_null_assistant_content",
    "requiresToolsWithToolHistory": "requires_tools_with_tool_history",
    "requiresThinkingAsText": "requires_thinking_as_text",
    "requiresReasoningContentOnAssistantMessages": "requires_reasoning_content_on_assistant",
    "requiresReasoningContentOnAssistant": "requires_reasoning_content_on_assistant",
    "cacheControlFormat": "cache_control_format",
    "promptCacheKeyMode": "prompt_cache_key_mode",
    "supportsLongCacheRetention": "supports_long_cache_retention",
    "sendSessionAffinityHeaders": "send_session_affinity_headers",
    "sessionAffinityFormat": "session_affinity_format",
    "supportsStrictMode": "supports_strict_mode",
    "zaiToolStream": "zai_tool_stream",
    "preferLongCache": "prefer_long_cache",
    "cacheReadPricePerM": "cache_read_price_per_m",
    "cacheWritePricePerM": "cache_write_price_per_m",
    "openRouterRouting": "openrouter_routing",
    "vllmPriority": "vllm_priority",
    "extraBody": "extra_body",
}


def resolve_openai_compat(provider: ProviderConfig, model: ModelConfig) -> OpenAICompletionsCompat:
    """将自动探测结果与 provider.compat_json 中的显式配置合并（显式配置优先，完整兼容 pi-ai 驼峰别名）。"""
    detected = detect_openai_compat(provider.id, provider.base_url, model.model_name)
    raw_override = dict(provider.compat_json or {})

    # 统一映射 pi-ai 风格 camelCase 别名（显式 snake_case 键优先级更高）
    for camel_key, snake_key in _COMPAT_CAMEL_ALIASES.items():
        if camel_key in raw_override and snake_key not in raw_override:
            raw_override[snake_key] = raw_override[camel_key]

    if (
        raw_override.get("supports_thinking_token_budget")
        or raw_override.get("supportsThinkingTokenBudget")
    ) and "thinking_token_budget_field" not in raw_override:
        raw_override["thinking_token_budget_field"] = "thinking_token_budget"

    # 兼容 pi-ai 已废弃别名 thinkingFormat="ant-ling"
    if raw_override.get("thinking_format") == "ant-ling":
        raw_override["thinking_format"] = "deepseek"

    merged_data = detected.model_dump()
    for key, val in raw_override.items():
        if key in merged_data and val is not None:
            merged_data[key] = val
    return OpenAICompletionsCompat.model_validate(merged_data)


def _normalize_completions_url(base_url: str) -> str:
    """标准化 OpenAI Chat Completions 接口地址。"""
    stripped = base_url.rstrip("/")
    if stripped.endswith("/chat/completions"):
        return stripped
    return f"{stripped}/chat/completions"


def _clamp_thinking_budget(budget: int, max_tokens: int) -> int:
    """将思考预算裁剪至安全区间，为正文回答预留至少 1024 Token 空间。"""
    if max_tokens <= _MIN_ANSWER_TOKENS:
        return max(0, max_tokens // 2)
    return max(1024, min(budget, max_tokens - _MIN_ANSWER_TOKENS))


def _eval_chat_template_kwargs(
    template: dict[str, Any],
    *,
    enabled: bool,
    effort: str,
    budget: int,
) -> dict[str, Any]:
    """求值 compat.chat_template_kwargs 中的 $var 占位变量。"""
    resolved: dict[str, Any] = {}
    for key, val in template.items():
        if isinstance(val, dict) and "$var" in val:
            if not enabled and val.get("omitWhenOff"):
                continue
            var_name = val["$var"]
            if var_name == "thinking.enabled":
                resolved[key] = enabled
            elif var_name == "thinking.effort":
                resolved[key] = effort
            elif var_name == "thinking.budget":
                resolved[key] = budget
        else:
            resolved[key] = val
    return resolved


def _apply_thinking_signature_to_assistant(
    assistant_msg: dict[str, Any],
    block: ThinkingBlock,
    compat: OpenAICompletionsCompat,
) -> None:
    """将同源 ThinkingBlock 的签名或内容还原到回放 assistant 消息的协议字段。"""
    sig = block.thinking_signature
    if sig:
        stripped = sig.strip()
        if stripped.startswith("["):
            try:
                details = json.loads(stripped)
                if isinstance(details, list):
                    assistant_msg["reasoning_details"] = details
                    return
            except json.JSONDecodeError:
                pass
        if stripped.startswith("{"):
            try:
                opaque_obj = json.loads(stripped)
                if isinstance(opaque_obj, dict) and "reasoning_opaque" in opaque_obj:
                    assistant_msg["reasoning_opaque"] = opaque_obj["reasoning_opaque"]
                    field_name = opaque_obj.get("field") or compat.reasoning_content_field
                    if field_name and block.thinking:
                        assistant_msg[field_name] = block.thinking
                    return
            except json.JSONDecodeError:
                pass

    field_name = compat.reasoning_content_field or (
        sig if sig in REASONING_DELTA_FIELDS else "reasoning_content"
    )
    if block.thinking:
        existing = assistant_msg.get(field_name)
        assistant_msg[field_name] = f"{existing}\n{block.thinking}" if existing else block.thinking


def _apply_openrouter_anthropic_cache_control(
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    cache_control: dict[str, Any],
) -> None:
    """为 OpenRouter 上的 Anthropic Claude 模型按 3 断点策略注入 cache_control。"""
    # 断点 1：首位 system / developer 消息
    for msg in messages:
        if msg.get("role") in ("system", "developer"):
            content = msg.get("content")
            if isinstance(content, str) and content:
                msg["content"] = [{"type": "text", "text": content, "cache_control": dict(cache_control)}]
            elif isinstance(content, list) and content:
                last_part = content[-1]
                if isinstance(last_part, dict):
                    last_part["cache_control"] = dict(cache_control)
            break

    # 断点 2：最后一个 tool 定义
    if tools:
        last_tool = tools[-1]
        if isinstance(last_tool, dict):
            last_tool["cache_control"] = dict(cache_control)

    # 断点 3：倒数第一条含文本内容的对话消息（user / assistant / tool）
    for msg in reversed(messages):
        if msg.get("role") not in ("user", "assistant", "tool"):
            continue
        content = msg.get("content")
        if isinstance(content, str) and content:
            msg["content"] = [{"type": "text", "text": content, "cache_control": dict(cache_control)}]
            break
        if isinstance(content, list):
            for part in reversed(content):
                if isinstance(part, dict) and part.get("type") == "text":
                    part["cache_control"] = dict(cache_control)
                    return


def _map_finish_reason(raw_reason: str | None) -> StopReason:
    """将 OpenAI Chat Completions 的 finish_reason 映射为统一 StopReason。"""
    if raw_reason == "length":
        return "length"
    if raw_reason in ("tool_calls", "function_call"):
        return "tool_use"
    if raw_reason in ("content_filter", "error"):
        return "error"
    return "stop"


@dataclass
class _ReasoningStreamState:
    """追踪单次流中的思考块及其 reasoning_details / reasoning_opaque 状态。"""

    content_index: int | None = None
    field_name: str | None = None
    # 按 (index_or_pos, type, seq_disambiguator) 隔离，防止不同类型推理块互相覆盖
    details_by_key: dict[tuple[int, str, int], dict[str, Any]] = field(default_factory=dict)
    next_encrypted_seq: int = 0
    opaque: str | None = None


@dataclass
class _ToolCallStreamSlot:
    """追踪并发流式工具调用的内部索引映射。"""

    content_index: int
    call_id: str
    name: str


class OpenAICompletionsDriver(BaseDriver):
    """OpenAI Chat Completions 兼容协议驱动。"""

    api_type = "openai-completions"

    def build_request(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> tuple[str, dict[str, str], dict[str, Any], OpenAICompletionsCompat]:
        """构造请求 URL、请求头、JSON 请求体与最终生效的 compat 配置。"""
        compat = resolve_openai_compat(provider, model)
        cleaned_messages = prepare_messages_for_model(
            context.messages,
            model,
            self.api_type,
            compat=compat,
            base_url=provider.base_url,
            enforce_strict_alternation=False,
        )

        wire_messages = self._convert_messages(
            context.system_prompt,
            cleaned_messages,
            model,
            compat,
        )
        max_tokens = self.resolve_clamped_max_tokens(model, context, options)
        cache_retention = self.resolve_cache_retention(
            model,
            options,
            prefer_long_cache=compat.prefer_long_cache,
        )
        thinking_level = self.resolve_thinking_level(model, options)

        body: dict[str, Any] = {
            "model": model.model_name,
            "messages": wire_messages,
            "stream": True,
        }

        if compat.supports_stream_usage:
            body["stream_options"] = {"include_usage": True}

        if compat.supports_store:
            body["store"] = False

        max_field = compat.max_tokens_field or "max_completion_tokens"
        body[max_field] = max_tokens

        if options.temperature is not None:
            body["temperature"] = options.temperature
        # OpenAI o1/o3/o4 推理系列严格限制部分采样参数，其余模型按需安全透传
        _lower_m = model.model_name.lower()
        _is_strict_o_series = (
            model.supports_reasoning
            and thinking_level != "off"
            and (_lower_m.startswith(("o1", "o3", "o4")) or "/o1" in _lower_m or "/o3" in _lower_m or "/o4" in _lower_m)
        )
        if not _is_strict_o_series:
            if options.top_p is not None:
                body["top_p"] = options.top_p
            if options.frequency_penalty is not None:
                body["frequency_penalty"] = options.frequency_penalty
            if options.presence_penalty is not None:
                body["presence_penalty"] = options.presence_penalty

        # 工具定义
        has_tool_history = any(
            isinstance(m, ToolResultMessage)
            or (isinstance(m, AssistantMessage) and any(isinstance(b, ToolCallBlock) for b in m.content))
            for m in cleaned_messages
        )
        wire_tools: list[dict[str, Any]] | None = None
        if context.tools:
            wire_tools = [self._convert_tool(t, compat) for t in context.tools]
            body["tools"] = wire_tools
            if options.tool_choice is not None:
                body["tool_choice"] = self._convert_tool_choice(options.tool_choice)
            if compat.zai_tool_stream:
                body["tool_stream"] = True
        elif compat.requires_tools_with_tool_history and has_tool_history:
            wire_tools = []
            body["tools"] = wire_tools

        # Prompt Cache 策略
        is_openai_url = "api.openai.com" in provider.base_url.lower()
        if cache_retention != "none" and options.session_id:
            if compat.prompt_cache_key_mode == "enabled" or (
                compat.prompt_cache_key_mode == "auto"
                and (
                    is_openai_url
                    or (cache_retention == "long" and bool(compat.supports_long_cache_retention))
                )
            ):
                body["prompt_cache_key"] = clamp_openai_prompt_cache_key(options.session_id)
        if cache_retention == "long" and compat.supports_long_cache_retention and compat.cache_control_format != "anthropic":
            body["prompt_cache_retention"] = "24h"

        if compat.cache_control_format == "anthropic" and cache_retention != "none":
            cc: dict[str, Any] = {"type": "ephemeral"}
            if cache_retention == "long" and compat.supports_long_cache_retention:
                cc["ttl"] = "1h"
            _apply_openrouter_anthropic_cache_control(wire_messages, wire_tools, cc)

        # Thinking / Reasoning 参数注入
        if model.supports_reasoning:
            self._apply_thinking_params(body, thinking_level, max_tokens, options, compat)

        # 原生 JSON Schema / JSON Object Structured Output（按模型检测到的能力模式优先选择）
        if options.json_schema is not None:
            json_mode = options.json_output_mode_override or model.json_output_mode
            if json_mode == "prompt":
                pass
            elif json_mode in ("json_object", "tool_forcing"):
                body["response_format"] = {"type": "json_object"}
            else:
                schema_name, schema_body, strict = normalize_json_schema_spec(
                    options.json_schema,
                    default_name=options.json_schema_name,
                )
                body["response_format"] = {
                    "type": "json_schema",
                    "json_schema": {
                        "name": schema_name,
                        "schema": schema_body,
                        "strict": strict,
                    },
                }

        # 路由与调度器参数
        if compat.openrouter_routing:
            body["provider"] = compat.openrouter_routing
        if compat.vllm_priority is not None:
            body["priority"] = compat.vllm_priority

        # 末尾覆写自定义采样/扩展字段
        if compat.extra_body:
            body.update(compat.extra_body)

        # 请求头组装
        api_key = self.resolve_api_key(provider)
        default_headers: dict[str, str | None] = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
        }
        if api_key:
            default_headers["Authorization"] = f"Bearer {api_key}"
        if compat.send_session_affinity_headers and options.session_id and cache_retention != "none":
            if compat.session_affinity_format == "openrouter":
                default_headers["x-session-id"] = options.session_id
            elif compat.session_affinity_format == "openai-nosession":
                default_headers["x-client-request-id"] = options.session_id
                default_headers["x-session-affinity"] = options.session_id
            else:
                default_headers["session_id"] = options.session_id
                default_headers["x-client-request-id"] = options.session_id
                default_headers["x-session-affinity"] = options.session_id

        headers = self.build_headers(default_headers, provider, options)
        url = _normalize_completions_url(provider.base_url)
        return url, headers, body, compat

    def _apply_thinking_params(
        self,
        body: dict[str, Any],
        thinking_level: ThinkingLevel,
        max_tokens: int,
        options: StreamOptions,
        compat: OpenAICompletionsCompat,
    ) -> None:
        """根据 thinking_format 注入协议对应的推理开关、档位与预算参数。"""
        enabled = thinking_level != "off"
        fmt = compat.thinking_format or "openai"
        # OpenAI reasoning_effort 将 xhigh/max 统一映射至 high（除非上游支持 xhigh）
        effort = "high" if thinking_level in ("xhigh", "max") else thinking_level
        raw_budget = (
            options.thinking_budget_tokens
            if options.thinking_budget_tokens is not None
            else DEFAULT_THINKING_BUDGETS.get(
                thinking_level,
                DEFAULT_THINKING_BUDGETS["high"] if enabled else 0,
            )
        )
        clamped_budget = _clamp_thinking_budget(raw_budget, max_tokens) if enabled else 0

        if fmt == "openai":
            if enabled and compat.supports_reasoning_effort:
                body["reasoning_effort"] = effort
        elif fmt == "openrouter":
            body["reasoning"] = {"effort": effort if enabled else "none"}
        elif fmt == "deepseek":
            body["thinking"] = {"type": "enabled" if enabled else "disabled"}
            if enabled and compat.supports_reasoning_effort:
                body["reasoning_effort"] = effort
        elif fmt == "zai":
            if enabled:
                body["thinking"] = {"type": "enabled", "clear_thinking": False}
            else:
                body["thinking"] = {"type": "disabled"}
            if enabled and compat.supports_reasoning_effort:
                body["reasoning_effort"] = effort
        elif fmt == "together":
            body["reasoning"] = {"enabled": enabled}
            if enabled and compat.supports_reasoning_effort:
                body["reasoning_effort"] = effort
        elif fmt == "qwen":
            body["enable_thinking"] = enabled
            if enabled and compat.supports_reasoning_effort:
                body["reasoning_effort"] = effort
        elif fmt == "qwen-chat-template":
            body["chat_template_kwargs"] = {
                "enable_thinking": enabled,
                "preserve_thinking": True,
            }
        elif fmt == "chat-template":
            template = compat.chat_template_kwargs or {}
            body["chat_template_kwargs"] = _eval_chat_template_kwargs(
                template,
                enabled=enabled,
                effort=effort,
                budget=clamped_budget,
            )
        elif fmt == "string-thinking":
            body["thinking"] = effort if enabled else "none"

        if enabled and compat.thinking_token_budget_field and clamped_budget > 0:
            body[compat.thinking_token_budget_field] = clamped_budget

    @staticmethod
    def _convert_tool(tool: ToolDef, compat: OpenAICompletionsCompat) -> dict[str, Any]:
        """转换统一 ToolDef 为 OpenAI function tool 结构。"""
        fn_def: dict[str, Any] = {
            "name": tool.name,
            "description": tool.description,
            "parameters": tool.parameters,
        }
        if compat.supports_strict_mode:
            fn_def["strict"] = tool.strict
        return {"type": "function", "function": fn_def}

    @staticmethod
    def _convert_tool_choice(choice: str | dict[str, Any]) -> str | dict[str, Any]:
        """归一化 tool_choice 参数格式。"""
        if isinstance(choice, str):
            return choice
        if choice.get("type") == "tool" and "name" in choice:
            return {"type": "function", "function": {"name": choice["name"]}}
        return choice

    def _convert_messages(
        self,
        system_prompt: str,
        messages: list[Message],
        model: ModelConfig,
        compat: OpenAICompletionsCompat,
    ) -> list[dict[str, Any]]:
        """将清洗后的消息序列转换为 OpenAI Chat Completions wire messages。"""
        out: list[dict[str, Any]] = []
        clean_sys = sanitize_surrogates(system_prompt)
        if clean_sys:
            sys_role = (
                "developer"
                if (model.supports_reasoning and compat.supports_developer_role)
                else "system"
            )
            out.append({"role": sys_role, "content": clean_sys})

        idx = 0
        total = len(messages)
        while idx < total:
            msg = messages[idx]
            if isinstance(msg, UserMessage):
                if (
                    compat.requires_assistant_after_tool_result
                    and out
                    and out[-1].get("role") == "tool"
                ):
                    out.append({"role": "assistant", "content": "I have processed the tool results."})
                wire_user = self._convert_user_message(msg)
                if wire_user is not None:
                    out.append(wire_user)
                idx += 1
                continue

            if isinstance(msg, AssistantMessage):
                wire_asst = self._convert_assistant_message(msg, model, compat)
                if wire_asst is not None:
                    out.append(wire_asst)
                idx += 1
                continue

            if isinstance(msg, ToolResultMessage):
                # 连续多条 ToolResultMessage 逐条转为 role="tool"，图片聚合外挂至后续 user 消息
                attached_images: list[ImageBlock] = []
                while idx < total and isinstance(messages[idx], ToolResultMessage):
                    tr = messages[idx]
                    assert isinstance(tr, ToolResultMessage)
                    text_parts: list[str] = []
                    for block in tr.content:
                        if isinstance(block, TextBlock):
                            text_parts.append(block.text)
                        elif isinstance(block, ImageBlock) and model.supports_vision:
                            attached_images.append(block)
                    if text_parts:
                        tool_text = "\n".join(text_parts)
                    elif attached_images:
                        tool_text = "(see attached image)"
                    else:
                        tool_text = "(no tool output)"

                    tool_msg: dict[str, Any] = {
                        "role": "tool",
                        "tool_call_id": tr.tool_call_id,
                        "content": tool_text,
                    }
                    if compat.requires_tool_result_name:
                        tool_msg["name"] = tr.tool_name
                    out.append(tool_msg)
                    idx += 1

                if attached_images:
                    if compat.requires_assistant_after_tool_result:
                        out.append(
                            {"role": "assistant", "content": "I have processed the tool results."}
                        )
                    img_parts: list[dict[str, Any]] = [
                        {"type": "text", "text": "Attached image(s) from tool result:"}
                    ]
                    for img in attached_images:
                        img_parts.append(
                            {
                                "type": "image_url",
                                "image_url": {"url": f"data:{img.mime_type};base64,{img.data}"},
                            }
                        )
                    out.append({"role": "user", "content": img_parts})
                continue

            idx += 1

        return out

    @staticmethod
    def _convert_user_message(msg: UserMessage) -> dict[str, Any] | None:
        """转换 UserMessage，纯文本发字符串，含图片时发 content parts 数组。"""
        if isinstance(msg.content, str):
            return {"role": "user", "content": msg.content} if msg.content else None

        has_image = any(isinstance(b, ImageBlock) for b in msg.content)
        if not has_image:
            joined = "\n".join(b.text for b in msg.content if isinstance(b, TextBlock) and b.text)
            return {"role": "user", "content": joined} if joined else None

        parts: list[dict[str, Any]] = []
        for block in msg.content:
            if isinstance(block, TextBlock) and block.text:
                parts.append({"type": "text", "text": block.text})
            elif isinstance(block, ImageBlock):
                parts.append(
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:{block.mime_type};base64,{block.data}"},
                    }
                )
        return {"role": "user", "content": parts} if parts else None

    @staticmethod
    def _convert_assistant_message(
        msg: AssistantMessage,
        model: ModelConfig,
        compat: OpenAICompletionsCompat,
    ) -> dict[str, Any] | None:
        """转换 AssistantMessage，严格保持正文为纯字符串以防兼容端点递归嵌套。"""
        same_model = is_same_model_origin(msg, model, "openai-completions")
        text_parts: list[str] = []
        thinking_blocks: list[ThinkingBlock] = []
        tool_calls: list[dict[str, Any]] = []

        for block in msg.content:
            if isinstance(block, TextBlock):
                if block.text:
                    text_parts.append(block.text)
            elif isinstance(block, ThinkingBlock) and same_model:
                thinking_blocks.append(block)
            elif isinstance(block, ToolCallBlock):
                tool_calls.append(
                    {
                        "id": block.id,
                        "type": "function",
                        "function": {
                            "name": block.name,
                            "arguments": json.dumps(block.arguments, ensure_ascii=False),
                        },
                    }
                )

        if not text_parts and not tool_calls and not thinking_blocks:
            return None

        assistant_wire: dict[str, Any] = {"role": "assistant"}

        if compat.requires_thinking_as_text and thinking_blocks:
            # 源码规范：requiresThinkingAsText 不包 <thinking> 标签以防模型模仿
            content_parts: list[dict[str, Any]] = []
            for tb in thinking_blocks:
                if tb.thinking:
                    content_parts.append({"type": "text", "text": tb.thinking})
            for tp in text_parts:
                content_parts.append({"type": "text", "text": tp})
            assistant_wire["content"] = content_parts if content_parts else ""
        else:
            if text_parts:
                # 强制纯字符串，防范 NIM / DeepSeek 将数组字面回显导致递归嵌套
                assistant_wire["content"] = "\n".join(text_parts)
            else:
                non_null = (
                    compat.requires_assistant_after_tool_result
                    or compat.requires_non_null_assistant_content
                )
                assistant_wire["content"] = "" if non_null else None

            for tb in thinking_blocks:
                _apply_thinking_signature_to_assistant(assistant_wire, tb, compat)

        if tool_calls:
            assistant_wire["tool_calls"] = tool_calls

        if compat.requires_reasoning_content_on_assistant and model.supports_reasoning:
            rc_field = compat.reasoning_content_field or "reasoning_content"
            if rc_field not in assistant_wire:
                assistant_wire[rc_field] = ""

        return assistant_wire

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        """执行 OpenAI Chat Completions 流式请求并产出无 partial 膨胀的标准 StreamEvent。"""
        url, headers, body, compat = self.build_request(provider, model, context, options)
        acc = StreamAccumulator(
            provider_id=provider.id,
            api_type=self.api_type,
            model_name=model.model_name,
        )
        compat_dict = compat.model_dump()

        reasoning_state = _ReasoningStreamState()
        text_index: int | None = None
        text_closed = False
        tool_slots_by_index: dict[int, _ToolCallStreamSlot] = {}
        tool_slots_by_id: dict[str, _ToolCallStreamSlot] = {}
        closed_tool_indices: set[int] = set()
        saw_finish_reason = False
        stop_reason: StopReason = "stop"

        def _close_reasoning() -> ThinkingEndEvent | None:
            if reasoning_state.content_index is None:
                return None
            idx = reasoning_state.content_index
            entry = acc.get_entry(idx)
            if entry.closed:
                return None
            sig: str | None = None
            if reasoning_state.details_by_key:
                ordered_details = [
                    detail
                    for _, detail in sorted(
                        reasoning_state.details_by_key.items(),
                        key=lambda kv: kv[0][0],
                    )
                ]
                sig = json.dumps(ordered_details, ensure_ascii=False)
            elif reasoning_state.opaque:
                sig = json.dumps(
                    {
                        "field": reasoning_state.field_name,
                        "reasoning_opaque": reasoning_state.opaque,
                    },
                    ensure_ascii=False,
                )
            elif reasoning_state.field_name:
                sig = reasoning_state.field_name
            acc.finish_thinking(idx, signature=sig)
            return ThinkingEndEvent(content_index=idx)

        def _close_text() -> TextEndEvent | None:
            nonlocal text_closed
            if text_index is None or text_closed:
                return None
            acc.finish_text(text_index)
            text_closed = True
            return TextEndEvent(content_index=text_index)

        try:
            response = await self.open_sse_stream(
                client,
                url,
                headers=headers,
                json_body=body,
                options=options,
            )
            yield StreamStartEvent()

            async for sse_ev in self.iter_sse_events(response, options.abort_event):
                raw_data = sse_ev.data.strip()
                if not raw_data:
                    continue
                if raw_data == "[DONE]":
                    break

                try:
                    chunk = parse_json_with_repair(raw_data)
                except Exception as exc:
                    raise RuntimeError(f"OpenAI Completions SSE JSON 解析失败: {exc}") from exc

                if not isinstance(chunk, dict):
                    continue

                if "error" in chunk and chunk["error"]:
                    err_val = chunk["error"]
                    err_msg = (
                        err_val.get("message", str(err_val))
                        if isinstance(err_val, dict)
                        else str(err_val)
                    )
                    raise RuntimeError(f"上游流式错误: {err_msg}")

                if chunk.get("id") and not acc.response_id:
                    acc.response_id = str(chunk["id"])

                # 提取顶层 usage
                if isinstance(chunk.get("usage"), dict):
                    self._extract_usage(chunk["usage"], acc)

                choices = chunk.get("choices")
                if not isinstance(choices, list) or not choices:
                    continue

                choice = choices[0]
                if not isinstance(choice, dict):
                    continue

                # 兼容 Moonshot 等将 usage 放在 choice 下的实现
                if isinstance(choice.get("usage"), dict):
                    self._extract_usage(choice["usage"], acc)

                delta = choice.get("delta")
                if isinstance(delta, dict):
                    # 1. 强制先处理 reasoning 再处理 content
                    reasoning_text, matched_field = self._extract_reasoning_delta(
                        delta, reasoning_state
                    )
                    if reasoning_text or (
                        reasoning_state.content_index is None
                        and (delta.get("reasoning_details") or delta.get("reasoning_opaque"))
                    ):
                        if reasoning_state.content_index is None:
                            reasoning_state.content_index = acc.start_thinking()
                            yield ThinkingStartEvent(content_index=reasoning_state.content_index)
                        if matched_field and not reasoning_state.field_name:
                            reasoning_state.field_name = matched_field
                        if reasoning_text:
                            acc.append_thinking(reasoning_state.content_index, reasoning_text)
                            yield ThinkingDeltaEvent(
                                content_index=reasoning_state.content_index,
                                delta=reasoning_text,
                            )

                    # 2. 处理正文 content
                    content_delta = delta.get("content")
                    if isinstance(content_delta, str) and content_delta:
                        end_ev = _close_reasoning()
                        if end_ev is not None:
                            yield end_ev
                        if text_index is None:
                            text_index = acc.start_text()
                            yield TextStartEvent(content_index=text_index)
                        acc.append_text(text_index, content_delta)
                        yield TextDeltaEvent(content_index=text_index, delta=content_delta)

                    # 3. 处理并发 tool_calls
                    tc_deltas = delta.get("tool_calls")
                    if isinstance(tc_deltas, list) and tc_deltas:
                        end_r = _close_reasoning()
                        if end_r is not None:
                            yield end_r
                        end_t = _close_text()
                        if end_t is not None:
                            yield end_t

                        for tc_delta in tc_deltas:
                            if not isinstance(tc_delta, dict):
                                continue
                            tc_idx = tc_delta.get("index")
                            tc_id = tc_delta.get("id")
                            fn = tc_delta.get("function") or {}
                            fn_name = fn.get("name") or ""
                            fn_args = fn.get("arguments") or ""

                            slot: _ToolCallStreamSlot | None = None
                            if isinstance(tc_idx, int) and tc_idx in tool_slots_by_index:
                                slot = tool_slots_by_index[tc_idx]
                            elif isinstance(tc_id, str) and tc_id in tool_slots_by_id:
                                slot = tool_slots_by_id[tc_id]

                            if slot is None:
                                resolved_id = (
                                    str(tc_id)
                                    if tc_id
                                    else f"call_{tc_idx if tc_idx is not None else len(tool_slots_by_index)}"
                                )
                                c_idx = acc.start_tool_call(resolved_id, str(fn_name))
                                slot = _ToolCallStreamSlot(
                                    content_index=c_idx,
                                    call_id=resolved_id,
                                    name=str(fn_name),
                                )
                                if isinstance(tc_idx, int):
                                    tool_slots_by_index[tc_idx] = slot
                                tool_slots_by_id[resolved_id] = slot
                                yield ToolCallStartEvent(
                                    content_index=c_idx,
                                    id=resolved_id,
                                    name=str(fn_name),
                                )
                            else:
                                if tc_id and not slot.call_id:
                                    slot.call_id = str(tc_id)
                                    acc.update_tool_call_meta(slot.content_index, call_id=slot.call_id)
                                if fn_name and not slot.name:
                                    slot.name = str(fn_name)
                                    acc.update_tool_call_meta(slot.content_index, name=slot.name)

                            if isinstance(fn_args, str) and fn_args:
                                acc.append_tool_call_args(slot.content_index, fn_args)
                                yield ToolCallDeltaEvent(
                                    content_index=slot.content_index,
                                    delta=fn_args,
                                )

                raw_finish = choice.get("finish_reason")
                if raw_finish:
                    saw_finish_reason = True
                    acc.raw_stop_reason = str(raw_finish)
                    stop_reason = _map_finish_reason(str(raw_finish))

            # 收尾关闭全部未闭合内容块
            end_r = _close_reasoning()
            if end_r is not None:
                yield end_r
            end_t = _close_text()
            if end_t is not None:
                yield end_t

            seen_cidx: set[int] = set()
            ordered_slots: list[_ToolCallStreamSlot] = []
            for slot in [*tool_slots_by_index.values(), *tool_slots_by_id.values()]:
                if slot.content_index not in seen_cidx:
                    seen_cidx.add(slot.content_index)
                    ordered_slots.append(slot)
            for slot in ordered_slots:
                if slot.content_index not in closed_tool_indices:
                    block = acc.finish_tool_call(slot.content_index)
                    closed_tool_indices.add(slot.content_index)
                    yield ToolCallEndEvent(content_index=slot.content_index, tool_call=block)

            if not saw_finish_reason:
                if compat.supports_finish_reason:
                    raise RuntimeError("OpenAI Completions 流异常终止：未收到 finish_reason")
                stop_reason = "tool_use" if acc.has_tool_calls() else "stop"

            # 若包含工具调用且上游误报 stop，规范化为 tool_use
            if acc.has_tool_calls() and stop_reason == "stop":
                stop_reason = "tool_use"

            if stop_reason == "error":
                err_msg = f"模型因 {acc.raw_stop_reason or 'error'} 终止输出"
                final_msg = acc.build_assistant_message(
                    model=model,
                    stop_reason="error",
                    compat=compat_dict,
                    error_message=err_msg,
                )
                yield StreamErrorEvent(
                    stop_reason="error",
                    error_message=err_msg,
                    message=final_msg,
                )
                return

            final_stop: Any = stop_reason if stop_reason in ("stop", "length", "tool_use") else "stop"
            final_msg = acc.build_assistant_message(
                model=model,
                stop_reason=final_stop,
                compat=compat_dict,
            )
            yield StreamDoneEvent(
                stop_reason=final_stop,
                message=final_msg,
                usage=final_msg.usage.model_copy(),
            )
        except (AbortError, asyncio.CancelledError) as exc:
            err_msg = str(exc) or "请求已中断"
            partial_msg = acc.build_assistant_message(
                model=model,
                stop_reason="aborted",
                compat=compat_dict,
                error_message=err_msg,
                include_incomplete=True,
            )
            yield StreamErrorEvent(
                stop_reason="aborted",
                error_message=err_msg,
                message=partial_msg,
            )
        except Exception as exc:
            err_msg = str(exc) or exc.__class__.__name__
            partial_msg = acc.build_assistant_message(
                model=model,
                stop_reason="error",
                compat=compat_dict,
                error_message=err_msg,
                include_incomplete=True,
            )
            yield StreamErrorEvent(
                stop_reason="error",
                error_message=err_msg,
                message=partial_msg,
            )

    @staticmethod
    def _extract_reasoning_delta(
        delta: dict[str, Any],
        state: _ReasoningStreamState,
    ) -> tuple[str, str | None]:
        """按优先级抽取思考增量并聚合 reasoning_details / reasoning_opaque，严防重复计入。"""
        opaque = delta.get("reasoning_opaque")
        if isinstance(opaque, str) and opaque:
            state.opaque = opaque

        # OpenRouter reasoning_details 增量聚合：保留 signature 并按 (index_or_pos, type) 隔离
        details = delta.get("reasoning_details")
        detail_text_parts: list[str] = []
        if isinstance(details, list):
            for idx_pos, item in enumerate(details):
                if not isinstance(item, dict):
                    continue
                raw_idx = item.get("index")
                has_explicit_idx = isinstance(raw_idx, int)
                item_idx = int(raw_idx) if has_explicit_idx else idx_pos
                item_type = str(item.get("type") or "")

                # 多个无 index 的独立 reasoning.encrypted 块各自独立存放，避免后块覆写前块
                disambiguator = 0
                if item_type == "reasoning.encrypted" and not has_explicit_idx:
                    base_key = (item_idx, item_type, 0)
                    prev_enc = state.details_by_key.get(base_key)
                    if (
                        prev_enc is not None
                        and prev_enc.get("data")
                        and item.get("data")
                        and prev_enc.get("data") != item.get("data")
                    ):
                        state.next_encrypted_seq += 1
                        disambiguator = state.next_encrypted_seq

                slot_key = (item_idx, item_type, disambiguator)
                existing = state.details_by_key.get(slot_key)
                if existing is None:
                    existing = dict(item)
                    if item_type == "reasoning.text" and existing.get("text") is None:
                        existing["text"] = ""
                    state.details_by_key[slot_key] = existing
                else:
                    if isinstance(item.get("text"), str):
                        existing["text"] = str(existing.get("text") or "") + item["text"]
                    if isinstance(item.get("summary"), str):
                        existing["summary"] = str(existing.get("summary") or "") + item["summary"]
                    if isinstance(item.get("data"), str):
                        existing["data"] = item["data"]
                    if isinstance(item.get("signature"), str) and item["signature"]:
                        if not existing.get("signature"):
                            existing["signature"] = item["signature"]
                        elif item["signature"] != existing["signature"]:
                            existing["signature"] = str(existing["signature"]) + item["signature"]
                    if item.get("id") and not existing.get("id"):
                        existing["id"] = item["id"]
                    if item.get("format") and not existing.get("format"):
                        existing["format"] = item["format"]
                if isinstance(item.get("text"), str) and item["text"]:
                    detail_text_parts.append(item["text"])
                elif isinstance(item.get("summary"), str) and item["summary"]:
                    detail_text_parts.append(item["summary"])

        # 三路 reasoning 字段按序取第一个非空字符串并立即 break
        for field_name in REASONING_DELTA_FIELDS:
            val = delta.get(field_name)
            if isinstance(val, str) and val:
                return val, field_name

        if detail_text_parts:
            return "".join(detail_text_parts), None
        return "", None

    @staticmethod
    def _extract_usage(raw_usage: dict[str, Any], acc: StreamAccumulator) -> None:
        """提取 OpenAI Completions 用量，兼容三路缓存命中字段并严格扣除缓存避免重复计费。"""
        prompt_tokens = int(raw_usage.get("prompt_tokens") or 0)
        completion_tokens = int(raw_usage.get("completion_tokens") or 0)

        prompt_details = raw_usage.get("prompt_tokens_details")
        if not isinstance(prompt_details, dict):
            prompt_details = {}
        completion_details = raw_usage.get("completion_tokens_details")
        if not isinstance(completion_details, dict):
            completion_details = {}

        # 三路缓存读取回退：OpenAI/OpenRouter -> DeepSeek -> Kimi
        cache_read = prompt_details.get("cached_tokens")
        if cache_read is None:
            cache_read = raw_usage.get("prompt_cache_hit_tokens")
        if cache_read is None:
            cache_read = raw_usage.get("cached_tokens")
        cache_read_int = int(cache_read or 0)

        cache_write_int = int(prompt_details.get("cache_write_tokens") or 0)
        non_cached_input = max(0, prompt_tokens - cache_read_int - cache_write_int)

        reasoning_tokens = int(
            completion_details.get("reasoning_tokens")
            or raw_usage.get("reasoning_tokens")
            or 0
        )

        acc.usage.input = non_cached_input
        acc.usage.output = completion_tokens
        acc.usage.cache_read = cache_read_int
        acc.usage.cache_write = cache_write_int
        acc.usage.reasoning = reasoning_tokens
        acc.usage.total_tokens = (
            non_cached_input + completion_tokens + cache_read_int + cache_write_int
        )
