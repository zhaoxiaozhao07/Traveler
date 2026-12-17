"""app/llm/handoff.py 跨供应商历史消息无损清洗管线单元测试。"""

from __future__ import annotations

import re

from app.llm.handoff import (
    is_same_model_origin,
    normalize_tool_call_id_for_api,
    prepare_messages_for_model,
)
from app.llm.types import (
    AssistantMessage,
    ImageBlock,
    ModelConfig,
    TextBlock,
    ThinkingBlock,
    ToolCallBlock,
    ToolResultMessage,
    UserMessage,
)


def _model(
    provider_id: str,
    model_name: str,
    *,
    supports_vision: bool = False,
    supports_reasoning: bool = True,
) -> ModelConfig:
    return ModelConfig(
        id=f"{provider_id}/{model_name}",
        provider_id=provider_id,
        model_name=model_name,
        context_window=128000,
        supports_vision=supports_vision,
        supports_reasoning=supports_reasoning,
    )


def test_same_model_origin_requires_all_three_tuple_fields() -> None:
    """验证同源判定严格要求 (provider_id, api_type, model_name) 三元组完全一致。"""
    target = _model("anthropic", "claude-sonnet-4-6")
    same = AssistantMessage(
        provider_id="anthropic",
        api_type="anthropic-messages",
        model_name="claude-sonnet-4-6",
        stop_reason="stop",
    )
    diff_provider = same.model_copy(update={"provider_id": "openrouter"})
    diff_api = same.model_copy(update={"api_type": "openai-completions"})
    diff_model = same.model_copy(update={"model_name": "claude-opus-4-6"})

    assert is_same_model_origin(same, target, "anthropic-messages") is True
    assert is_same_model_origin(diff_provider, target, "anthropic-messages") is False
    assert is_same_model_origin(diff_api, target, "anthropic-messages") is False
    assert is_same_model_origin(diff_model, target, "anthropic-messages") is False


def test_cross_model_drops_thinking_and_strips_signatures_without_mutating_input() -> None:
    """验证跨模型切换彻底丢弃 ThinkingBlock、剥离签名，且绝不原地修改输入对象。"""
    source_msg = AssistantMessage(
        provider_id="google",
        api_type="google-genai",
        model_name="gemini-2.5-pro",
        stop_reason="tool_use",
        content=[
            ThinkingBlock(thinking="内部思考", thinking_signature="QUJDRA=="),
            TextBlock(text="我先查一下", text_signature="QUJDRA=="),
            ToolCallBlock(
                id="call+with/bad=chars|item",
                name="lookup",
                arguments={"q": "天气"},
                thought_signature="QUJDRA==",
            ),
        ],
    )
    original_dump = source_msg.model_dump()

    target = _model("anthropic", "claude-sonnet-4-6")
    cleaned = prepare_messages_for_model(
        [
            UserMessage(content="帮我查天气"),
            source_msg,
            ToolResultMessage(
                tool_call_id="call+with/bad=chars|item",
                tool_name="lookup",
                content=[TextBlock(text="晴天")],
            ),
        ],
        target,
        "anthropic-messages",
    )

    # 输入对象未被污染
    assert source_msg.model_dump() == original_dump

    assert len(cleaned) == 3
    asst = cleaned[1]
    assert isinstance(asst, AssistantMessage)
    assert all(not isinstance(b, ThinkingBlock) for b in asst.content)
    assert isinstance(asst.content[0], TextBlock)
    assert asst.content[0].text_signature is None

    tc = asst.content[1]
    assert isinstance(tc, ToolCallBlock)
    assert tc.thought_signature is None
    assert re.match(r"^[a-zA-Z0-9_-]{1,64}$", tc.id)

    tr = cleaned[2]
    assert isinstance(tr, ToolResultMessage)
    assert tr.tool_call_id == tc.id


def test_same_model_preserves_signed_empty_text_redacted_thinking_and_signatures() -> None:
    """验证同源模型完整保留 redacted_thinking、空文本带签名（Gemini）与 thought_signature。"""
    target = _model("google", "gemini-3-pro")
    msgs = [
        UserMessage(content="继续"),
        AssistantMessage(
            provider_id="google",
            api_type="google-genai",
            model_name="gemini-3-pro",
            stop_reason="stop",
            content=[
                ThinkingBlock(thinking="", thinking_signature="QUJDRA==", redacted=False),
                ThinkingBlock(thinking="", thinking_signature="secret", redacted=True),
                TextBlock(text="", text_signature="QUJDRA=="),
                TextBlock(text="真正回答", text_signature="WVlZWQ=="),
            ],
        ),
    ]

    cleaned = prepare_messages_for_model(msgs, target, "google-genai")
    assert len(cleaned) == 2
    asst = cleaned[1]
    assert isinstance(asst, AssistantMessage)
    assert len(asst.content) == 4
    assert isinstance(asst.content[0], ThinkingBlock)
    assert asst.content[0].thinking_signature == "QUJDRA=="
    assert isinstance(asst.content[1], ThinkingBlock)
    assert asst.content[1].redacted is True
    assert isinstance(asst.content[2], TextBlock)
    assert asst.content[2].text == ""
    assert asst.content[2].text_signature == "QUJDRA=="


