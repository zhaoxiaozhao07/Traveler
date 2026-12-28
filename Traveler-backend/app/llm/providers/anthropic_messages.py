"""Anthropic Messages 底层协议驱动（api_type="anthropic-messages"）。

完整对齐 pi-ai-notes.md 第 2.3 节与工程规格要求：
- 精准 3 断点 cache_control（system 末块、tools 末工具、最后一条 user 消息末块），
  short 发 ephemeral、long 发 ttl: "1h"；
- Adaptive 与 Budget 双思考体制，且严格执行 thinking 与 temperature 互斥防护；
- message_start + message_delta 两阶段 Usage 更新（仅非 null 字段覆写），
  且严格遵守 Anthropic 计费语义：input_tokens 本身不含缓存，绝不做减法，同时提取 cache_write_1h；
- 错误工具结果图片拆分（is_error=true 时图片拆至同条 user 消息尾部）；
- ThinkingBlock 签名缺失默认降级为 text 块防 400 invalid signature；
- 支持 json_schema（优先 compat.supports_native_json_schema 原生格式，默认通过强制单工具调用全模型兜底）。
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any

import httpx

from app.llm.handoff import is_same_model_origin, prepare_messages_for_model
from app.llm.providers.base import (
    DEFAULT_THINKING_BUDGETS,
    BaseDriver,
    StreamAccumulator,
    estimate_context_input_tokens,
)
from app.llm.types import (
    AnthropicCompat,
    AssistantMessage,
    ImageBlock,
    LLMContext,
    Message,
    ModelConfig,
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
    normalize_json_schema_spec,
    parse_json_with_repair,
    sanitize_surrogates,
)

_ADAPTIVE_MODEL_MARKERS: tuple[str, ...] = (
    "claude-opus-4-6",
    "claude-opus-4-7",
    "claude-sonnet-4-6",
)
_ANTHROPIC_ALLOWED_SCHEMA_KEYS = frozenset(
    {"type", "properties", "required", "additionalProperties", "$schema", "$defs", "definitions", "description"}
)


def _normalize_anthropic_url(base_url: str) -> str:
    """标准化 Anthropic Messages 接口地址。"""
    stripped = base_url.rstrip("/")
    if stripped.endswith("/messages"):
        return stripped
    if stripped.endswith("/v1"):
        return f"{stripped}/messages"
    return f"{stripped}/v1/messages"


def _clean_anthropic_input_schema(schema: dict[str, Any]) -> dict[str, Any]:
    """清洗工具 input_schema，剔除 Anthropic 拒绝的顶层 anyOf / oneOf / allOf 组合键。"""
    cleaned = {k: v for k, v in schema.items() if k in _ANTHROPIC_ALLOWED_SCHEMA_KEYS}
    cleaned["type"] = "object"
    if "properties" not in cleaned or not isinstance(cleaned["properties"], dict):
        cleaned["properties"] = {}
    return cleaned


def _resolve_adaptive_thinking(provider: ProviderConfig, model: ModelConfig, compat: AnthropicCompat) -> bool:
    """判定当前模型是否启用 Anthropic Adaptive Thinking 体制。"""
    if "force_adaptive_thinking" in (provider.compat_json or {}):
        return bool(compat.force_adaptive_thinking)
    lower_name = model.model_name.lower()
    return any(marker in lower_name for marker in _ADAPTIVE_MODEL_MARKERS)


def _map_adaptive_effort(level: ThinkingLevel) -> str:
    """将统一 ThinkingLevel 映射至 Anthropic output_config.effort。"""
    if level == "minimal":
        return "low"
    return level


def _map_anthropic_stop_reason(raw: str | None) -> StopReason:
    """将 Anthropic stop_reason 映射为统一 StopReason。"""
    if raw == "max_tokens":
        return "length"
    if raw == "tool_use":
        return "tool_use"
    if raw in ("refusal", "error"):
        return "error"
    return "stop"


@dataclass
class _AnthropicOpenBlock:
    """追踪 Anthropic content_block index 到内部聚合器槽位的映射。"""

    kind: str  # "text" | "thinking" | "tool_use" | "structured_tool"
    content_index: int
    raw_chunks: list[str] | None = None


class AnthropicMessagesDriver(BaseDriver):
    """Anthropic Messages 协议驱动。"""

    api_type = "anthropic-messages"

    def build_request(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> tuple[str, dict[str, str], dict[str, Any], AnthropicCompat, str | None]:
        """构造请求 URL、请求头、请求体、compat 与可选的强制结构化工具名。"""
        compat = AnthropicCompat.model_validate(provider.compat_json or {})
        cleaned_messages = prepare_messages_for_model(
            context.messages,
            model,
            self.api_type,
            base_url=provider.base_url,
            enforce_strict_alternation=True,
        )

        cache_retention = self.resolve_cache_retention(
            model,
            options,
            prefer_long_cache=compat.prefer_long_cache,
        )
        cache_control: dict[str, Any] | None = None
        if cache_retention == "short":
            cache_control = {"type": "ephemeral"}
        elif cache_retention == "long":
            cache_control = (
                {"type": "ephemeral", "ttl": "1h"}
                if compat.supports_long_cache_retention
                else {"type": "ephemeral"}
            )

        # Structured Output 策略：原生支持 vs 强制单工具调用兜底
        structured_tool_name: str | None = None
        native_json_schema: dict[str, Any] | None = None
        tools_to_send = list(context.tools)
        effective_tool_choice = options.tool_choice

        if options.json_schema is not None:
            json_mode = options.json_output_mode_override or model.json_output_mode
            if json_mode != "prompt":
                schema_name, schema_body, _strict = normalize_json_schema_spec(
                    options.json_schema,
                    default_name=options.json_schema_name,
                )
                use_native = (
                    json_mode == "json_schema"
                    or (json_mode == "auto" and compat.supports_native_json_schema)
                )
                if use_native:
                    native_json_schema = schema_body
                else:
                    structured_tool_name = schema_name
                    structured_tool = ToolDef(
                        name=schema_name,
                        description="Submit the final structured JSON response matching the required schema.",
                        parameters=schema_body,
                        strict=True,
                    )
                    # 避免工具名重复
                    tools_to_send = [t for t in tools_to_send if t.name != schema_name] + [structured_tool]
                    effective_tool_choice = {"type": "tool", "name": schema_name}

        thinking_level = self.resolve_thinking_level(model, options)
        # Anthropic 协议禁止强制 tool_choice 与 thinking 同时开启
        forced_tool_mode = (
            isinstance(effective_tool_choice, dict)
            and effective_tool_choice.get("type") in ("tool", "any")
        ) or effective_tool_choice == "required"
        if forced_tool_mode:
            thinking_level = "off"

        thinking_enabled = model.supports_reasoning and thinking_level != "off"
        is_adaptive = _resolve_adaptive_thinking(provider, model, compat)
        estimated_input = estimate_context_input_tokens(context)
        max_tokens = self.clamp_max_tokens_to_context(options.max_tokens, model, estimated_input)
        max_allowed_output = self.clamp_max_tokens_to_context(
            model.max_output_tokens, model, estimated_input
        )

        wire_messages = self._convert_messages(cleaned_messages, model, compat)
        # 断点 3：最后一条 role=="user" 消息的末块挂 cache_control
        if cache_control is not None:
            self._apply_last_user_cache_control(wire_messages, cache_control)

        body: dict[str, Any] = {
            "model": model.model_name,
            "messages": wire_messages,
            "max_tokens": max_tokens,
            "stream": True,
        }

        # 断点 1：System Prompt 块数组挂 cache_control
        clean_sys = sanitize_surrogates(context.system_prompt)
        if clean_sys:
            sys_block: dict[str, Any] = {"type": "text", "text": clean_sys}
            if cache_control is not None:
                sys_block["cache_control"] = dict(cache_control)
            body["system"] = [sys_block]

        # 工具与断点 2：最后一个 tool 定义挂 cache_control
        if tools_to_send:
            wire_tools = [self._convert_tool(t, compat) for t in tools_to_send]
            if cache_control is not None and compat.supports_cache_control_on_tools:
                wire_tools[-1]["cache_control"] = dict(cache_control)
            body["tools"] = wire_tools
            if effective_tool_choice is not None:
                body["tool_choice"] = self._convert_tool_choice(effective_tool_choice)

        # Thinking 双模式配置
        if thinking_enabled:
            if is_adaptive:
                # 显式下发 display="summarized"，避免 Claude Opus 4.7+ 默认省略思考摘要
                body["thinking"] = {"type": "adaptive", "display": "summarized"}
                body.setdefault("output_config", {})["effort"] = _map_adaptive_effort(thinking_level)
            else:
                # Anthropic Budget 硬约束：1024 <= budget_tokens < max_tokens
                if max_allowed_output <= 1024:
                    # 当模型或剩余上下文输出上限 <= 1024 时无法满足硬约束，安全回退为不启用思考预算
                    thinking_enabled = False
                else:
                    raw_budget = (
                        options.thinking_budget_tokens
                        if options.thinking_budget_tokens is not None
                        else DEFAULT_THINKING_BUDGETS.get(thinking_level, 2048)
                    )
                    budget = max(1024, raw_budget)
                    if max_tokens <= budget:
                        expanded = min(max_allowed_output, budget + 1024)
                        if expanded > budget:
                            max_tokens = expanded
                        else:
                            max_tokens = max(max_tokens, max_allowed_output)
                            budget = max(1024, min(budget, max_tokens - 1024))
                        body["max_tokens"] = max_tokens
                    if 1024 <= budget < max_tokens:
                        body["thinking"] = {"type": "enabled", "budget_tokens": budget}
                    else:
                        thinking_enabled = False
        elif (
            model.supports_reasoning
            and not forced_tool_mode
            and thinking_level == "off"
            and compat.send_thinking_disabled
        ):
            body["thinking"] = {"type": "disabled"}

        if native_json_schema is not None:
            body.setdefault("output_config", {})["format"] = {
                "type": "json_schema",
                "schema": native_json_schema,
            }

        # temperature / top_p 与 thinking 严格互斥防护（且 Anthropic Claude 4.x 禁止同时传 temperature 与 top_p）
        if options.temperature is not None and not thinking_enabled and compat.supports_temperature:
            body["temperature"] = options.temperature
        elif options.top_p is not None and not thinking_enabled:
            body["top_p"] = options.top_p

        if compat.extra_body:
            body.update(compat.extra_body)

        # 请求头与 anthropic-beta 自动组装
        betas: list[str] = []
        if thinking_enabled and not is_adaptive and compat.interleaved_thinking:
            betas.append("interleaved-thinking-2025-05-14")
        if tools_to_send and not compat.supports_eager_tool_input_streaming:
            betas.append("fine-grained-tool-streaming-2025-05-14")

        api_key = self.resolve_api_key(provider)
        default_headers: dict[str, str | None] = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "anthropic-version": compat.anthropic_version,
        }
        if api_key:
            default_headers["x-api-key"] = api_key
        if betas:
            default_headers["anthropic-beta"] = ",".join(betas)

        headers = self.build_headers(default_headers, provider, options)
        url = _normalize_anthropic_url(provider.base_url)
        return url, headers, body, compat, structured_tool_name

    @staticmethod
    def _convert_tool(tool: ToolDef, compat: AnthropicCompat) -> dict[str, Any]:
        """转换统一 ToolDef 为 Anthropic tool 结构并清洗 input_schema。"""
        wire: dict[str, Any] = {
            "name": tool.name,
            "description": tool.description,
            "input_schema": _clean_anthropic_input_schema(tool.parameters),
        }
        if compat.supports_eager_tool_input_streaming:
            wire["eager_input_streaming"] = True
        return wire

    @staticmethod
    def _convert_tool_choice(choice: str | dict[str, Any]) -> dict[str, Any]:
        """将通用 tool_choice 规范化为 Anthropic tool_choice 对象。"""
        if isinstance(choice, str):
            if choice == "required":
                return {"type": "any"}
            return {"type": choice}
        if choice.get("type") == "function" and isinstance(choice.get("function"), dict):
            return {"type": "tool", "name": choice["function"]["name"]}
        return choice

    def _convert_messages(
        self,
        messages: list[Message],
        model: ModelConfig,
        compat: AnthropicCompat,
    ) -> list[dict[str, Any]]:
        """将清洗后的消息列表转换为严格交替的 Anthropic Messages 数组。"""
        out: list[dict[str, Any]] = []
        idx = 0
        total = len(messages)

        while idx < total:
            msg = messages[idx]

            if isinstance(msg, UserMessage):
                user_blocks = self._convert_user_blocks(msg)
                if user_blocks:
                    self._append_or_merge_role(out, "user", user_blocks)
                idx += 1
                continue

            if isinstance(msg, ToolResultMessage):
                # 连续多条 ToolResultMessage 合并为同一条 role="user"；
                # 若含 is_error=True 的图片块，拆出并追加到本条 user 消息所有 tool_result 之后。
                tr_blocks: list[dict[str, Any]] = []
                deferred_error_images: list[dict[str, Any]] = []

                while idx < total and isinstance(messages[idx], ToolResultMessage):
                    tr = messages[idx]
                    assert isinstance(tr, ToolResultMessage)
                    tr_block, extra_imgs = self._convert_tool_result_block(tr, model)
                    tr_blocks.append(tr_block)
                    deferred_error_images.extend(extra_imgs)
                    idx += 1

                if deferred_error_images:
                    tr_blocks.append(
                        {"type": "text", "text": "Attached image(s) from error tool result:"}
                    )
                    tr_blocks.extend(deferred_error_images)

                # 若紧随其后是普通 UserMessage，合并进同一条 role="user"（保证 tool_result 在前）
                while idx < total and isinstance(messages[idx], UserMessage):
                    next_user = messages[idx]
                    assert isinstance(next_user, UserMessage)
                    tr_blocks.extend(self._convert_user_blocks(next_user))
                    idx += 1

                if tr_blocks:
                    self._append_or_merge_role(out, "user", tr_blocks)
                continue

            if isinstance(msg, AssistantMessage):
                asst_blocks = self._convert_assistant_blocks(msg, model, compat)
                if asst_blocks:
                    self._append_or_merge_role(out, "assistant", asst_blocks)
                idx += 1
                continue

            idx += 1

        return out

    @staticmethod
    def _append_or_merge_role(
        out: list[dict[str, Any]],
        role: str,
        blocks: list[dict[str, Any]],
    ) -> None:
        """向协议消息数组追加块，若前一条同角色则安全合并保证严格 user/assistant 交替。"""
        if out and out[-1]["role"] == role:
            existing = out[-1]["content"]
            if isinstance(existing, str):
                out[-1]["content"] = [{"type": "text", "text": existing}, *blocks]
            else:
                existing.extend(blocks)
        else:
            out.append({"role": role, "content": blocks})

    @staticmethod
    def _convert_user_blocks(msg: UserMessage) -> list[dict[str, Any]]:
        """将 UserMessage 转换为 Anthropic content 块列表。"""
        if isinstance(msg.content, str):
            return [{"type": "text", "text": msg.content}] if msg.content else []
        blocks: list[dict[str, Any]] = []
        for block in msg.content:
            if isinstance(block, TextBlock) and block.text:
                blocks.append({"type": "text", "text": block.text})
            elif isinstance(block, ImageBlock):
                blocks.append(
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": block.mime_type,
                            "data": block.data,
                        },
                    }
                )
        return blocks

    @staticmethod
    def _convert_tool_result_block(
        tr: ToolResultMessage,
        model: ModelConfig,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        """转换单条 ToolResultMessage，对 is_error=True 场景执行图片拆分保护。"""
        texts = [b.text for b in tr.content if isinstance(b, TextBlock) and b.text]
        images = [b for b in tr.content if isinstance(b, ImageBlock)] if model.supports_vision else []

        deferred_images: list[dict[str, Any]] = []
        if tr.is_error and images:
            # Anthropic 拒绝 is_error=true 的 tool_result 内嵌图片：占位替换并将图片拆到外部尾部
            for img in images:
                deferred_images.append(
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": img.mime_type,
                            "data": img.data,
                        },
                    }
                )
            text_parts = [*texts, "(image attached after the tool results)"]
            content_val: Any = "\n".join(text_parts)
        elif images:
            parts: list[dict[str, Any]] = []
            if texts:
                parts.append({"type": "text", "text": "\n".join(texts)})
            else:
                parts.append({"type": "text", "text": "(see attached image)"})
            for img in images:
                parts.append(
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": img.mime_type,
                            "data": img.data,
                        },
                    }
                )
            content_val = parts
        else:
            content_val = "\n".join(texts) if texts else "(no tool output)"

        block: dict[str, Any] = {
            "type": "tool_result",
            "tool_use_id": tr.tool_call_id,
            "content": content_val,
        }
        if tr.is_error:
            block["is_error"] = True
        return block, deferred_images

    @staticmethod
    def _convert_assistant_blocks(
        msg: AssistantMessage,
        model: ModelConfig,
        compat: AnthropicCompat,
    ) -> list[dict[str, Any]]:
        """转换 AssistantMessage，含 redacted_thinking 回放与签名缺失降级防护。"""
        same_model = is_same_model_origin(msg, model, "anthropic-messages")
        blocks: list[dict[str, Any]] = []

        for block in msg.content:
            if isinstance(block, ThinkingBlock):
                if not same_model:
                    continue
                if block.redacted:
                    blocks.append(
                        {
                            "type": "redacted_thinking",
                            "data": block.thinking_signature or "",
                        }
                    )
                elif block.thinking_signature and block.thinking_signature.strip():
                    blocks.append(
                        {
                            "type": "thinking",
                            "thinking": block.thinking,
                            "signature": block.thinking_signature,
                        }
                    )
                elif compat.allow_empty_signature:
                    blocks.append(
                        {
                            "type": "thinking",
                            "thinking": block.thinking,
                            "signature": "",
                        }
                    )
                elif block.thinking.strip():
                    # 签名缺失时默认降级为普通 text 块，防止 Anthropic 返回 400 signature invalid
                    blocks.append({"type": "text", "text": block.thinking})
            elif isinstance(block, TextBlock):
                if block.text.strip():
                    blocks.append({"type": "text", "text": block.text})
            elif isinstance(block, ToolCallBlock):
                blocks.append(
                    {
                        "type": "tool_use",
                        "id": block.id,
                        "name": block.name,
                        "input": block.arguments,
                    }
                )
        return blocks

    @staticmethod
    def _apply_last_user_cache_control(
        wire_messages: list[dict[str, Any]],
        cache_control: dict[str, Any],
    ) -> None:
        """在最后一条消息（若为 user）的最后一个有效块上挂第 3 个 cache_control 断点。"""
        if not wire_messages:
            return
        last_msg = wire_messages[-1]
        if last_msg.get("role") != "user":
            return
        content = last_msg.get("content")
        if isinstance(content, str) and content:
            last_msg["content"] = [{"type": "text", "text": content, "cache_control": dict(cache_control)}]
            return
        if isinstance(content, list):
            for block in reversed(content):
                if isinstance(block, dict) and block.get("type") in ("text", "image", "tool_result"):
                    block["cache_control"] = dict(cache_control)
                    return

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        """执行 Anthropic Messages SSE 流式解析并产出标准 StreamEvent。"""
        url, headers, body, compat, structured_tool_name = self.build_request(
            provider, model, context, options
        )
        compat_dict = compat.model_dump()
        acc = StreamAccumulator(
            provider_id=provider.id,
            api_type=self.api_type,
            model_name=model.model_name,
        )

        open_blocks: dict[int, _AnthropicOpenBlock] = {}
        saw_message_start = False
        saw_message_stop = False
        stop_reason: StopReason = "stop"
        emitted_structured_text = False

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
                if sse_ev.event == "ping":
                    continue

                try:
                    payload = parse_json_with_repair(raw_data)
                except Exception as exc:
                    raise RuntimeError(f"Anthropic SSE JSON 解析失败: {exc}") from exc
                if not isinstance(payload, dict):
                    continue

                event_type = str(payload.get("type") or sse_ev.event or "")

                if event_type == "error":
                    err_obj = payload.get("error")
                    if isinstance(err_obj, dict):
                        err_msg = f"[{err_obj.get('type', 'error')}] {err_obj.get('message', err_obj)}"
                    else:
                        err_msg = str(err_obj or "Anthropic 流返回错误")
                    raise RuntimeError(err_msg)

                if event_type == "message_start":
                    saw_message_start = True
                    msg_obj = payload.get("message")
                    if isinstance(msg_obj, dict):
                        if msg_obj.get("id"):
                            acc.response_id = str(msg_obj["id"])
                        self._update_usage(msg_obj.get("usage"), acc)
                    continue

                if event_type == "content_block_start":
                    ev_idx = int(payload.get("index", len(open_blocks)))
                    cb = payload.get("content_block")
                    if not isinstance(cb, dict):
                        continue
                    cb_type = str(cb.get("type") or "")

                    if cb_type == "text":
                        c_idx = acc.start_text()
                        open_blocks[ev_idx] = _AnthropicOpenBlock(kind="text", content_index=c_idx)
                        yield TextStartEvent(content_index=c_idx)
                        init_text = cb.get("text")
                        if isinstance(init_text, str) and init_text:
                            acc.append_text(c_idx, init_text)
                            yield TextDeltaEvent(content_index=c_idx, delta=init_text)
                    elif cb_type == "thinking":
                        c_idx = acc.start_thinking(signature=cb.get("signature"))
                        open_blocks[ev_idx] = _AnthropicOpenBlock(kind="thinking", content_index=c_idx)
                        yield ThinkingStartEvent(content_index=c_idx)
                        init_thinking = cb.get("thinking")
                        if isinstance(init_thinking, str) and init_thinking:
                            acc.append_thinking(c_idx, init_thinking)
                            yield ThinkingDeltaEvent(content_index=c_idx, delta=init_thinking)
                    elif cb_type == "redacted_thinking":
                        c_idx = acc.start_thinking(
                            redacted=True,
                            signature=str(cb.get("data") or ""),
                            initial_text="[Reasoning redacted]",
                        )
                        open_blocks[ev_idx] = _AnthropicOpenBlock(kind="thinking", content_index=c_idx)
                        yield ThinkingStartEvent(content_index=c_idx)
                    elif cb_type == "tool_use":
                        tc_id = str(cb.get("id") or f"toolu_{ev_idx}")
                        tc_name = str(cb.get("name") or "")
                        if structured_tool_name and tc_name == structured_tool_name:
                            # 强制结构化输出兜底工具：延迟到闭合时转为标准 JSON TextBlock
                            c_idx = acc.start_text()
                            open_blocks[ev_idx] = _AnthropicOpenBlock(
                                kind="structured_tool",
                                content_index=c_idx,
                                raw_chunks=[],
                            )
                            yield TextStartEvent(content_index=c_idx)
                        else:
                            c_idx = acc.start_tool_call(tc_id, tc_name)
                            open_blocks[ev_idx] = _AnthropicOpenBlock(kind="tool_use", content_index=c_idx)
                            yield ToolCallStartEvent(content_index=c_idx, id=tc_id, name=tc_name)
                            init_input = cb.get("input")
                            if isinstance(init_input, dict) and init_input:
                                serialized = json.dumps(init_input, ensure_ascii=False)
                                acc.append_tool_call_args(c_idx, serialized)
                                yield ToolCallDeltaEvent(content_index=c_idx, delta=serialized)
                    continue

                if event_type == "content_block_delta":
                    ev_idx = int(payload.get("index", 0))
                    delta = payload.get("delta")
                    ob = open_blocks.get(ev_idx)
                    if ob is None or not isinstance(delta, dict):
                        continue
                    d_type = str(delta.get("type") or "")

                    if d_type == "text_delta":
                        text_delta = delta.get("text")
                        if isinstance(text_delta, str) and text_delta:
                            acc.append_text(ob.content_index, text_delta)
                            yield TextDeltaEvent(content_index=ob.content_index, delta=text_delta)
                    elif d_type == "thinking_delta":
                        thinking_delta = delta.get("thinking")
                        if isinstance(thinking_delta, str) and thinking_delta:
                            acc.append_thinking(ob.content_index, thinking_delta)
                            yield ThinkingDeltaEvent(content_index=ob.content_index, delta=thinking_delta)
                    elif d_type == "signature_delta":
                        sig_delta = delta.get("signature")
                        if isinstance(sig_delta, str) and sig_delta:
                            acc.set_thinking_signature(ob.content_index, sig_delta, append=True)
                    elif d_type == "input_json_delta":
                        partial_json = delta.get("partial_json")
                        if isinstance(partial_json, str) and partial_json:
                            if ob.kind == "structured_tool":
                                if ob.raw_chunks is not None:
                                    ob.raw_chunks.append(partial_json)
                            else:
                                acc.append_tool_call_args(ob.content_index, partial_json)
                                yield ToolCallDeltaEvent(
                                    content_index=ob.content_index,
                                    delta=partial_json,
                                )
                    continue

                if event_type == "content_block_stop":
                    ev_idx = int(payload.get("index", 0))
                    ob = open_blocks.pop(ev_idx, None)
                    if ob is None:
                        continue
                    if ob.kind == "text":
                        acc.finish_text(ob.content_index)
                        yield TextEndEvent(content_index=ob.content_index)
                    elif ob.kind == "thinking":
                        acc.finish_thinking(ob.content_index)
                        yield ThinkingEndEvent(content_index=ob.content_index)
                    elif ob.kind == "tool_use":
                        tc_block = acc.finish_tool_call(ob.content_index)
                        yield ToolCallEndEvent(content_index=ob.content_index, tool_call=tc_block)
                    elif ob.kind == "structured_tool":
                        raw_json = "".join(ob.raw_chunks or [])
                        parsed_obj = parse_json_with_repair(raw_json) if raw_json.strip() else {}
                        canonical_text = json.dumps(parsed_obj, ensure_ascii=False)
                        acc.append_text(ob.content_index, canonical_text)
                        yield TextDeltaEvent(content_index=ob.content_index, delta=canonical_text)
                        acc.finish_text(ob.content_index)
                        yield TextEndEvent(content_index=ob.content_index)
                        emitted_structured_text = True
                    continue

                if event_type == "message_delta":
                    delta_obj = payload.get("delta")
                    if isinstance(delta_obj, dict) and delta_obj.get("stop_reason"):
                        raw_sr = str(delta_obj["stop_reason"])
                        acc.raw_stop_reason = raw_sr
                        stop_reason = _map_anthropic_stop_reason(raw_sr)
                    self._update_usage(payload.get("usage"), acc)
                    continue

                if event_type == "message_stop":
                    saw_message_stop = True
                    continue

            if saw_message_start and not saw_message_stop:
                raise RuntimeError("Anthropic 流异常终止：收到 message_start 但未收到 message_stop")
            if not saw_message_start and not saw_message_stop:
                raise RuntimeError("Anthropic 流异常终止：未收到任何有效消息事件")

            # 强制单工具结构化输出时，将 stop_reason 归一为 stop
            if emitted_structured_text and not acc.has_tool_calls() and stop_reason == "tool_use":
                stop_reason = "stop"
            elif acc.has_tool_calls() and stop_reason == "stop":
                stop_reason = "tool_use"

            if stop_reason == "error":
                err_msg = f"Anthropic 模型以 {acc.raw_stop_reason or 'error'} 终止输出"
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

            done_stop: Any = stop_reason if stop_reason in ("stop", "length", "tool_use") else "stop"
            final_msg = acc.build_assistant_message(
                model=model,
                stop_reason=done_stop,
                compat=compat_dict,
            )
            yield StreamDoneEvent(
                stop_reason=done_stop,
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
    def _update_usage(raw_usage: Any, acc: StreamAccumulator) -> None:
        """两阶段增量更新 Anthropic 用量：仅非 null 字段覆写，严禁对 input_tokens 做缓存扣减。"""
        if not isinstance(raw_usage, dict):
            return

        if raw_usage.get("input_tokens") is not None:
            acc.usage.input = int(raw_usage["input_tokens"])
        if raw_usage.get("output_tokens") is not None:
            acc.usage.output = int(raw_usage["output_tokens"])
        if raw_usage.get("cache_read_input_tokens") is not None:
            acc.usage.cache_read = int(raw_usage["cache_read_input_tokens"])
        if raw_usage.get("cache_creation_input_tokens") is not None:
            acc.usage.cache_write = int(raw_usage["cache_creation_input_tokens"])

        cache_creation = raw_usage.get("cache_creation")
        if isinstance(cache_creation, dict) and cache_creation.get("ephemeral_1h_input_tokens") is not None:
            acc.usage.cache_write_1h = int(cache_creation["ephemeral_1h_input_tokens"])

        out_details = raw_usage.get("output_tokens_details")
        if isinstance(out_details, dict) and out_details.get("thinking_tokens") is not None:
            acc.usage.reasoning = int(out_details["thinking_tokens"])

        acc.usage.total_tokens = (
            acc.usage.input
            + acc.usage.output
            + acc.usage.cache_read
            + acc.usage.cache_write
        )
