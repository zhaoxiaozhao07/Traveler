"""跨供应商历史消息无损清洗管线（Cross-Provider Handoff）。

纯函数实现，绝不原地修改调用方传入的消息对象，确保数据库原始 turns 记录不受污染。
完整覆盖以下 9 项清洗与修复能力：
1. 三元组同源判定：(provider_id, api_type, model_name)；
2. 跨模型丢弃 ThinkingBlock，同模型保留签名或 redacted_thinking；
3. 跨模型剥离 TextBlock.text_signature 与 ToolCallBlock.thought_signature；
4. 非视觉模型将 UserMessage / ToolResultMessage 中的 ImageBlock 降级并折叠为占位文本；
5. 跨模型按目标协议规范化 tool_call_id 并同步映射 ToolResultMessage.tool_call_id；
6. 跳过 stop_reason 为 error / aborted 的不完整 AssistantMessage；
7. 正向孤儿 tool_call 自动合成错误 ToolResultMessage；
8. 反向孤儿 tool_result（无对应前置有效 tool_call 或重复结果）自动清理；
9. 空消息过滤、孤立 UTF-16 代理项清洗，以及 Anthropic/Gemini 严格 user/assistant 交替合并与首条占位补全。
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Literal

from app.llm.types import (
    ApiType,
    AssistantContentBlock,
    AssistantMessage,
    ImageBlock,
    Message,
    ModelConfig,
    OpenAICompletionsCompat,
    TextBlock,
    ThinkingBlock,
    ToolCallBlock,
    ToolResultMessage,
    UserContentBlock,
    UserMessage,
)
from app.llm.utils import sanitize_surrogates, short_hash

_INVALID_ID_CHARS_RE = re.compile(r"[^a-zA-Z0-9_-]")
_USER_IMAGE_PLACEHOLDER = "(image omitted: model does not support images)"
_TOOL_IMAGE_PLACEHOLDER = "(tool image omitted: model does not support images)"
_SESSION_RESUMED_PLACEHOLDER = "[Session resumed]"


def is_same_model_origin(
    msg: AssistantMessage,
    target_model: ModelConfig,
    target_api_type: ApiType,
) -> bool:
    """按 (provider_id, api_type, model_name) 三元组严格判定历史助手消息是否与目标模型同源。"""
    return (
        msg.provider_id == target_model.provider_id
        and msg.api_type == target_api_type
        and msg.model_name == target_model.model_name
    )


def _sanitize_json_value(value: Any) -> Any:
    """递归清理 JSON 兼容对象中所有字符串的孤立 UTF-16 代理项。"""
    if isinstance(value, str):
        return sanitize_surrogates(value)
    if isinstance(value, list):
        return [_sanitize_json_value(item) for item in value]
    if isinstance(value, dict):
        return {
            (sanitize_surrogates(k) if isinstance(k, str) else k): _sanitize_json_value(v)
            for k, v in value.items()
        }
    return value


def _truncate_id_with_hash(clean_id: str, raw_id: str, max_len: int) -> str:
    """将清洗后的 ID 安全截断至 max_len 以内，超长时附带短哈希保证唯一性。"""
    if len(clean_id) <= max_len:
        return clean_id
    digest = short_hash(raw_id)[:8]
    prefix_len = max(1, max_len - len(digest) - 1)
    return f"{clean_id[:prefix_len]}_{digest}"[:max_len]


def normalize_tool_call_id_for_api(
    api_type: ApiType,
    tool_call_id: str,
    *,
    model_name: str = "",
    base_url: str = "",
    tool_call_id_format: str = "default",
) -> str:
    """根据目标协议与兼容开关规范化历史 tool_call_id 的字符集与长度限制。"""
    raw = sanitize_surrogates(tool_call_id or "")
    if not raw:
        return f"tc_{short_hash('empty')}"

    if api_type == "openai-completions":
        is_openai_official = "api.openai.com" in base_url.lower()
        if "|" in raw:
            call_part, item_part = raw.split("|", 1)
            clean_call = _INVALID_ID_CHARS_RE.sub("_", call_part) or "call"
            clean_item = _INVALID_ID_CHARS_RE.sub("_", item_part)
            combined = f"{clean_call}_{clean_item}" if clean_item else clean_call
            max_len = 64 if tool_call_id_format == "alnum_64" else 40
            if len(combined) <= max_len:
                return combined
            return _truncate_id_with_hash(clean_call, raw, max_len)

        if tool_call_id_format == "openai_40" or is_openai_official:
            clean = _INVALID_ID_CHARS_RE.sub("_", raw) or f"call_{short_hash(raw)}"
            return _truncate_id_with_hash(clean, raw, 40)
        if tool_call_id_format == "alnum_64":
            clean = _INVALID_ID_CHARS_RE.sub("_", raw) or f"call_{short_hash(raw)}"
            return _truncate_id_with_hash(clean, raw, 64)
        # 默认保留合法字符，仅对超长或非法字符兜底清洗
        clean = _INVALID_ID_CHARS_RE.sub("_", raw)
        return _truncate_id_with_hash(clean or f"call_{short_hash(raw)}", raw, 64)

    if api_type == "openai-responses":
        if "|" in raw:
            call_part, item_part = raw.split("|", 1)
            clean_call = _INVALID_ID_CHARS_RE.sub("_", call_part).rstrip("_")
            if not clean_call:
                clean_call = f"call_{short_hash(raw)}"
            clean_call = _truncate_id_with_hash(clean_call, call_part, 64).rstrip("_")

            clean_item = _INVALID_ID_CHARS_RE.sub("_", item_part).rstrip("_")
            if not clean_item.startswith("fc_") or len(clean_item) > 64:
                clean_item = f"fc_{short_hash(item_part or raw)}"[:64]
            return f"{clean_call}|{clean_item}"

        clean = _INVALID_ID_CHARS_RE.sub("_", raw).rstrip("_")
        if not clean:
            clean = f"call_{short_hash(raw)}"
        return _truncate_id_with_hash(clean, raw, 64).rstrip("_")

    # anthropic-messages 与 google-genai 均要求 ^[a-zA-Z0-9_-]{1,64}$
    clean = _INVALID_ID_CHARS_RE.sub("_", raw)
    if not clean:
        clean = f"tc_{short_hash(raw)}"
    return _truncate_id_with_hash(clean, raw, 64)


def _normalize_user_blocks(
    content: str | list[UserContentBlock],
    *,
    supports_vision: bool,
    placeholder: str,
) -> list[UserContentBlock]:
    """清洗用户或工具结果块列表：处理孤立代理项，并在非视觉模型下折叠降级图片。"""
    if isinstance(content, str):
        cleaned = sanitize_surrogates(content)
        return [TextBlock(text=cleaned)] if cleaned.strip() else []

    out: list[UserContentBlock] = []
    last_was_placeholder = False

    for block in content:
        if isinstance(block, TextBlock):
            cleaned_text = sanitize_surrogates(block.text)
            if cleaned_text.strip():
                out.append(TextBlock(text=cleaned_text))
                last_was_placeholder = False
        elif isinstance(block, ImageBlock):
            if supports_vision:
                out.append(
                    ImageBlock(
                        data=sanitize_surrogates(block.data),
                        mime_type=sanitize_surrogates(block.mime_type),
                    )
                )
                last_was_placeholder = False
            elif not last_was_placeholder:
                out.append(TextBlock(text=placeholder))
                last_was_placeholder = True
    return out


def _as_user_blocks(msg: UserMessage) -> list[UserContentBlock]:
    """将 UserMessage.content 统一展开为块列表用于相邻合并。"""
    if isinstance(msg.content, str):
        return [TextBlock(text=msg.content)] if msg.content else []
    return list(msg.content)


def _extract_tool_result_text(msg: ToolResultMessage) -> str:
    """提取 ToolResultMessage 中的可读文本内容（用于可选降级策略）。"""
    parts = [block.text for block in msg.content if isinstance(block, TextBlock) and block.text.strip()]
    return "\n".join(parts).strip()


def prepare_messages_for_model(
    messages: Sequence[Message],
    target_model: ModelConfig,
    target_api_type: ApiType,
    *,
    compat: Mapping[str, Any] | OpenAICompletionsCompat | None = None,
    base_url: str = "",
    normalize_tool_call_id: Callable[[str], str] | None = None,
    enforce_strict_alternation: bool | None = None,
    orphan_tool_result_policy: Literal["drop", "downgrade_to_user"] = "drop",
) -> list[Message]:
    """执行跨供应商无损历史消息清洗管线，返回可直接送入目标驱动的合法消息列表。

    参数：
    - messages：原始对话历史消息序列（不会被原地修改）；
    - target_model：目标模型配置（用于同源判定与 supports_vision 判定）；
    - target_api_type：目标底层协议类型；
    - compat：可选协议兼容配置字典或模型，用于读取 tool_call_id_format 等参数；
    - base_url：目标供应商基础 URL，辅助 OpenAI 官方 40 字符 ID 判定；
    - normalize_tool_call_id：可选自定义 ID 规范化函数，不传则按目标协议自动选择；
    - enforce_strict_alternation：是否强制相邻同角色合并与首条 user 兜底，
      默认在 anthropic-messages 和 google-genai 下自动开启；
    - orphan_tool_result_policy：反向孤儿 tool_result 处理策略，默认 "drop" 清理。
    """
    if isinstance(compat, OpenAICompletionsCompat):
        id_format = compat.tool_call_id_format
    elif isinstance(compat, Mapping):
        id_format = str(compat.get("tool_call_id_format") or "default")
    else:
        id_format = "default"

    if normalize_tool_call_id is None:
        def _default_normalizer(raw_id: str) -> str:
            return normalize_tool_call_id_for_api(
                target_api_type,
                raw_id,
                model_name=target_model.model_name,
                base_url=base_url,
                tool_call_id_format=id_format,
            )

        id_normalizer = _default_normalizer
    else:
        id_normalizer = normalize_tool_call_id

    strict_alternation = (
        enforce_strict_alternation
        if enforce_strict_alternation is not None
        else target_api_type in ("anthropic-messages", "google-genai")
    )

    # 第一遍：图片降级、孤立代理项清洗、同源判定、Thinking/签名处理与 ToolCall ID 单射映射
    tool_call_id_map: dict[str, str] = {}
    used_mapped_ids: set[str] = set()
    first_pass: list[Message] = []

    for msg in messages:
        if isinstance(msg, UserMessage):
            if isinstance(msg.content, str):
                cleaned_str = sanitize_surrogates(msg.content)
                if cleaned_str.strip():
                    first_pass.append(UserMessage(content=cleaned_str))
            else:
                blocks = _normalize_user_blocks(
                    msg.content,
                    supports_vision=target_model.supports_vision,
                    placeholder=_USER_IMAGE_PLACEHOLDER,
                )
                if blocks:
                    first_pass.append(UserMessage(content=blocks))
            continue

        if isinstance(msg, ToolResultMessage):
            clean_tr_id = sanitize_surrogates(msg.tool_call_id)
            mapped_id = tool_call_id_map.get(clean_tr_id, clean_tr_id)
            blocks = _normalize_user_blocks(
                msg.content,
                supports_vision=target_model.supports_vision,
                placeholder=_TOOL_IMAGE_PLACEHOLDER,
            )
            first_pass.append(
                ToolResultMessage(
                    tool_call_id=mapped_id,
                    tool_name=sanitize_surrogates(msg.tool_name),
                    content=blocks,
                    is_error=msg.is_error,
                )
            )
            continue

        if isinstance(msg, AssistantMessage):
            # 错误或中断响应暂保留到第二遍跳过，确保其声明的 tool_call 不会进入映射表
            if msg.stop_reason in ("error", "aborted"):
                first_pass.append(msg.model_copy())
                continue

            same_model = is_same_model_origin(msg, target_model, target_api_type)
            cleaned_blocks: list[AssistantContentBlock] = []

            for block in msg.content:
                if isinstance(block, ThinkingBlock):
                    if not same_model:
                        # 跨模型/跨供应商：严格丢弃 ThinkingBlock，不转为正文以防模型误认
                        continue
                    cleaned_thinking = sanitize_surrogates(block.thinking)
                    if block.redacted or block.thinking_signature:
                        cleaned_blocks.append(
                            ThinkingBlock(
                                thinking=cleaned_thinking,
                                thinking_signature=block.thinking_signature,
                                redacted=block.redacted,
                            )
                        )
                    elif cleaned_thinking.strip():
                        cleaned_blocks.append(
                            ThinkingBlock(
                                thinking=cleaned_thinking,
                                thinking_signature=None,
                                redacted=False,
                            )
                        )
                elif isinstance(block, TextBlock):
                    cleaned_text = sanitize_surrogates(block.text)
                    kept_signature = block.text_signature if same_model else None
                    # 同模型带签名（如 Gemini 空文本带 thoughtSignature）必须保留回放
                    if kept_signature:
                        cleaned_blocks.append(
                            TextBlock(text=cleaned_text, text_signature=kept_signature)
                        )
                    elif cleaned_text.strip():
                        cleaned_blocks.append(TextBlock(text=cleaned_text, text_signature=None))
                elif isinstance(block, ToolCallBlock):
                    raw_tc_id = sanitize_surrogates(block.id)
                    if same_model:
                        new_tc_id = raw_tc_id
                        # 同源模型复用历史原始 ID 时主动清除早先异源映射，防止后续 ToolResult 串台
                        tool_call_id_map.pop(raw_tc_id, None)
                    else:
                        candidate = id_normalizer(raw_tc_id)
                        if candidate in used_mapped_ids and tool_call_id_map.get(raw_tc_id) != candidate:
                            suffix = short_hash(f"{raw_tc_id}:{len(used_mapped_ids)}")[:6]
                            max_len = 40 if target_api_type == "openai-completions" else 64
                            candidate = f"{candidate[: max(1, max_len - len(suffix) - 1)]}_{suffix}"
                        new_tc_id = candidate
                        if new_tc_id != raw_tc_id:
                            tool_call_id_map[raw_tc_id] = new_tc_id
                        else:
                            tool_call_id_map.pop(raw_tc_id, None)
                    used_mapped_ids.add(new_tc_id)

                    cleaned_blocks.append(
                        ToolCallBlock(
                            id=new_tc_id,
                            name=sanitize_surrogates(block.name),
                            arguments=_sanitize_json_value(block.arguments),
                            thought_signature=block.thought_signature if same_model else None,
                            arguments_error=block.arguments_error,
                        )
                    )

            first_pass.append(
                AssistantMessage(
                    content=cleaned_blocks,
                    provider_id=msg.provider_id,
                    api_type=msg.api_type,
                    model_name=msg.model_name,
                    response_id=msg.response_id if same_model else None,
                    usage=msg.usage.model_copy(),
                    stop_reason=msg.stop_reason,
                    raw_stop_reason=msg.raw_stop_reason,
                    error_message=msg.error_message,
                    duration_ms=msg.duration_ms,
                )
            )

    # 第二遍：跳过 error/aborted 与空消息 + 正向孤儿 tool_call 补全 + 反向孤儿 tool_result 清理
    second_pass: list[Message] = []
    pending_tool_calls: list[ToolCallBlock] = []
    active_tool_call_ids: set[str] = set()
    answered_tool_call_ids: set[str] = set()

    def _flush_orphan_tool_calls() -> None:
        nonlocal pending_tool_calls, active_tool_call_ids, answered_tool_call_ids
        if pending_tool_calls:
            for tc in pending_tool_calls:
                if tc.id not in answered_tool_call_ids:
                    second_pass.append(
                        ToolResultMessage(
                            tool_call_id=tc.id,
                            tool_name=tc.name,
                            content=[TextBlock(text="No result provided")],
                            is_error=True,
                        )
                    )
        pending_tool_calls = []
        active_tool_call_ids = set()
        answered_tool_call_ids = set()

    for msg in first_pass:
        if isinstance(msg, AssistantMessage):
            _flush_orphan_tool_calls()
            if msg.stop_reason in ("error", "aborted"):
                continue
            if not msg.content:
                continue
            second_pass.append(msg)
            tool_calls = [b for b in msg.content if isinstance(b, ToolCallBlock)]
            if tool_calls:
                pending_tool_calls = tool_calls
                active_tool_call_ids = {tc.id for tc in tool_calls}
                answered_tool_call_ids = set()
            continue

        if isinstance(msg, ToolResultMessage):
            if msg.tool_call_id in active_tool_call_ids and msg.tool_call_id not in answered_tool_call_ids:
                answered_tool_call_ids.add(msg.tool_call_id)
                second_pass.append(msg)
            elif orphan_tool_result_policy == "downgrade_to_user":
                # 若调用方显式要求保留反向孤儿文本信息，降级为普通用户消息，先闭合挂起调用
                _flush_orphan_tool_calls()
                fallback_text = _extract_tool_result_text(msg)
                if fallback_text:
                    second_pass.append(
                        UserMessage(content=f"[Historical tool output ({msg.tool_name})]: {fallback_text}")
                    )
            # 默认策略 "drop"：直接丢弃悬空或重复的反向孤儿 tool_result
            continue

        if isinstance(msg, UserMessage):
            _flush_orphan_tool_calls()
            second_pass.append(msg)

    _flush_orphan_tool_calls()

    if not strict_alternation:
        if not second_pass:
            return [UserMessage(content=_SESSION_RESUMED_PLACEHOLDER)]
        return second_pass

    # 第三遍：针对 Anthropic / Gemini 强制相邻同角色合并与首条必须为 user 兜底
    merged: list[Message] = []
    for msg in second_pass:
        if merged:
            prev = merged[-1]
            if isinstance(prev, UserMessage) and isinstance(msg, UserMessage):
                combined_blocks = _as_user_blocks(prev) + _as_user_blocks(msg)
                merged[-1] = UserMessage(content=combined_blocks)
                continue
            if isinstance(prev, AssistantMessage) and isinstance(msg, AssistantMessage):
                prev_same = is_same_model_origin(prev, target_model, target_api_type)
                msg_same = is_same_model_origin(msg, target_model, target_api_type)
                # 异源块已在第一遍剥离 Thinking 与全部签名；合并时优先保留最新同源块溯源，
                # 避免前条异源元数据覆盖后条同源块导致合法签名或思考块被下游驱动误判剥离。
                base_msg = msg if msg_same else (prev if prev_same else prev)
                merged[-1] = base_msg.model_copy(
                    update={"content": [*prev.content, *msg.content]}
                )
                continue
        merged.append(msg)

    if not merged:
        return [UserMessage(content=_SESSION_RESUMED_PLACEHOLDER)]

    if isinstance(merged[0], AssistantMessage):
        merged.insert(0, UserMessage(content=_SESSION_RESUMED_PLACEHOLDER))

    return merged