def test_non_vision_model_downgrades_and_collapses_consecutive_images() -> None:
    """验证非视觉模型将连续多张图片折叠降级为单条占位符，而视觉模型完整保留图片。"""
    img1 = ImageBlock(data="AAAA", mime_type="image/png")
    img2 = ImageBlock(data="BBBB", mime_type="image/jpeg")
    msgs = [
        UserMessage(content=[TextBlock(text="看看这两张图"), img1, img2]),
        AssistantMessage(
            provider_id="openai",
            api_type="openai-completions",
            model_name="gpt-4o",
            stop_reason="tool_use",
            content=[ToolCallBlock(id="tc_1", name="render", arguments={})],
        ),
        ToolResultMessage(
            tool_call_id="tc_1",
            tool_name="render",
            content=[img1, img2],
        ),
    ]

    text_only_model = _model("deepseek", "deepseek-chat", supports_vision=False)
    cleaned_no_vision = prepare_messages_for_model(msgs, text_only_model, "openai-completions")
    user_msg = cleaned_no_vision[0]
    assert isinstance(user_msg, UserMessage)
    assert isinstance(user_msg.content, list)
    assert len(user_msg.content) == 2
    assert isinstance(user_msg.content[1], TextBlock)
    assert "image omitted" in user_msg.content[1].text

    tr_msg = cleaned_no_vision[2]
    assert isinstance(tr_msg, ToolResultMessage)
    assert len(tr_msg.content) == 1
    assert isinstance(tr_msg.content[0], TextBlock)
    assert "tool image omitted" in tr_msg.content[0].text

    vision_model = _model("openai", "gpt-4o", supports_vision=True)
    cleaned_vision = prepare_messages_for_model(msgs, vision_model, "openai-completions")
    user_v = cleaned_vision[0]
    assert isinstance(user_v, UserMessage)
    assert isinstance(user_v.content, list)
    assert sum(1 for b in user_v.content if isinstance(b, ImageBlock)) == 2


def test_orphan_tool_calls_synthesized_and_reverse_orphan_tool_results_dropped() -> None:
    """验证跳过 error/aborted、正向孤儿 tool_call 补全错误结果以及反向孤儿 tool_result 彻底清理。"""
    target = _model("openai", "gpt-4o")
    msgs = [
        # 场景 1：开头历史截断遗留的反向孤儿 tool_result
        ToolResultMessage(
            tool_call_id="stale_before_truncation",
            tool_name="old_tool",
            content=[TextBlock(text="历史残留")],
        ),
        UserMessage(content="第一轮"),
        # 场景 2：正向孤儿 tool_call（后续直接跟了 UserMessage）
        AssistantMessage(
            provider_id="openai",
            api_type="openai-completions",
            model_name="gpt-4o",
            stop_reason="tool_use",
            content=[ToolCallBlock(id="tc_orphan", name="read_file", arguments={"p": "a.md"})],
        ),
        UserMessage(content="打断继续"),
        # 场景 3：aborted 的 assistant 携带半截 tool_call，且紧跟一条残留 tool_result
        AssistantMessage(
            provider_id="openai",
            api_type="openai-completions",
            model_name="gpt-4o",
            stop_reason="aborted",
            content=[ToolCallBlock(id="tc_aborted", name="write_file", arguments={})],
        ),
        ToolResultMessage(
            tool_call_id="tc_aborted",
            tool_name="write_file",
            content=[TextBlock(text="意外残留结果")],
        ),
        # 场景 4：正常 tool_call + 正常结果 + 重复结果（重复结果作为反向孤儿清理）
        AssistantMessage(
            provider_id="openai",
            api_type="openai-completions",
            model_name="gpt-4o",
            stop_reason="tool_use",
            content=[ToolCallBlock(id="tc_ok", name="search", arguments={"q": "x"})],
        ),
        ToolResultMessage(
            tool_call_id="tc_ok",
            tool_name="search",
            content=[TextBlock(text="正常命中")],
        ),
        ToolResultMessage(
            tool_call_id="tc_ok",
            tool_name="search",
            content=[TextBlock(text="重复结果应清理")],
        ),
    ]

    cleaned = prepare_messages_for_model(msgs, target, "openai-completions")
    # 预期序列：User("第一轮"), Asst(tc_orphan), SyntheticToolResult(tc_orphan, is_error=True),
    # User("打断继续"), Asst(tc_ok), ToolResult(tc_ok)
    assert len(cleaned) == 6
    assert isinstance(cleaned[0], UserMessage)
    assert isinstance(cleaned[1], AssistantMessage)
    assert isinstance(cleaned[2], ToolResultMessage)
    assert cleaned[2].tool_call_id == "tc_orphan"
    assert cleaned[2].is_error is True
    assert cleaned[2].content[0].text == "No result provided"
    assert isinstance(cleaned[3], UserMessage)
    assert isinstance(cleaned[4], AssistantMessage)
    assert isinstance(cleaned[5], ToolResultMessage)
    assert cleaned[5].tool_call_id == "tc_ok"
    assert cleaned[5].content[0].text == "正常命中"


