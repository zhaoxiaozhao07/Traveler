"""OpenAI Responses 底层协议驱动（api_type="openai-responses"）。

完整对齐 pi-ai-notes.md 第 2.2 节与工程规格要求：
- 扁平 input 项转换（system/developer、user input_text/input_image、assistant 拆分为 reasoning/message/function_call、
  tool_result 转为支持原生多模态的 function_call_output）；
- 强制 store: false、开启推理时 include: ["reasoning.encrypted_content"]、max_output_tokens >= 16 下限保护；
- ToolCall 复合 ID "call_id|item_id" 编码与回放（必带 status: "completed"，跨模型或非 fc_ 开头省略 id 避开配对校验）；
- Azure OpenAI 终态 response.completed.response.output 加密推理回填（backfill）；
- 完整性双护栏（校验终态事件与未闭合 function_call）与可选 json_schema（text.format）。
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any

import httpx

from app.llm.handoff import is_same_model_origin, prepare_messages_for_model
from app.llm.providers.base import BaseDriver, StreamAccumulator
from app.llm.types import (
    AssistantMessage,
    ImageBlock,
    LLMContext,
    Message,
    ModelConfig,
    OpenAIResponsesCompat,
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
    short_hash,
)

_MIN_RESPONSES_OUTPUT_TOKENS = 16


def _normalize_responses_url(base_url: str) -> str:
    """标准化 OpenAI Responses 接口地址。"""
    stripped = base_url.rstrip("/")
    if stripped.endswith("/responses"):
        return stripped
    return f"{stripped}/responses"


def encode_text_signature_v1(item_id: str | None, phase: str | None = None) -> str | None:
    """将 Responses message 的 id 与 phase 编码为 TextSignatureV1 JSON。"""
    if not item_id and not phase:
        return None
    payload: dict[str, Any] = {"v": 1}
    if item_id:
        payload["id"] = item_id
    if phase:
        payload["phase"] = phase
    return json.dumps(payload, ensure_ascii=False)


def decode_text_signature_v1(signature: str | None) -> tuple[str | None, str | None]:
    """从 TextSignatureV1 JSON 中解码 (item_id, phase)。"""
    if not signature:
        return None, None
    try:
        parsed = json.loads(signature)
        if isinstance(parsed, dict) and parsed.get("v") == 1:
            item_id = parsed.get("id")
            phase = parsed.get("phase")
            return (str(item_id) if item_id else None), (str(phase) if phase else None)
    except json.JSONDecodeError:
        pass
    return None, None


def _clamp_message_id(msg_id: str) -> str:
    """确保回放 message id 不超过 64 字符。"""
    if len(msg_id) <= 64:
        return msg_id
    return f"msg_{short_hash(msg_id)}"[:64]


@dataclass
class _ResponseOutputSlot:
    """追踪 Responses 流式输出项与内部 StreamAccumulator content_index 的映射。"""

    item_type: str
    content_index: int
    item_id: str | None = None
    phase: str | None = None
    call_id: str | None = None
    has_arguments_delta: bool = False
    closed: bool = False


class OpenAIResponsesDriver(BaseDriver):
    """OpenAI Responses 协议驱动。"""

    api_type = "openai-responses"

    def build_request(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> tuple[str, dict[str, str], dict[str, Any], OpenAIResponsesCompat]:
        """构造 OpenAI Responses 协议请求 URL、请求头、JSON 体与 compat 配置。"""
        compat = OpenAIResponsesCompat.model_validate(provider.compat_json or {})
        cleaned_messages = prepare_messages_for_model(
            context.messages,
            model,
            self.api_type,
            base_url=provider.base_url,
            enforce_strict_alternation=False,
        )

        input_items = self._convert_input_items(context.system_prompt, cleaned_messages, model, compat)
        raw_max = self.resolve_clamped_max_tokens(model, context, options)
        max_output_tokens = max(raw_max, _MIN_RESPONSES_OUTPUT_TOKENS)
        cache_retention = self.resolve_cache_retention(
            model,
            options,
            prefer_long_cache=compat.prefer_long_cache,
        )
        thinking_level = self.resolve_thinking_level(model, options)

        body: dict[str, Any] = {
            "model": model.model_name,
            "input": input_items,
            "stream": True,
            "max_output_tokens": max_output_tokens,
        }
        if compat.supports_store:
            body["store"] = False

        if options.temperature is not None:
            body["temperature"] = options.temperature
        if options.top_p is not None and not (model.supports_reasoning and thinking_level != "off"):
            body["top_p"] = options.top_p

        # 推理与无状态加密推理回放配置
        if model.supports_reasoning:
            if thinking_level != "off":
                effort = "high" if thinking_level == "max" else thinking_level
                if compat.supports_mid_convo_effort:
                    body["reasoning"] = {
                        "effort": "medium",
                        "summary": options.reasoning_summary or "auto",
                    }
                    input_items.append(
                        {"type": "configuration_update", "reasoning": {"effort": effort}}
                    )
                else:
                    body["reasoning"] = {
                        "effort": effort,
                        "summary": options.reasoning_summary or "auto",
                    }
                body["include"] = ["reasoning.encrypted_content"]
            elif compat.send_reasoning_effort_none:
                body["reasoning"] = {"effort": "none"}

        # Prompt Cache 配置
        if cache_retention != "none" and options.session_id:
            body["prompt_cache_key"] = clamp_openai_prompt_cache_key(options.session_id)
        if compat.supports_explicit_prompt_cache_mode:
            if cache_retention == "none":
                body["prompt_cache_options"] = {"mode": "explicit"}
            elif cache_retention == "long":
                body["prompt_cache_options"] = {"ttl": "30m"}
        elif cache_retention == "long" and compat.supports_long_cache_retention:
            body["prompt_cache_retention"] = "24h"

        # 工具定义
        if context.tools:
            body["tools"] = [self._convert_tool(t) for t in context.tools]
            if options.tool_choice is not None:
                body["tool_choice"] = self._convert_tool_choice(options.tool_choice)

        # Structured Output：按模型能力模式优先通过 text.format 下发 json_schema 或 json_object
        if options.json_schema is not None:
            json_mode = options.json_output_mode_override or model.json_output_mode
            if json_mode == "prompt":
                pass
            elif json_mode in ("json_object", "tool_forcing"):
                body["text"] = {"format": {"type": "json_object"}}
            else:
                schema_name, schema_body, strict = normalize_json_schema_spec(
                    options.json_schema,
                    default_name=options.json_schema_name,
                )
                body["text"] = {
                    "format": {
                        "type": "json_schema",
                        "name": schema_name,
                        "schema": schema_body,
                        "strict": strict,
                    }
                }

        if compat.extra_body:
            body.update(compat.extra_body)

        api_key = self.resolve_api_key(provider)
        default_headers: dict[str, str | None] = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
        }
        if api_key:
            default_headers["Authorization"] = f"Bearer {api_key}"

        headers = self.build_headers(default_headers, provider, options)
        url = _normalize_responses_url(provider.base_url)
        return url, headers, body, compat

    @staticmethod
    def _convert_tool(tool: ToolDef) -> dict[str, Any]:
        """转换统一 ToolDef 为 Responses function tool 结构。"""
        return {
            "type": "function",
            "name": tool.name,
            "description": tool.description,
            "parameters": tool.parameters,
            "strict": tool.strict,
        }

    @staticmethod
    def _convert_tool_choice(choice: str | dict[str, Any]) -> str | dict[str, Any]:
        """归一化 Responses tool_choice 格式。"""
        if isinstance(choice, str):
            return choice
        if choice.get("type") == "tool" and "name" in choice:
            return {"type": "function", "name": choice["name"]}
        return choice

    def _convert_input_items(
        self,
        system_prompt: str,
        messages: list[Message],
        model: ModelConfig,
        compat: OpenAIResponsesCompat,
    ) -> list[dict[str, Any]]:
        """将清洗后的消息序列展开为 OpenAI Responses 扁平 input 项列表。"""
        items: list[dict[str, Any]] = []
        clean_sys = sanitize_surrogates(system_prompt)
        if clean_sys:
            sys_role = (
                "developer"
                if (model.supports_reasoning and compat.supports_developer_role)
                else "system"
            )
            items.append({"role": sys_role, "content": clean_sys})

        for msg_idx, msg in enumerate(messages):
            if isinstance(msg, UserMessage):
                user_parts = self._convert_user_parts(msg)
                if user_parts:
                    items.append({"role": "user", "content": user_parts})
                continue

            if isinstance(msg, AssistantMessage):
                same_model = is_same_model_origin(msg, model, self.api_type)
                for block_idx, block in enumerate(msg.content):
                    if isinstance(block, ThinkingBlock):
                        if same_model and block.thinking_signature:
                            try:
                                raw_reasoning = json.loads(block.thinking_signature)
                                if isinstance(raw_reasoning, dict):
                                    items.append(raw_reasoning)
                            except json.JSONDecodeError:
                                pass
                    elif isinstance(block, TextBlock):
                        sig_id, phase = (
                            decode_text_signature_v1(block.text_signature) if same_model else (None, None)
                        )
                        resolved_id = _clamp_message_id(sig_id or f"msg_rp_{msg_idx}_{block_idx}")
                        msg_item: dict[str, Any] = {
                            "type": "message",
                            "role": "assistant",
                            "id": resolved_id,
                            "status": "completed",
                            "content": [
                                {
                                    "type": "output_text",
                                    "text": block.text,
                                    "annotations": [],
                                }
                            ],
                        }
                        if phase:
                            msg_item["phase"] = phase
                        items.append(msg_item)
                    elif isinstance(block, ToolCallBlock):
                        if "|" in block.id:
                            call_id, item_id = block.id.split("|", 1)
                        else:
                            call_id, item_id = block.id, None

                        fn_item: dict[str, Any] = {
                            "type": "function_call",
                            "call_id": call_id,
                            "name": block.name,
                            "arguments": json.dumps(block.arguments, ensure_ascii=False),
                            "status": "completed",
                        }
                        # 仅同源且 item_id 以 fc_ 开头时携带 id，跨模型省略以避开服务端 rs_ 配对校验
                        if same_model and item_id and item_id.startswith("fc_"):
                            fn_item["id"] = item_id
                        items.append(fn_item)
                continue

            if isinstance(msg, ToolResultMessage):
                call_id = msg.tool_call_id.split("|", 1)[0]
                has_vision_image = model.supports_vision and any(
                    isinstance(b, ImageBlock) for b in msg.content
                )
                if has_vision_image:
                    output_parts: list[dict[str, Any]] = []
                    for block in msg.content:
                        if isinstance(block, TextBlock) and block.text:
                            output_parts.append({"type": "input_text", "text": block.text})
                        elif isinstance(block, ImageBlock):
                            output_parts.append(
                                {
                                    "type": "input_image",
                                    "detail": "auto",
                                    "image_url": f"data:{block.mime_type};base64,{block.data}",
                                }
                            )
                    if not output_parts:
                        output_parts = [{"type": "input_text", "text": "(no tool output)"}]
                    output_val: Any = output_parts
                else:
                    texts = [b.text for b in msg.content if isinstance(b, TextBlock) and b.text]
                    output_val = "\n".join(texts) if texts else "(no tool output)"

                items.append(
                    {
                        "type": "function_call_output",
                        "call_id": call_id,
                        "output": output_val,
                    }
                )

        return items

    @staticmethod
    def _convert_user_parts(msg: UserMessage) -> list[dict[str, Any]]:
        """将 UserMessage 转为 Responses input_text / input_image 数组。"""
        if isinstance(msg.content, str):
            return [{"type": "input_text", "text": msg.content}] if msg.content else []
        parts: list[dict[str, Any]] = []
        for block in msg.content:
            if isinstance(block, TextBlock) and block.text:
                parts.append({"type": "input_text", "text": block.text})
            elif isinstance(block, ImageBlock):
                parts.append(
                    {
                        "type": "input_image",
                        "detail": "auto",
                        "image_url": f"data:{block.mime_type};base64,{block.data}",
                    }
                )
        return parts

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        """执行 OpenAI Responses 流式解析并产出标准 StreamEvent。"""
        url, headers, body, compat = self.build_request(provider, model, context, options)
        compat_dict = compat.model_dump()
        acc = StreamAccumulator(
            provider_id=provider.id,
            api_type=self.api_type,
            model_name=model.model_name,
        )

        output_slots: dict[int, _ResponseOutputSlot] = {}
        reasoning_slots: list[_ResponseOutputSlot] = []
        unfinished_tool_slots: set[int] = set()
        saw_terminal_event = False
        final_stop_reason: StopReason = "stop"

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
                if not raw_data or raw_data == "[DONE]":
                    continue

                try:
                    payload = parse_json_with_repair(raw_data)
                except Exception as exc:
                    raise RuntimeError(f"OpenAI Responses SSE JSON 解析失败: {exc}") from exc
                if not isinstance(payload, dict):
                    continue

                event_type = str(payload.get("type") or sse_ev.event or "")

                if event_type == "response.created":
                    resp_obj = payload.get("response")
                    if isinstance(resp_obj, dict) and resp_obj.get("id"):
                        acc.response_id = str(resp_obj["id"])
                    continue

                if event_type == "response.output_item.added":
                    out_idx = int(payload.get("output_index", len(output_slots)))
                    item = payload.get("item")
                    if not isinstance(item, dict):
                        continue
                    item_type = str(item.get("type") or "")
                    item_id = str(item["id"]) if item.get("id") else None

                    if item_type == "reasoning":
                        c_idx = acc.start_thinking()
                        slot = _ResponseOutputSlot(
                            item_type="reasoning",
                            content_index=c_idx,
                            item_id=item_id,
                        )
                        output_slots[out_idx] = slot
                        reasoning_slots.append(slot)
                        yield ThinkingStartEvent(content_index=c_idx)
                    elif item_type == "message":
                        phase = str(item["phase"]) if item.get("phase") else None
                        c_idx = acc.start_text(signature=encode_text_signature_v1(item_id, phase))
                        output_slots[out_idx] = _ResponseOutputSlot(
                            item_type="message",
                            content_index=c_idx,
                            item_id=item_id,
                            phase=phase,
                        )
                        yield TextStartEvent(content_index=c_idx)
                    elif item_type in ("function_call", "custom_tool_call"):
                        call_id = str(item.get("call_id") or item_id or f"call_{out_idx}")
                        composite_id = f"{call_id}|{item_id}" if item_id else call_id
                        fn_name = str(item.get("name") or "")
                        c_idx = acc.start_tool_call(composite_id, fn_name)
                        output_slots[out_idx] = _ResponseOutputSlot(
                            item_type=item_type,
                            content_index=c_idx,
                            item_id=item_id,
                            call_id=call_id,
                        )
                        unfinished_tool_slots.add(out_idx)
                        yield ToolCallStartEvent(content_index=c_idx, id=composite_id, name=fn_name)
                    continue

                if event_type in ("response.reasoning_summary_text.delta", "response.reasoning_text.delta"):
                    out_idx = int(payload.get("output_index", 0))
                    delta_text = payload.get("delta")
                    if isinstance(delta_text, str) and delta_text:
                        slot = output_slots.get(out_idx)
                        if slot is None:
                            c_idx = acc.start_thinking()
                            slot = _ResponseOutputSlot(item_type="reasoning", content_index=c_idx)
                            output_slots[out_idx] = slot
                            reasoning_slots.append(slot)
                            yield ThinkingStartEvent(content_index=c_idx)
                        acc.append_thinking(slot.content_index, delta_text)
                        yield ThinkingDeltaEvent(content_index=slot.content_index, delta=delta_text)
                    continue

                if event_type == "response.reasoning_summary_part.done":
                    out_idx = int(payload.get("output_index", 0))
                    slot = output_slots.get(out_idx)
                    if slot is not None and slot.item_type == "reasoning" and not slot.closed:
                        acc.append_thinking(slot.content_index, "\n\n")
                        yield ThinkingDeltaEvent(content_index=slot.content_index, delta="\n\n")
                    continue

                if event_type in ("response.output_text.delta", "response.refusal.delta"):
                    out_idx = int(payload.get("output_index", 0))
                    delta_text = payload.get("delta")
                    if isinstance(delta_text, str) and delta_text:
                        slot = output_slots.get(out_idx)
                        if slot is None:
                            c_idx = acc.start_text()
                            slot = _ResponseOutputSlot(item_type="message", content_index=c_idx)
                            output_slots[out_idx] = slot
                            yield TextStartEvent(content_index=c_idx)
                        acc.append_text(slot.content_index, delta_text)
                        yield TextDeltaEvent(content_index=slot.content_index, delta=delta_text)
                    continue

                if event_type in (
                    "response.function_call_arguments.delta",
                    "response.custom_tool_call_input.delta",
                ):
                    out_idx = int(payload.get("output_index", 0))
                    delta_args = payload.get("delta")
                    slot = output_slots.get(out_idx)
                    if slot is not None and isinstance(delta_args, str) and delta_args:
                        slot.has_arguments_delta = True
                        acc.append_tool_call_args(slot.content_index, delta_args)
                        yield ToolCallDeltaEvent(content_index=slot.content_index, delta=delta_args)
                    continue

                if event_type in (
                    "response.function_call_arguments.done",
                    "response.custom_tool_call_input.done",
                ):
                    out_idx = int(payload.get("output_index", 0))
                    slot = output_slots.get(out_idx)
                    full_args = payload.get("arguments") or payload.get("input")
                    if slot is not None and isinstance(full_args, str):
                        if not slot.has_arguments_delta and full_args:
                            yield ToolCallDeltaEvent(content_index=slot.content_index, delta=full_args)
                        acc.replace_tool_call_args(slot.content_index, full_args)
                    continue

                if event_type == "response.output_item.done":
                    out_idx = int(payload.get("output_index", 0))
                    item = payload.get("item")
                    slot = output_slots.get(out_idx)
                    if slot is None or slot.closed:
                        continue

                    if slot.item_type == "reasoning":
                        sig = json.dumps(item, ensure_ascii=False) if isinstance(item, dict) else None
                        if isinstance(item, dict) and item.get("id"):
                            slot.item_id = str(item["id"])
                        acc.finish_thinking(slot.content_index, signature=sig)
                        slot.closed = True
                        yield ThinkingEndEvent(content_index=slot.content_index)
                    elif slot.item_type == "message":
                        done_id = (
                            str(item["id"])
                            if isinstance(item, dict) and item.get("id")
                            else slot.item_id
                        )
                        done_phase = (
                            str(item["phase"])
                            if isinstance(item, dict) and item.get("phase")
                            else slot.phase
                        )
                        acc.finish_text(
                            slot.content_index,
                            signature=encode_text_signature_v1(done_id, done_phase),
                        )
                        slot.closed = True
                        if done_phase == "final_answer":
                            final_stop_reason = "stop"
                        yield TextEndEvent(content_index=slot.content_index)
                    elif slot.item_type in ("function_call", "custom_tool_call"):
                        if isinstance(item, dict):
                            done_args = item.get("arguments") or item.get("input")
                            if isinstance(done_args, str) and not acc.get_entry(slot.content_index).chunks:
                                acc.replace_tool_call_args(slot.content_index, done_args)
                        tc_block = acc.finish_tool_call(slot.content_index)
                        slot.closed = True
                        unfinished_tool_slots.discard(out_idx)
                        yield ToolCallEndEvent(content_index=slot.content_index, tool_call=tc_block)
                    continue

                if event_type in ("response.completed", "response.incomplete"):
                    saw_terminal_event = True
                    resp_obj = payload.get("response")
                    if isinstance(resp_obj, dict):
                        if resp_obj.get("id") and not acc.response_id:
                            acc.response_id = str(resp_obj["id"])
                        self._extract_usage(resp_obj.get("usage"), acc)
                        # Azure OpenAI 终态加密推理回填
                        self._backfill_reasoning_signatures(
                            resp_obj.get("output"),
                            reasoning_slots,
                            acc,
                        )
                        raw_status = str(resp_obj.get("status") or "")
                        incomplete_details = resp_obj.get("incomplete_details") or {}
                        incomplete_reason = (
                            str(incomplete_details.get("reason") or "")
                            if isinstance(incomplete_details, dict)
                            else ""
                        )
                        acc.raw_stop_reason = incomplete_reason or raw_status or event_type
                        if event_type == "response.incomplete" or incomplete_reason == "max_output_tokens":
                            final_stop_reason = "length"
                        elif acc.has_tool_calls():
                            final_stop_reason = "tool_use"
                        else:
                            final_stop_reason = "stop"
                    continue

                if event_type in ("response.failed", "error"):
                    err_info = payload.get("error")
                    if not err_info and isinstance(payload.get("response"), dict):
                        err_info = payload["response"].get("error")
                    if isinstance(err_info, dict):
                        err_msg = str(err_info.get("message") or err_info)
                    else:
                        err_msg = str(err_info or payload.get("message") or "OpenAI Responses 流返回错误")
                    raise RuntimeError(err_msg)

            # 关闭尚未收到 done 的文本或思考槽位
            for slot in output_slots.values():
                if not slot.closed:
                    if slot.item_type == "reasoning":
                        acc.finish_thinking(slot.content_index)
                        slot.closed = True
                        yield ThinkingEndEvent(content_index=slot.content_index)
                    elif slot.item_type == "message":
                        acc.finish_text(slot.content_index)
                        slot.closed = True
                        yield TextEndEvent(content_index=slot.content_index)

            # 完整性双护栏：拒绝缺失终态或含半截工具调用的断流
            if not saw_terminal_event:
                raise RuntimeError("OpenAI Responses 流异常终止：未收到 response.completed/incomplete 终态事件")
            if unfinished_tool_slots:
                raise RuntimeError("OpenAI Responses 流异常终止：存在未完成的 function_call 输出项")

            if acc.has_tool_calls() and final_stop_reason == "stop":
                final_stop_reason = "tool_use"

            done_stop: Any = (
                final_stop_reason if final_stop_reason in ("stop", "length", "tool_use") else "stop"
            )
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
    def _backfill_reasoning_signatures(
        final_output: Any,
        reasoning_slots: list[_ResponseOutputSlot],
        acc: StreamAccumulator,
    ) -> None:
        """兼容 Azure OpenAI：从终态 response.output 回填 encrypted_content 到对应 ThinkingBlock。"""
        if not isinstance(final_output, list) or not reasoning_slots:
            return
        reasoning_items = [
            item
            for item in final_output
            if isinstance(item, dict) and item.get("type") == "reasoning"
        ]
        if not reasoning_items:
            return

        by_id = {
            str(item["id"]): item for item in reasoning_items if item.get("id")
        }
        for pos, slot in enumerate(reasoning_slots):
            matched_item = by_id.get(slot.item_id) if slot.item_id else None
            if matched_item is None and pos < len(reasoning_items):
                matched_item = reasoning_items[pos]
            if matched_item is None:
                continue

            entry = acc.get_entry(slot.content_index)
            needs_backfill = not entry.thinking_signature or (
                matched_item.get("encrypted_content")
                and "encrypted_content" not in (entry.thinking_signature or "")
            )
            if needs_backfill:
                serialized = json.dumps(matched_item, ensure_ascii=False)
                entry.thinking_signature = serialized
                if isinstance(entry.final_block, ThinkingBlock):
                    entry.final_block = entry.final_block.model_copy(
                        update={"thinking_signature": serialized}
                    )

    @staticmethod
    def _extract_usage(raw_usage: Any, acc: StreamAccumulator) -> None:
        """提取 OpenAI Responses 用量并严格扣除 cached_tokens 避免重复计费。"""
        if not isinstance(raw_usage, dict):
            return
        input_tokens = int(raw_usage.get("input_tokens") or 0)
        output_tokens = int(raw_usage.get("output_tokens") or 0)

        in_details = raw_usage.get("input_tokens_details")
        if not isinstance(in_details, dict):
            in_details = {}
        out_details = raw_usage.get("output_tokens_details")
        if not isinstance(out_details, dict):
            out_details = {}

        cache_read = int(in_details.get("cached_tokens") or 0)
        cache_write = int(in_details.get("cache_write_tokens") or 0)
        non_cached_input = max(0, input_tokens - cache_read - cache_write)
        reasoning_tokens = int(out_details.get("reasoning_tokens") or 0)
        total_tokens = int(
            raw_usage.get("total_tokens")
            or (non_cached_input + output_tokens + cache_read + cache_write)
        )

        acc.usage.input = non_cached_input
        acc.usage.output = output_tokens
        acc.usage.cache_read = cache_read
        acc.usage.cache_write = cache_write
        acc.usage.reasoning = reasoning_tokens
        acc.usage.total_tokens = total_tokens
