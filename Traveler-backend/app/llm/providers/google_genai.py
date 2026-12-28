"""Google GenAI (Gemini) 底层协议驱动（api_type="google-genai"）。

完整对齐 pi-ai-notes.md 第 2.4 节与工程规格要求：
- 严格以 part.thought == True 作为思考块唯一判据，不以 thoughtSignature 误判；
- thoughtSignature 保留（非空覆写防被 None 冲掉）、base64 合法性校验，以及空文本带有效签名强制回放；
- Gemini 3+/4+ 离散 thinkingLevel 与 Gemini 2.5 预算 thinkingBudget 双体制；
- 强制 output = candidatesTokenCount + thoughtsTokenCount，input = promptTokenCount - cachedContentTokenCount；
- 工具 schema 自动将 const 重写为单值 enum，Gemini 3+ 原生多模态 functionResponse 与 id 透传；
- 可选 json_schema（responseMimeType="application/json" + responseSchema）与 Prompt 审核拦截诊断。
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from collections.abc import AsyncIterator
from typing import Any

import httpx

from app.llm.handoff import is_same_model_origin, prepare_messages_for_model
from app.llm.providers.base import BaseDriver, StreamAccumulator
from app.llm.types import (
    AssistantMessage,
    GoogleGenAICompat,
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
    is_valid_base64_signature,
    normalize_json_schema_spec,
    parse_json_with_repair,
    sanitize_surrogates,
)

_GEMINI_3PLUS_RE = re.compile(r"gemini-(?:[3-9]|\d{2,})(?:\.|[-_]|$)", re.IGNORECASE)
_GEMINI_3_PRO_RE = re.compile(r"gemini-3(?:\.\d+)?-pro(?:[-_]|$)", re.IGNORECASE)
_GEMINI_25_PRO_RE = re.compile(r"gemini-2[.-]5-pro(?:[-_]|$)", re.IGNORECASE)
_THINKING_LEVEL_MODEL_RE = re.compile(
    r"(?:gemini-(?:[3-9]|\d{2,})(?:\.|[-_]|$)|gemini-flash-latest|gemma-4)",
    re.IGNORECASE,
)
_GEMINI_25_PRO_MIN_BUDGET = 128

# Gemini 2.5 Pro 与 Flash 默认预算表
_GEMINI_25_PRO_BUDGETS: dict[ThinkingLevel, int] = {
    "off": 0,
    "minimal": 1024,
    "low": 2048,
    "medium": 8192,
    "high": 16384,
    "xhigh": 24576,
    "max": 32768,
}
_GEMINI_25_FLASH_BUDGETS: dict[ThinkingLevel, int] = {
    "off": 0,
    "minimal": 1024,
    "low": 2048,
    "medium": 8192,
    "high": 16384,
    "xhigh": 24576,
    "max": 24576,
}

_GEMINI_UNSUPPORTED_SCHEMA_KEYS = frozenset({"$schema", "additionalProperties"})


def _normalize_google_stream_url(base_url: str, model_name: str) -> str:
    """标准化 Google GenAI streamGenerateContent SSE 接口 URL。"""
    stripped = base_url.rstrip("/")
    if ":streamGenerateContent" in stripped:
        return stripped if "alt=sse" in stripped else f"{stripped}?alt=sse"
    if "/models/" in stripped:
        return f"{stripped}:streamGenerateContent?alt=sse"
    if stripped.endswith("/v1beta") or stripped.endswith("/v1"):
        return f"{stripped}/models/{model_name}:streamGenerateContent?alt=sse"
    return f"{stripped}/v1beta/models/{model_name}:streamGenerateContent?alt=sse"


def uses_google_thinking_level(model_name: str, compat: GoogleGenAICompat) -> bool:
    """判定目标 Gemini 模型是否采用离散 thinkingLevel 体制（Gemini 3+/4+）。"""
    if compat.supports_thinking_level is not None:
        return compat.supports_thinking_level
    return bool(_THINKING_LEVEL_MODEL_RE.search(model_name))


def requires_google_tool_call_id(model_name: str, compat: GoogleGenAICompat) -> bool:
    """判定目标模型是否要求在 functionCall/functionResponse 中携带 id 字段。"""
    if compat.requires_tool_call_id is not None:
        return compat.requires_tool_call_id
    lower = model_name.lower()
    return bool(_GEMINI_3PLUS_RE.search(lower)) or "claude" in lower or "gpt-oss" in lower


def supports_google_multimodal_function_response(model_name: str, compat: GoogleGenAICompat) -> bool:
    """判定目标模型是否支持在 functionResponse.parts 内直接嵌入多模态图片。"""
    if compat.supports_multimodal_function_response is not None:
        return compat.supports_multimodal_function_response
    return bool(_GEMINI_3PLUS_RE.search(model_name))


def rewrite_const_as_enum(schema: Any) -> Any:
    """递归将 JSON Schema 中的 const 改写为单值 enum（Gemini 忽略 const 但遵守 enum）。"""
    if isinstance(schema, list):
        return [rewrite_const_as_enum(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    out: dict[str, Any] = {}
    for key, val in schema.items():
        if key == "const":
            if "enum" not in schema:
                out["enum"] = [val]
            continue
        out[key] = rewrite_const_as_enum(val)
    return out


def clean_gemini_response_schema(schema: Any) -> Any:
    """为 generationConfig.responseSchema 执行 const->enum 重写并移除不兼容元键。"""
    if isinstance(schema, list):
        return [clean_gemini_response_schema(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    rewritten = rewrite_const_as_enum(schema)
    return {
        k: clean_gemini_response_schema(v)
        for k, v in rewritten.items()
        if k not in _GEMINI_UNSUPPORTED_SCHEMA_KEYS
    }


def retain_thought_signature(current: str | None, incoming: str | None) -> str | None:
    """在流式增量期间保留 thoughtSignature，仅当收到非空新签名时覆写，绝不被 None 冲掉。"""
    if incoming and incoming.strip():
        return incoming
    return current


def _is_gemini_3_pro(model_name: str) -> bool:
    """判定是否为 Gemini 3 Pro 系列（拒绝 MINIMAL 档位，最低仅接受 LOW）。"""
    return bool(_GEMINI_3_PRO_RE.search(model_name))


def _is_gemini_25_pro(model_name: str) -> bool:
    """判定是否为 Gemini 2.5 Pro 系列（拒绝 thinkingBudget=0，最低预算为 128）。"""
    return bool(_GEMINI_25_PRO_RE.search(model_name))


def _map_google_thinking_level(level: ThinkingLevel, model_name: str = "") -> str:
    """按模型系列将统一 ThinkingLevel 裁剪映射至 Gemini 3+/4+ 合法 thinkingLevel 枚举值。

    规则：
    - Gemini 3 Pro 拒绝 MINIMAL，off 与 minimal 均回退至 LOW；
    - xhigh 与 max 统一裁剪到合法上限 HIGH，避免下发 XHIGH 触发 400。
    """
    is_g3_pro = _is_gemini_3_pro(model_name)
    mapping: dict[str, str] = {
        "off": "LOW" if is_g3_pro else "MINIMAL",
        "minimal": "LOW" if is_g3_pro else "MINIMAL",
        "low": "LOW",
        "medium": "MEDIUM",
        "high": "HIGH",
        "xhigh": "HIGH",
        "max": "HIGH",
    }
    return mapping.get(level, level.upper())


def _map_google_finish_reason(raw: str | None) -> StopReason:
    """将 Gemini finishReason 映射为统一 StopReason。"""
    if raw in ("MAX_TOKENS", "CONTINUATION"):
        return "length"
    if raw in (
        "SAFETY",
        "RECITATION",
        "PROHIBITED_CONTENT",
        "BLOCKLIST",
        "SPII",
        "MALFORMED_FUNCTION_CALL",
        "IMAGE_SAFETY",
    ):
        return "error"
    return "stop"


class GoogleGenAIDriver(BaseDriver):
    """Google GenAI (Gemini) REST SSE 协议驱动。"""

    api_type = "google-genai"

    def build_request(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> tuple[str, dict[str, str], dict[str, Any], GoogleGenAICompat]:
        """构造 Google GenAI streamGenerateContent 请求 URL、请求头与请求体。"""
        compat = GoogleGenAICompat.model_validate(provider.compat_json or {})
        cleaned_messages = prepare_messages_for_model(
            context.messages,
            model,
            self.api_type,
            base_url=provider.base_url,
            enforce_strict_alternation=True,
        )

        use_tool_id = requires_google_tool_call_id(model.model_name, compat)
        multimodal_fr = supports_google_multimodal_function_response(model.model_name, compat)
        contents = self._convert_contents(
            cleaned_messages,
            model,
            use_tool_id=use_tool_id,
            multimodal_fr=multimodal_fr,
        )

        max_tokens = self.resolve_clamped_max_tokens(model, context, options)
        thinking_level = self.resolve_thinking_level(model, options)

        gen_config: dict[str, Any] = {
            "maxOutputTokens": max_tokens,
        }
        if options.temperature is not None:
            gen_config["temperature"] = options.temperature
        if options.top_p is not None:
            gen_config["topP"] = options.top_p
        if options.frequency_penalty is not None:
            gen_config["frequencyPenalty"] = options.frequency_penalty
        if options.presence_penalty is not None:
            gen_config["presencePenalty"] = options.presence_penalty

        # Thinking 双体制配置（Gemini 3+/4+ thinkingLevel vs Gemini 2.5 thinkingBudget，按模型系列裁剪）
        if model.supports_reasoning:
            if uses_google_thinking_level(model.model_name, compat):
                mapped_level = _map_google_thinking_level(thinking_level, model.model_name)
                if thinking_level != "off":
                    gen_config["thinkingConfig"] = {
                        "includeThoughts": True,
                        "thinkingLevel": mapped_level,
                    }
                else:
                    gen_config["thinkingConfig"] = {
                        "includeThoughts": False,
                        "thinkingLevel": mapped_level,
                    }
            else:
                is_25_pro = _is_gemini_25_pro(model.model_name)
                if thinking_level == "off":
                    if is_25_pro:
                        # Gemini 2.5 Pro 拒绝 thinkingBudget=0，回退至最低合法预算 128
                        gen_config["thinkingConfig"] = {
                            "includeThoughts": False,
                            "thinkingBudget": _GEMINI_25_PRO_MIN_BUDGET,
                        }
                    else:
                        gen_config["thinkingConfig"] = {"thinkingBudget": 0}
                else:
                    budgets = (
                        _GEMINI_25_FLASH_BUDGETS
                        if "flash" in model.model_name.lower()
                        else _GEMINI_25_PRO_BUDGETS
                    )
                    budget = (
                        options.thinking_budget_tokens
                        if options.thinking_budget_tokens is not None
                        else budgets.get(thinking_level, 8192)
                    )
                    if is_25_pro:
                        budget = max(_GEMINI_25_PRO_MIN_BUDGET, budget)
                    gen_config["thinkingConfig"] = {
                        "includeThoughts": True,
                        "thinkingBudget": budget,
                    }

        # Structured Output：按模型能力模式优先使用原生 responseMimeType + responseSchema
        if options.json_schema is not None:
            json_mode = options.json_output_mode_override or model.json_output_mode
            if json_mode == "prompt":
                pass
            elif json_mode in ("json_object", "tool_forcing"):
                gen_config["responseMimeType"] = "application/json"
            else:
                _name, schema_body, _strict = normalize_json_schema_spec(
                    options.json_schema,
                    default_name=options.json_schema_name,
                )
                gen_config["responseMimeType"] = "application/json"
                gen_config["responseSchema"] = clean_gemini_response_schema(schema_body)

        body: dict[str, Any] = {
            "contents": contents,
            "generationConfig": gen_config,
        }

        clean_sys = sanitize_surrogates(context.system_prompt)
        if clean_sys:
            body["systemInstruction"] = {"parts": [{"text": clean_sys}]}

        if context.tools:
            body["tools"] = [
                {
                    "functionDeclarations": [
                        self._convert_tool(t) for t in context.tools
                    ]
                }
            ]
            fc_config = self._build_function_calling_config(context.tools, options, compat)
            if fc_config:
                body["toolConfig"] = {"functionCallingConfig": fc_config}

        if compat.extra_body:
            body.update(compat.extra_body)

        api_key = self.resolve_api_key(provider)
        default_headers: dict[str, str | None] = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
        }
        if api_key:
            default_headers["x-goog-api-key"] = api_key

        headers = self.build_headers(default_headers, provider, options)
        url = _normalize_google_stream_url(provider.base_url, model.model_name)
        return url, headers, body, compat

    @staticmethod
    def _convert_tool(tool: ToolDef) -> dict[str, Any]:
        """转换统一 ToolDef 为 Gemini functionDeclaration 并执行 const->enum 重写。"""
        return {
            "name": tool.name,
            "description": tool.description,
            "parametersJsonSchema": rewrite_const_as_enum(tool.parameters),
        }

    @staticmethod
    def _build_function_calling_config(
        tools: list[ToolDef],
        options: StreamOptions,
        compat: GoogleGenAICompat,
    ) -> dict[str, Any] | None:
        """构建 Gemini toolConfig.functionCallingConfig。"""
        choice = options.tool_choice
        if choice is None:
            if compat.supports_strict_mode and any(t.strict for t in tools):
                return {"mode": "VALIDATED"}
            return None
        if isinstance(choice, str):
            lower = choice.lower()
            if lower == "none":
                return {"mode": "NONE"}
            if lower in ("required", "any"):
                return {"mode": "ANY"}
            return {"mode": "AUTO"}
        if isinstance(choice, dict) and choice.get("name"):
            return {
                "mode": "ANY",
                "allowedFunctionNames": [str(choice["name"])],
            }
        return None

    def _convert_contents(
        self,
        messages: list[Message],
        model: ModelConfig,
        *,
        use_tool_id: bool,
        multimodal_fr: bool,
    ) -> list[dict[str, Any]]:
        """将清洗后的消息序列转换为严格 user/model 交替的 Gemini contents 数组。"""
        contents: list[dict[str, Any]] = []
        idx = 0
        total = len(messages)

        while idx < total:
            msg = messages[idx]

            if isinstance(msg, UserMessage):
                parts = self._convert_user_parts(msg)
                if parts:
                    self._append_or_merge_content(contents, "user", parts)
                idx += 1
                continue

            if isinstance(msg, AssistantMessage):
                parts = self._convert_model_parts(msg, model, use_tool_id=use_tool_id)
                if parts:
                    self._append_or_merge_content(contents, "model", parts)
                idx += 1
                continue

            if isinstance(msg, ToolResultMessage):
                # 连续多条 ToolResultMessage 合并为同一条 role="user" 的 functionResponse parts
                fr_parts: list[dict[str, Any]] = []
                external_image_parts: list[dict[str, Any]] = []

                while idx < total and isinstance(messages[idx], ToolResultMessage):
                    tr = messages[idx]
                    assert isinstance(tr, ToolResultMessage)
                    texts = [b.text for b in tr.content if isinstance(b, TextBlock) and b.text]
                    images = (
                        [b for b in tr.content if isinstance(b, ImageBlock)]
                        if model.supports_vision
                        else []
                    )
                    text_val = "\n".join(texts) if texts else ("(see attached image)" if images else "")
                    response_payload = {"error": text_val} if tr.is_error else {"output": text_val}

                    fr_obj: dict[str, Any] = {
                        "name": tr.tool_name,
                        "response": response_payload,
                    }
                    if use_tool_id and tr.tool_call_id:
                        fr_obj["id"] = tr.tool_call_id

                    if images:
                        img_parts = [
                            {"inlineData": {"mimeType": img.mime_type, "data": img.data}}
                            for img in images
                        ]
                        if multimodal_fr:
                            fr_obj["parts"] = img_parts
                        else:
                            external_image_parts.extend(img_parts)

                    fr_parts.append({"functionResponse": fr_obj})
                    idx += 1

                if external_image_parts:
                    fr_parts.append({"text": "Attached image(s) from tool result:"})
                    fr_parts.extend(external_image_parts)

                # 若后紧跟普通 UserMessage，并入同一条 user content 保持严格交替
                while idx < total and isinstance(messages[idx], UserMessage):
                    next_user = messages[idx]
                    assert isinstance(next_user, UserMessage)
                    fr_parts.extend(self._convert_user_parts(next_user))
                    idx += 1

                if fr_parts:
                    self._append_or_merge_content(contents, "user", fr_parts)
                continue

            idx += 1

        return contents

    @staticmethod
    def _append_or_merge_content(
        contents: list[dict[str, Any]],
        role: str,
        parts: list[dict[str, Any]],
    ) -> None:
        """向 Gemini contents 追加 parts，相邻同角色自动合并。"""
        if contents and contents[-1]["role"] == role:
            contents[-1]["parts"].extend(parts)
        else:
            contents.append({"role": role, "parts": parts})

    @staticmethod
    def _convert_user_parts(msg: UserMessage) -> list[dict[str, Any]]:
        """转换 UserMessage 为 Gemini parts 数组。"""
        if isinstance(msg.content, str):
            return [{"text": msg.content}] if msg.content else []
        parts: list[dict[str, Any]] = []
        for block in msg.content:
            if isinstance(block, TextBlock) and block.text:
                parts.append({"text": block.text})
            elif isinstance(block, ImageBlock):
                parts.append(
                    {
                        "inlineData": {
                            "mimeType": block.mime_type,
                            "data": block.data,
                        }
                    }
                )
        return parts

    @staticmethod
    def _convert_model_parts(
        msg: AssistantMessage,
        model: ModelConfig,
        *,
        use_tool_id: bool,
    ) -> list[dict[str, Any]]:
        """转换 AssistantMessage 为 Gemini model parts，严格保留合法 base64 thoughtSignature 与空文本带签名。"""
        same_model = is_same_model_origin(msg, model, "google-genai")
        parts: list[dict[str, Any]] = []

        for block in msg.content:
            if isinstance(block, ThinkingBlock):
                if not same_model:
                    continue
                valid_sig = is_valid_base64_signature(block.thinking_signature)
                if not block.thinking and not valid_sig:
                    continue
                part: dict[str, Any] = {"thought": True, "text": block.thinking}
                if valid_sig:
                    part["thoughtSignature"] = block.thinking_signature
                parts.append(part)
            elif isinstance(block, TextBlock):
                valid_sig = same_model and is_valid_base64_signature(block.text_signature)
                # 关键协议要求：同源带合法 thoughtSignature 的空文本 part 必须保留回放，防推理链断裂
                if valid_sig:
                    parts.append(
                        {
                            "text": block.text,
                            "thoughtSignature": block.text_signature,
                        }
                    )
                elif block.text:
                    parts.append({"text": block.text})
            elif isinstance(block, ToolCallBlock):
                fc_obj: dict[str, Any] = {
                    "name": block.name,
                    "args": block.arguments,
                }
                if use_tool_id and block.id:
                    fc_obj["id"] = block.id
                fc_part: dict[str, Any] = {"functionCall": fc_obj}
                if same_model and is_valid_base64_signature(block.thought_signature):
                    fc_part["thoughtSignature"] = block.thought_signature
                parts.append(fc_part)

        return parts

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        """执行 Google GenAI SSE 流式解析并产出标准 StreamEvent。"""
        url, headers, body, compat = self.build_request(provider, model, context, options)
        compat_dict = compat.model_dump()
        acc = StreamAccumulator(
            provider_id=provider.id,
            api_type=self.api_type,
            model_name=model.model_name,
        )

        active_kind: str | None = None  # "thinking" | "text" | None
        active_index: int | None = None
        seen_fc_ids: set[str] = set()
        fc_counter = 0
        received_chunk_count = 0
        finish_reason_raw: str | None = None
        prompt_block_reason: str | None = None

        def _close_active_block() -> ThinkingEndEvent | TextEndEvent | None:
            nonlocal active_kind, active_index
            if active_kind is None or active_index is None:
                return None
            idx_to_close = active_index
            kind_to_close = active_kind
            active_kind = None
            active_index = None
            if kind_to_close == "thinking":
                acc.finish_thinking(idx_to_close)
                return ThinkingEndEvent(content_index=idx_to_close)
            acc.finish_text(idx_to_close)
            return TextEndEvent(content_index=idx_to_close)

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
                    chunk = parse_json_with_repair(raw_data)
                except Exception as exc:
                    raise RuntimeError(f"Google GenAI SSE JSON 解析失败: {exc}") from exc
                if not isinstance(chunk, dict):
                    continue
                received_chunk_count += 1

                if "error" in chunk and chunk["error"]:
                    err_obj = chunk["error"]
                    err_msg = (
                        err_obj.get("message", str(err_obj))
                        if isinstance(err_obj, dict)
                        else str(err_obj)
                    )
                    raise RuntimeError(f"Google GenAI 上游错误: {err_msg}")

                if chunk.get("responseId") and not acc.response_id:
                    acc.response_id = str(chunk["responseId"])

                prompt_fb = chunk.get("promptFeedback")
                if isinstance(prompt_fb, dict) and prompt_fb.get("blockReason"):
                    prompt_block_reason = str(prompt_fb["blockReason"])

                usage_meta = chunk.get("usageMetadata")
                if isinstance(usage_meta, dict):
                    self._extract_usage(usage_meta, acc)

                candidates = chunk.get("candidates")
                if not isinstance(candidates, list) or not candidates:
                    continue
                cand = candidates[0]
                if not isinstance(cand, dict):
                    continue

                content = cand.get("content")
                parts = content.get("parts") if isinstance(content, dict) else None
                if isinstance(parts, list):
                    for part in parts:
                        if not isinstance(part, dict):
                            continue
                        incoming_sig = part.get("thoughtSignature")
                        sig_str = str(incoming_sig) if isinstance(incoming_sig, str) else None

                        # 1. Function Call（一次性携带完整 args）
                        fc = part.get("functionCall")
                        if isinstance(fc, dict):
                            close_ev = _close_active_block()
                            if close_ev is not None:
                                yield close_ev

                            fc_name = str(fc.get("name") or "")
                            raw_fc_id = str(fc.get("id") or "")
                            if not raw_fc_id or raw_fc_id in seen_fc_ids:
                                fc_counter += 1
                                raw_fc_id = f"{fc_name}_{int(time.time() * 1000)}_{fc_counter}"
                            seen_fc_ids.add(raw_fc_id)

                            fc_args = fc.get("args")
                            args_dict = fc_args if isinstance(fc_args, dict) else {}
                            args_json = json.dumps(args_dict, ensure_ascii=False)

                            c_idx = acc.start_tool_call(
                                raw_fc_id,
                                fc_name,
                                thought_signature=sig_str if is_valid_base64_signature(sig_str) else None,
                            )
                            yield ToolCallStartEvent(content_index=c_idx, id=raw_fc_id, name=fc_name)
                            yield ToolCallDeltaEvent(content_index=c_idx, delta=args_json)
                            tc_block = acc.finish_tool_call(c_idx, pre_parsed_args=args_dict)
                            yield ToolCallEndEvent(content_index=c_idx, tool_call=tc_block)
                            continue

                        # 2. 文本与思考 part：唯一判据为 part.get("thought") is True
                        if "text" in part:
                            text_val = str(part.get("text") or "")
                            is_thought = part.get("thought") is True

                            if is_thought:
                                if active_kind != "thinking":
                                    close_ev = _close_active_block()
                                    if close_ev is not None:
                                        yield close_ev
                                    active_index = acc.start_thinking(signature=sig_str)
                                    active_kind = "thinking"
                                    yield ThinkingStartEvent(content_index=active_index)
                                assert active_index is not None
                                entry = acc.get_entry(active_index)
                                entry.thinking_signature = retain_thought_signature(
                                    entry.thinking_signature, sig_str
                                )
                                if text_val:
                                    acc.append_thinking(active_index, text_val)
                                    yield ThinkingDeltaEvent(content_index=active_index, delta=text_val)
                            else:
                                # 普通文本（含空文本但带 thoughtSignature 的特殊 part）
                                if not text_val and not sig_str:
                                    continue
                                if active_kind != "text":
                                    close_ev = _close_active_block()
                                    if close_ev is not None:
                                        yield close_ev
                                    active_index = acc.start_text(signature=sig_str)
                                    active_kind = "text"
                                    yield TextStartEvent(content_index=active_index)
                                assert active_index is not None
                                entry = acc.get_entry(active_index)
                                entry.text_signature = retain_thought_signature(
                                    entry.text_signature, sig_str
                                )
                                if text_val:
                                    acc.append_text(active_index, text_val)
                                    yield TextDeltaEvent(content_index=active_index, delta=text_val)

                cand_finish = cand.get("finishReason")
                if cand_finish:
                    finish_reason_raw = str(cand_finish)
                    acc.raw_stop_reason = finish_reason_raw

            close_ev = _close_active_block()
            if close_ev is not None:
                yield close_ev

            if not finish_reason_raw:
                if prompt_block_reason:
                    raise RuntimeError(
                        f"Google GenAI Prompt 被安全审核拦截: blockReason={prompt_block_reason}"
                    )
                raise RuntimeError(
                    f"Google GenAI 流异常终止：接收 {received_chunk_count} 个分片后未收到 finishReason"
                )

            stop_reason: StopReason = _map_google_finish_reason(finish_reason_raw)
            if acc.has_tool_calls() and stop_reason == "stop":
                stop_reason = "tool_use"

            if stop_reason == "error":
                err_msg = f"Google GenAI 因 {finish_reason_raw or 'error'} 终止输出"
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
    def _extract_usage(usage_meta: dict[str, Any], acc: StreamAccumulator) -> None:
        """提取 Gemini 用量：output 必须等于 candidatesTokenCount + thoughtsTokenCount。"""
        prompt_tokens = int(usage_meta.get("promptTokenCount") or 0)
        cached_tokens = int(usage_meta.get("cachedContentTokenCount") or 0)
        candidates_tokens = int(usage_meta.get("candidatesTokenCount") or 0)
        thoughts_tokens = int(usage_meta.get("thoughtsTokenCount") or 0)
        total_tokens = int(usage_meta.get("totalTokenCount") or 0)

        non_cached_input = max(0, prompt_tokens - cached_tokens)
        total_output = candidates_tokens + thoughts_tokens

        acc.usage.input = non_cached_input
        acc.usage.output = total_output
        acc.usage.cache_read = cached_tokens
        acc.usage.cache_write = 0
        acc.usage.reasoning = thoughts_tokens
        acc.usage.total_tokens = total_tokens or (non_cached_input + total_output + cached_tokens)