def test_reverse_orphan_downgrade_policy_preserves_text_as_user_message() -> None:
    """验证可选 orphan_tool_result_policy='downgrade_to_user' 将孤儿结果降级为普通用户消息。"""
    target = _model("openai", "gpt-4o")
    cleaned = prepare_messages_for_model(
        [
            ToolResultMessage(
                tool_call_id="orphan_1",
                tool_name="memory_search",
                content=[TextBlock(text="关键记忆片段")],
            )
        ],
        target,
        "openai-completions",
        orphan_tool_result_policy="downgrade_to_user",
    )
    assert len(cleaned) == 1
    assert isinstance(cleaned[0], UserMessage)
    assert "关键记忆片段" in str(cleaned[0].content)


def test_strict_alternation_merges_adjacent_roles_and_prepends_placeholder_for_anthropic_gemini() -> None:
    """验证 Anthropic / Gemini 强制合并相邻同角色消息，并在首条为 assistant 时前置占位 user。"""
    target = _model("anthropic", "claude-sonnet-4-6")
    msgs = [
        # 主动消息导致首条为 assistant，且连续两条 assistant
        AssistantMessage(
            provider_id="anthropic",
            api_type="anthropic-messages",
            model_name="claude-sonnet-4-6",
            stop_reason="stop",
            content=[TextBlock(text="早上好！")],
        ),
        # 中间的 error 消息被跳过，导致两条 assistant 相邻
        AssistantMessage(
            provider_id="anthropic",
            api_type="anthropic-messages",
            model_name="claude-sonnet-4-6",
            stop_reason="error",
            content=[TextBlock(text="坏消息")],
        ),
        AssistantMessage(
            provider_id="anthropic",
            api_type="anthropic-messages",
            model_name="claude-sonnet-4-6",
            stop_reason="stop",
            content=[TextBlock(text="今天天气真好")],
        ),
        # 连续两条 user（中间夹一条空白 user 过滤掉）
        UserMessage(content="早安"),
        UserMessage(content="   "),
        UserMessage(content="我们去散步吧"),
    ]

    cleaned = prepare_messages_for_model(msgs, target, "anthropic-messages")
    assert [m.role for m in cleaned] == ["user", "assistant", "user"]
    assert cleaned[0].content == "[Session resumed]"

    merged_asst = cleaned[1]
    assert isinstance(merged_asst, AssistantMessage)
    assert [b.text for b in merged_asst.content if isinstance(b, TextBlock)] == [
        "早上好！",
        "今天天气真好",
    ]

    merged_user = cleaned[2]
    assert isinstance(merged_user, UserMessage)
    assert isinstance(merged_user.content, list)
    assert [b.text for b in merged_user.content if isinstance(b, TextBlock)] == [
        "早安",
        "我们去散步吧",
    ]


def test_tool_call_id_normalization_and_surrogate_cleanup() -> None:
    """验证 Responses 超长复合 ID 切到 Completions 控长 <=40 且无碰撞，并清理孤立代理项。"""
    long_resp_id_1 = "call_abcdefghijklmnopqrstuvwxyz1234567890|fc_item_alpha_0001_+/="
    long_resp_id_2 = "call_abcdefghijklmnopqrstuvwxyz1234567890|fc_item_beta_0002_+/="

    norm1 = normalize_tool_call_id_for_api(
        "openai-completions",
        long_resp_id_1,
        base_url="https://api.openai.com/v1",
    )
    norm2 = normalize_tool_call_id_for_api(
        "openai-completions",
        long_resp_id_2,
        base_url="https://api.openai.com/v1",
    )
    assert len(norm1) <= 40
    assert len(norm2) <= 40
    assert norm1 != norm2
    assert re.match(r"^[a-zA-Z0-9_-]+$", norm1)

    resp_norm = normalize_tool_call_id_for_api("openai-responses", "bad/call+id|weird+item")
    call_part, item_part = resp_norm.split("|", 1)
    assert item_part.startswith("fc_")
    assert len(call_part) <= 64
    assert len(item_part) <= 64

    # 代理项在用户文本与工具参数中被清理
    target = _model("openai", "gpt-4o")
    cleaned = prepare_messages_for_model(
        [
            UserMessage(content="测试\ud800代理"),
            AssistantMessage(
                provider_id="deepseek",
                api_type="openai-completions",
                model_name="deepseek-chat",
                stop_reason="tool_use",
                content=[
                    ToolCallBlock(
                        id="id_a",
                        name="fn",
                        arguments={"nested": ["值\udfff串"]},
                    )
                ],
            ),
            ToolResultMessage(
                tool_call_id="id_a",
                tool_name="fn",
                content=[TextBlock(text="结果\ud801好")],
            ),
        ],
        target,
        "openai-completions",
    )
    assert cleaned[0].content == "测试代理"
    assert cleaned[1].content[0].arguments == {"nested": ["值串"]}
    assert cleaned[2].content[0].text == "结果好"
