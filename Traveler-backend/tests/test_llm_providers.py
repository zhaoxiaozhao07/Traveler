"""四种底层 LLM 协议驱动与流式无 O(n^2) 膨胀/中断收口综合单元测试。"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest

from app.llm.providers import (
    AnthropicMessagesDriver,
    BaseDriver,
    GoogleGenAIDriver,
    OpenAICompletionsDriver,
    OpenAIResponsesDriver,
    clamp_max_tokens_to_context,
    detect_openai_compat,
    resolve_openai_compat,
)
from app.llm.types import (
    AssistantMessage,
    ImageBlock,
    LLMContext,
    ModelConfig,
    ProviderConfig,
    StreamDoneEvent,
    StreamErrorEvent,
    StreamEvent,
    StreamOptions,
    TextBlock,
    TextDeltaEvent,
    ThinkingBlock,
    ThinkingDeltaEvent,
    ToolCallBlock,
    ToolCallDeltaEvent,
    ToolCallEndEvent,
    ToolDef,
    ToolResultMessage,
    UserMessage,
)


def _sse_bytes(chunks: list[str]) -> bytes:
    """将 SSE 事件文本列表拼装为 UTF-8 字节流。"""
    return "".join(chunks).encode("utf-8")


class _SlowChunkStream(httpx.AsyncByteStream):
    """可控延迟的异步字节流，用于精确验证 abort_event 与 CancelledError 毫秒级中断。"""

    def __init__(
        self,
        chunks: list[bytes],
        *,
        delay_before_index: int | None = None,
        delay_seconds: float = 5.0,
        raise_cancelled_at: int | None = None,
        on_chunk_yielded: asyncio.Event | None = None,
    ) -> None:
        self._chunks = chunks
        self._delay_before_index = delay_before_index
        self._delay_seconds = delay_seconds
        self._raise_cancelled_at = raise_cancelled_at
        self._on_chunk_yielded = on_chunk_yielded

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for idx, chunk in enumerate(self._chunks):
            if self._raise_cancelled_at is not None and idx == self._raise_cancelled_at:
                raise asyncio.CancelledError("模拟任务取消")
            if self._delay_before_index is not None and idx == self._delay_before_index:
                await asyncio.sleep(self._delay_seconds)
            yield chunk
            if self._on_chunk_yielded is not None and idx == 0:
                self._on_chunk_yielded.set()


def _assert_no_partial_on_delta_events(events: list[StreamEvent]) -> None:
    """硬性断言：任何 *_delta 事件严禁附带 partial 或全量 message 字段。"""
    for ev in events:
        if isinstance(ev, (ThinkingDeltaEvent, TextDeltaEvent, ToolCallDeltaEvent)):
            dumped = ev.model_dump()
            assert "partial" not in dumped
            assert "message" not in dumped
            assert set(dumped.keys()) == {"type", "content_index", "delta"}


# ==============================================================================
# 1. OpenAI Chat Completions 驱动测试
# ==============================================================================


def test_openai_compat_auto_detection_and_override() -> None:
    """验证 OpenAI/DeepSeek/OpenRouter Claude/z.ai 自动探测及 compat_json 显式覆盖。"""
    openai_compat = detect_openai_compat("openai", "https://api.openai.com/v1", "o3")
    assert openai_compat.supports_developer_role is True
    assert openai_compat.supports_store is True
    assert openai_compat.max_tokens_field == "max_completion_tokens"
    assert openai_compat.tool_call_id_format == "openai_40"

    ds_compat = detect_openai_compat("deepseek", "https://api.deepseek.com/v1", "deepseek-reasoner")
    assert ds_compat.supports_developer_role is False
    assert ds_compat.supports_store is False
    assert ds_compat.max_tokens_field == "max_tokens"
    assert ds_compat.thinking_format == "deepseek"
    assert ds_compat.requires_reasoning_content_on_assistant is True

    or_claude = detect_openai_compat(
        "openrouter", "https://openrouter.ai/api/v1", "anthropic/claude-sonnet-4"
    )
    assert or_claude.cache_control_format == "anthropic"
    assert or_claude.thinking_format == "openrouter"
    assert or_claude.send_session_affinity_headers is True

    # 显式 compat_json 覆盖自动探测
    provider = ProviderConfig(
        id="deepseek",
        api_type="openai-completions",
        base_url="https://api.deepseek.com/v1",
        api_key="sk-ds",
        compat_json={
            "supports_developer_role": True,
            "supports_stream_usage": False,
            "max_tokens_field": "max_completion_tokens",
        },
    )
    model = ModelConfig(
        id="deepseek/deepseek-reasoner",
        provider_id="deepseek",
        model_name="deepseek-reasoner",
        context_window=128000,
        supports_reasoning=True,
    )
    resolved = resolve_openai_compat(provider, model)
    assert resolved.supports_developer_role is True
    assert resolved.supports_stream_usage is False
    assert resolved.max_tokens_field == "max_completion_tokens"


async def test_openai_completions_request_and_stream_dedup_usage_and_json_schema() -> None:
    """验证 OpenAI Completions：assistant 纯字符串、三路 reasoning 去重、usage 缓存扣减与 json_schema。"""
    captured_body: dict[str, Any] = {}
    captured_headers: dict[str, str] = {}

    sse_payload = _sse_bytes(
        [
            'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"reasoning_content":"先分析","reasoning":"重复的思考绝不能加进来","content":"你好"}}]}\n\n',
            'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"，旅人"}}]}\n\n',
            'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"roll","arguments":"{\\"dice\\":"}}]}}]}\n\n',
            'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"20}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: {"id":"chatcmpl-1","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":200,"prompt_tokens_details":{"cached_tokens":600,"cache_write_tokens":100},"completion_tokens_details":{"reasoning_tokens":50}}}\n\n',
            "data: [DONE]\n\n",
        ]
    )

    def handler(request: httpx.Request) -> httpx.Response:
        captured_body.update(json.loads(request.content.decode("utf-8")))
        captured_headers.update(dict(request.headers))
        return httpx.Response(200, content=sse_payload)

    driver = OpenAICompletionsDriver()
    provider = ProviderConfig(
        id="deepseek",
        api_type="openai-completions",
        base_url="https://api.deepseek.com/v1",
        api_key="sk-test-ds",
    )
    model = ModelConfig(
        id="deepseek/deepseek-reasoner",
        provider_id="deepseek",
        model_name="deepseek-reasoner",
        context_window=128000,
        max_output_tokens=4096,
        supports_reasoning=True,
        input_price_per_m=1.0,
        output_price_per_m=2.0,
    )
    context = LLMContext(
        system_prompt="你是资深叙事者",
        messages=[
            UserMessage(content="开始冒险"),
            AssistantMessage(
                provider_id="deepseek",
                api_type="openai-completions",
                model_name="deepseek-reasoner",
                stop_reason="stop",
                content=[TextBlock(text="一段纯文本历史回复")],
            ),
            UserMessage(content="投掷骰子"),
        ],
        tools=[ToolDef(name="roll", description="掷骰", parameters={"type": "object", "properties": {}})],
    )
    opts = StreamOptions(
        thinking_level="high",
        json_schema={"type": "object", "properties": {"tier": {"type": "string"}}, "required": ["tier"]},
        json_schema_name="director_decision",
    )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        events = [ev async for ev in driver.stream(provider, model, context, opts, client=client)]

    _assert_no_partial_on_delta_events(events)

    # 验证请求体细节
    assert captured_body["stream"] is True
    assert captured_body["stream_options"] == {"include_usage": True}
    assert captured_body["max_tokens"] == 4096
    assert "store" not in captured_body  # DeepSeek 非标端点不发 store
    assert captured_body["thinking"] == {"type": "enabled"}
    assert captured_body["response_format"]["type"] == "json_schema"
    assert captured_body["response_format"]["json_schema"]["name"] == "director_decision"

    # assistant 正文必须是纯字符串且 DeepSeek 补齐空 reasoning_content
    hist_asst = captured_body["messages"][2]
    assert hist_asst["role"] == "assistant"
    assert isinstance(hist_asst["content"], str)
    assert hist_asst["content"] == "一段纯文本历史回复"
    assert hist_asst["reasoning_content"] == ""

    # 验证三路 reasoning 去重（不含重复文本）与先 reasoning 后 content 顺序
    done_ev = events[-1]
    assert isinstance(done_ev, StreamDoneEvent)
    assert done_ev.stop_reason == "tool_use"
    blocks = done_ev.message.content
    assert isinstance(blocks[0], ThinkingBlock)
    assert blocks[0].thinking == "先分析"
    assert blocks[0].thinking_signature == "reasoning_content"
    assert isinstance(blocks[1], TextBlock)
    assert blocks[1].text == "你好，旅人"
    assert isinstance(blocks[2], ToolCallBlock)
    assert blocks[2].id == "call_1"
    assert blocks[2].arguments == {"dice": 20}

    # 验证 input = prompt(1000) - cache_read(600) - cache_write(100) = 300
    assert done_ev.usage.input == 300
    assert done_ev.usage.cache_read == 600
    assert done_ev.usage.cache_write == 100
    assert done_ev.usage.output == 200
    assert done_ev.usage.reasoning == 50


def test_openai_completions_openrouter_claude_three_cache_breakpoints() -> None:
    """验证 OpenRouter Claude 3 断点 cache_control（system、末 tool、末对话消息文本块）及 1h TTL。"""
    driver = OpenAICompletionsDriver()
    provider = ProviderConfig(
        id="openrouter",
        api_type="openai-completions",
        base_url="https://openrouter.ai/api/v1",
        api_key="sk-or",
    )
    model = ModelConfig(
        id="openrouter/anthropic/claude-sonnet-4",
        provider_id="openrouter",
        model_name="anthropic/claude-sonnet-4",
        context_window=200000,
        cache_retention="long",
    )
    context = LLMContext(
        system_prompt="系统设定",
        messages=[UserMessage(content="你好")],
        tools=[
            ToolDef(name="t1", description="d1"),
            ToolDef(name="t2", description="d2"),
        ],
    )
    _url, headers, body, _compat = driver.build_request(
        provider,
        model,
        context,
        StreamOptions(session_id="sess_1"),
    )
    expected_cc = {"type": "ephemeral", "ttl": "1h"}
    assert body["messages"][0]["content"][0]["cache_control"] == expected_cc
    assert "cache_control" not in body["tools"][0]
    assert body["tools"][1]["cache_control"] == expected_cc
    assert body["messages"][-1]["content"][0]["cache_control"] == expected_cc
    assert headers["x-session-id"] == "sess_1"


# ==============================================================================
# 2. OpenAI Responses 驱动测试
# ==============================================================================


async def test_openai_responses_request_stream_composite_id_and_azure_backfill() -> None:
    """验证 OpenAI Responses：扁平 input、store:false、max_output_tokens>=16、复合 ID 与 Azure 终态回填。"""
    captured_body: dict[str, Any] = {}

    sse_payload = _sse_bytes(
        [
            'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_001"}}\n\n',
            'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"rs_001","type":"reasoning","summary":[]}}\n\n',
            'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","output_index":0,"delta":"思考步骤一"}\n\n',
            'event: response.reasoning_summary_part.done\ndata: {"type":"response.reasoning_summary_part.done","output_index":0}\n\n',
            'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","output_index":0,"delta":"思考步骤二"}\n\n',
            # 模拟 Azure：output_item.done 阶段未返回 encrypted_content
            'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"rs_001","type":"reasoning","summary":[]}}\n\n',
            'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"msg_001","type":"message","phase":"commentary"}}\n\n',
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":1,"delta":"正在查询"}\n\n',
            'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":1,"item":{"id":"msg_001","type":"message","phase":"commentary"}}\n\n',
            'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":2,"item":{"id":"fc_999","type":"function_call","call_id":"call_999","name":"get_state"}}\n\n',
            'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":2,"delta":"{\\"k\\":"}\n\n',
            'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","output_index":2,"arguments":"{\\"k\\":\\"v\\"}"}\n\n',
            'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":2,"item":{"id":"fc_999","type":"function_call","call_id":"call_999","name":"get_state","arguments":"{\\"k\\":\\"v\\"}"}}\n\n',
            # Azure 终态回填 encrypted_content
            'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_001","status":"completed","output":[{"id":"rs_001","type":"reasoning","encrypted_content":"ENC_BLOB_XYZ"}],"usage":{"input_tokens":500,"output_tokens":120,"total_tokens":620,"input_tokens_details":{"cached_tokens":200},"output_tokens_details":{"reasoning_tokens":40}}}}\n\n',
        ]
    )

    def handler(request: httpx.Request) -> httpx.Response:
        captured_body.update(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, content=sse_payload)

    driver = OpenAIResponsesDriver()
    provider = ProviderConfig(
        id="openai",
        api_type="openai-responses",
        base_url="https://api.openai.com/v1",
        api_key="sk-openai",
    )
    model = ModelConfig(
        id="openai/o4-mini",
        provider_id="openai",
        model_name="o4-mini",
        context_window=200000,
        max_output_tokens=10,  # 触发 >=16 下限保护
        supports_vision=True,
        supports_reasoning=True,
    )
    context = LLMContext(
        system_prompt="核心指令",
        messages=[
            UserMessage(content="检查状态"),
            AssistantMessage(
                provider_id="openai",
                api_type="openai-responses",
                model_name="o4-mini",
                stop_reason="tool_use",
                content=[
                    ToolCallBlock(id="call_prev|fc_prev", name="ping", arguments={"n": 1}),
                ],
            ),
            ToolResultMessage(
                tool_call_id="call_prev|fc_prev",
                tool_name="ping",
                content=[TextBlock(text="pong"), ImageBlock(data="AAAA", mime_type="image/png")],
            ),
        ],
        tools=[ToolDef(name="get_state", description="查状态")],
    )
    opts = StreamOptions(
        thinking_level="medium",
        max_tokens=8,
        json_schema={"type": "object", "properties": {"ok": {"type": "boolean"}}},
    )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        events = [ev async for ev in driver.stream(provider, model, context, opts, client=client)]

    _assert_no_partial_on_delta_events(events)

    # 验证请求构造
    assert captured_body["store"] is False
    assert captured_body["max_output_tokens"] == 16
    assert captured_body["include"] == ["reasoning.encrypted_content"]
    assert captured_body["reasoning"]["effort"] == "medium"
    assert captured_body["text"]["format"]["type"] == "json_schema"
    assert captured_body["input"][0]["role"] == "developer"
    # 同源 function_call 保留 fc_ id 且携带 status=completed
    fc_input = next(i for i in captured_body["input"] if i.get("type") == "function_call")
    assert fc_input["id"] == "fc_prev"
    assert fc_input["call_id"] == "call_prev"
    assert fc_input["status"] == "completed"
    # 原生多模态 function_call_output
    fco_input = next(i for i in captured_body["input"] if i.get("type") == "function_call_output")
    assert fco_input["call_id"] == "call_prev"
    assert isinstance(fco_input["output"], list)
    assert fco_input["output"][1]["type"] == "input_image"

    # 验证流式输出与 Azure encrypted_content 终态回填
    done_ev = events[-1]
    assert isinstance(done_ev, StreamDoneEvent)
    assert done_ev.stop_reason == "tool_use"
    assert done_ev.message.response_id == "resp_001"

    tb = done_ev.message.content[0]
    assert isinstance(tb, ThinkingBlock)
    assert tb.thinking == "思考步骤一\n\n思考步骤二"
    assert tb.thinking_signature is not None
    assert "ENC_BLOB_XYZ" in tb.thinking_signature

    txt = done_ev.message.content[1]
    assert isinstance(txt, TextBlock)
    assert txt.text == "正在查询"
    assert txt.text_signature is not None
    assert json.loads(txt.text_signature)["phase"] == "commentary"

    tc = done_ev.message.content[2]
    assert isinstance(tc, ToolCallBlock)
    assert tc.id == "call_999|fc_999"
    assert tc.arguments == {"k": "v"}

    # input = 500 - 200 = 300
    assert done_ev.usage.input == 300
    assert done_ev.usage.cache_read == 200
    assert done_ev.usage.output == 120
    assert done_ev.usage.reasoning == 40


# ==============================================================================
# 3. Anthropic Messages 驱动测试
# ==============================================================================


async def test_anthropic_three_cache_breakpoints_thinking_temperature_mutex_and_usage() -> None:
    """验证 Anthropic：精准 3 断点 cache_control、Adaptive 思考与 temperature 互斥、两阶段 Usage 不减缓存。"""
    captured_body: dict[str, Any] = {}
    captured_headers: dict[str, str] = {}

    sse_payload = _sse_bytes(
        [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ant_1","usage":{"input_tokens":400,"output_tokens":1,"cache_read_input_tokens":1000,"cache_creation_input_tokens":500,"cache_creation":{"ephemeral_1h_input_tokens":200}}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"深度推演"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_part1_"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"part2"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"回复正文"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
            # message_delta 故意不带 input_tokens，验证不会把 message_start 捕获的 400 清零
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":88,"output_tokens_details":{"thinking_tokens":30}}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]
    )

    def handler(request: httpx.Request) -> httpx.Response:
        captured_body.update(json.loads(request.content.decode("utf-8")))
        captured_headers.update(dict(request.headers))
        return httpx.Response(200, content=sse_payload)

    driver = AnthropicMessagesDriver()
    provider = ProviderConfig(
        id="anthropic",
        api_type="anthropic-messages",
        base_url="https://api.anthropic.com",
        api_key="sk-ant-test",
    )
    model = ModelConfig(
        id="anthropic/claude-opus-4-6",
        provider_id="anthropic",
        model_name="claude-opus-4-6",
        context_window=200000,
        max_output_tokens=16384,
        supports_vision=True,
        supports_reasoning=True,
        cache_retention="long",
        input_price_per_m=5.0,
        output_price_per_m=25.0,
    )
    context = LLMContext(
        system_prompt="角色设定前缀",
        messages=[
            UserMessage(content="第一问"),
            # 包含一个缺签名的同模型思考块（应降级为 text 防 400）与一个 tool_call
            AssistantMessage(
                provider_id="anthropic",
                api_type="anthropic-messages",
                model_name="claude-opus-4-6",
                stop_reason="tool_use",
                content=[
                    ThinkingBlock(thinking="缺失签名的历史思考", thinking_signature=None),
                    ToolCallBlock(id="toolu_1", name="inspect", arguments={}),
                ],
            ),
            # is_error=True 且含图片：必须拆分图片到本条 user 消息尾部
            ToolResultMessage(
                tool_call_id="toolu_1",
                tool_name="inspect",
                content=[TextBlock(text="执行报错"), ImageBlock(data="IMGDATA", mime_type="image/png")],
                is_error=True,
            ),
            UserMessage(content="请继续"),
        ],
        tools=[
            ToolDef(
                name="inspect",
                description="检查",
                parameters={"type": "object", "anyOf": [{"required": ["a"]}], "properties": {"a": {"type": "string"}}},
            )
        ],
    )
    # 故意传入 temperature=0.9，验证开启 thinking 时必须被互斥移除
    opts = StreamOptions(thinking_level="high", temperature=0.9)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        events = [ev async for ev in driver.stream(provider, model, context, opts, client=client)]

    _assert_no_partial_on_delta_events(events)

    # 1. 验证 Adaptive Thinking 显式下发 display="summarized" 与 temperature 严格互斥
    assert captured_body["thinking"] == {"type": "adaptive", "display": "summarized"}
    assert captured_body["output_config"] == {"effort": "high"}
    assert "temperature" not in captured_body
    assert captured_headers["x-api-key"] == "sk-ant-test"

    # 2. 验证精准 3 断点 cache_control（1h TTL）
    expected_cc = {"type": "ephemeral", "ttl": "1h"}
    assert captured_body["system"][0]["cache_control"] == expected_cc
    assert captured_body["tools"][-1]["cache_control"] == expected_cc
    assert captured_body["messages"][-1]["role"] == "user"
    assert captured_body["messages"][-1]["content"][-1]["cache_control"] == expected_cc
    # 工具 schema 剔除顶层 anyOf
    assert "anyOf" not in captured_body["tools"][0]["input_schema"]

    # 3. 验证签名缺失的思考块已降级为 text
    asst_wire = captured_body["messages"][1]
    assert asst_wire["role"] == "assistant"
    assert asst_wire["content"][0] == {"type": "text", "text": "缺失签名的历史思考"}

    # 4. 验证错误工具结果图片拆分，并与后续 UserMessage 合并在同条 user 消息中保持严格交替
    last_user_blocks = captured_body["messages"][2]["content"]
    assert last_user_blocks[0]["type"] == "tool_result"
    assert last_user_blocks[0]["is_error"] is True
    assert isinstance(last_user_blocks[0]["content"], str)
    assert "(image attached after the tool results)" in last_user_blocks[0]["content"]
    assert any(b.get("type") == "image" for b in last_user_blocks[1:])
    assert last_user_blocks[-1]["text"] == "请继续"

    # 5. 验证两阶段 Usage：input_tokens=400 严禁相减且未清零，cache_write_1h=200 完整提取
    done_ev = events[-1]
    assert isinstance(done_ev, StreamDoneEvent)
    assert done_ev.usage.input == 400
    assert done_ev.usage.output == 88
    assert done_ev.usage.cache_read == 1000
    assert done_ev.usage.cache_write == 500
    assert done_ev.usage.cache_write_1h == 200
    assert done_ev.usage.reasoning == 30
    assert isinstance(done_ev.message.content[0], ThinkingBlock)
    assert done_ev.message.content[0].thinking_signature == "sig_part1_part2"
    assert isinstance(done_ev.message.content[1], TextBlock)
    assert done_ev.message.content[1].text == "回复正文"


async def test_anthropic_json_schema_forced_single_tool_fallback() -> None:
    """验证 Anthropic 默认通过强制单工具调用兜底 json_schema，并归一为标准 JSON TextBlock 与 stop。"""
    captured_body: dict[str, Any] = {}

    sse_payload = _sse_bytes(
        [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s1","usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_s1","name":"director_decision","input":{}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"tier\\":\\"VIBE\\",\\"note\\":\\"风起\\",\\"state_changed\\":false}"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":20}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]
    )

    def handler(request: httpx.Request) -> httpx.Response:
        captured_body.update(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, content=sse_payload)

    driver = AnthropicMessagesDriver()
    provider = ProviderConfig(
        id="anthropic",
        api_type="anthropic-messages",
        base_url="https://api.anthropic.com",
        api_key="sk-ant",
    )
    model = ModelConfig(
        id="anthropic/claude-3-7-sonnet",
        provider_id="anthropic",
        model_name="claude-3-7-sonnet",
        context_window=200000,
        supports_reasoning=True,
    )
    context = LLMContext(system_prompt="BackAgent", messages=[UserMessage(content="评估节奏")])
    opts = StreamOptions(
        thinking_level="medium",  # 强制工具模式下应自动关闭 thinking
        json_schema={
            "name": "director_decision",
            "schema": {
                "type": "object",
                "properties": {
                    "tier": {"type": "string"},
                    "note": {"type": "string"},
                    "state_changed": {"type": "boolean"},
                },
                "required": ["tier", "note", "state_changed"],
            },
        },
    )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        msg = await driver.complete(provider, model, context, opts, client=client)

    assert captured_body["tool_choice"] == {"type": "tool", "name": "director_decision"}
    assert "thinking" not in captured_body
    assert msg.stop_reason == "stop"
    assert len(msg.content) == 1
    assert isinstance(msg.content[0], TextBlock)
    assert json.loads(msg.content[0].text) == {
        "tier": "VIBE",
        "note": "风起",
        "state_changed": False,
    }


# ==============================================================================
# 4. Google GenAI (Gemini) 驱动测试
# ==============================================================================


async def test_google_genai_thinking_regimes_signatures_output_sum_and_json_schema() -> None:
    """验证 Google GenAI：thought==True 判据、签名保留与空文本回放、3+/2.5 双体制、output=candidates+thoughts。"""
    captured_body: dict[str, Any] = {}
    captured_url = ""

    sse_payload = _sse_bytes(
        [
            # 第 1 块：thought=True 带合法 base64 签名
            'data: {"responseId":"gem_1","candidates":[{"content":{"parts":[{"thought":true,"text":"推理A","thoughtSignature":"QUJDRA=="}]}}]}\n\n',
            # 第 2 块：后续思考 delta 省略 thoughtSignature，验证不被 None 冲掉
            'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"推理B"}]}}]}\n\n',
            # 第 3 块：普通正文（不带 thought=True 但带 thoughtSignature，绝不能误判为 thinking！）
            'data: {"candidates":[{"content":{"parts":[{"text":"正文内容","thoughtSignature":"WVlZWQ=="}]}}]}\n\n',
            # 第 4 块：一次性 functionCall + usageMetadata（candidates=60, thoughts=40 -> output 必须为 100）
            'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_lore","args":{"topic":"森林"}},"thoughtSignature":"WlpaWg=="}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1000,"cachedContentTokenCount":300,"candidatesTokenCount":60,"thoughtsTokenCount":40,"totalTokenCount":1100}}\n\n',
        ]
    )

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal captured_url
        captured_url = str(request.url)
        captured_body.update(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, content=sse_payload)

    driver = GoogleGenAIDriver()
    provider = ProviderConfig(
        id="google",
        api_type="google-genai",
        base_url="https://generativelanguage.googleapis.com",
        api_key="AIza-test",
    )
    model_v3 = ModelConfig(
        id="google/gemini-3-pro",
        provider_id="google",
        model_name="gemini-3-pro",
        context_window=1000000,
        supports_vision=True,
        supports_reasoning=True,
    )
    context = LLMContext(
        system_prompt="世界观设定",
        messages=[
            UserMessage(content="看看设定"),
            # 包含一个同源“空文本带有效 base64 签名”的 TextBlock，必须保留回放
            AssistantMessage(
                provider_id="google",
                api_type="google-genai",
                model_name="gemini-3-pro",
                stop_reason="stop",
                content=[
                    TextBlock(text="", text_signature="QUJDRA=="),
                    TextBlock(text="普通回复", text_signature="bad-not-base64"),
                ],
            ),
            UserMessage(content="查询森林"),
        ],
        tools=[
            ToolDef(
                name="read_lore",
                description="查设定",
                parameters={
                    "type": "object",
                    "properties": {"mode": {"const": "strict"}, "topic": {"type": "string"}},
                },
            )
        ],
    )
    opts = StreamOptions(
        thinking_level="high",
        json_schema={"type": "object", "properties": {"kind": {"const": "forest"}}},
    )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        events = [ev async for ev in driver.stream(provider, model_v3, context, opts, client=client)]

    _assert_no_partial_on_delta_events(events)

    # 1. 验证请求构造（Gemini 3+ thinkingLevel、const->enum、空文本带签名保留、json_schema）
    assert "/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse" in captured_url
    assert captured_body["generationConfig"]["thinkingConfig"] == {
        "includeThoughts": True,
        "thinkingLevel": "HIGH",
    }
    assert captured_body["generationConfig"]["responseMimeType"] == "application/json"
    assert captured_body["generationConfig"]["responseSchema"]["properties"]["kind"] == {
        "enum": ["forest"]
    }
    fn_decl = captured_body["tools"][0]["functionDeclarations"][0]
    assert fn_decl["parametersJsonSchema"]["properties"]["mode"] == {"enum": ["strict"]}

    # 空文本带合法 base64 签名被完整回放，非法签名被剥离
    model_parts = captured_body["contents"][1]["parts"]
    assert model_parts[0] == {"text": "", "thoughtSignature": "QUJDRA=="}
    assert model_parts[1] == {"text": "普通回复"}

    # 2. 验证 Gemini 2.5 走 thinkingBudget 体制
    model_v25 = ModelConfig(
        id="google/gemini-2.5-flash",
        provider_id="google",
        model_name="gemini-2.5-flash",
        context_window=1000000,
        supports_reasoning=True,
    )
    _, _, body_25, _ = driver.build_request(
        provider,
        model_v25,
        LLMContext(messages=[UserMessage(content="hi")]),
        StreamOptions(thinking_level="medium"),
    )
    assert body_25["generationConfig"]["thinkingConfig"] == {
        "includeThoughts": True,
        "thinkingBudget": 8192,
    }

    # 3. 验证流式解析结果与关键计费语义 output = candidates(60) + thoughts(40) = 100
    done_ev = events[-1]
    assert isinstance(done_ev, StreamDoneEvent)
    assert done_ev.stop_reason == "tool_use"
    assert isinstance(done_ev.message.content[0], ThinkingBlock)
    assert done_ev.message.content[0].thinking == "推理A推理B"
    assert done_ev.message.content[0].thinking_signature == "QUJDRA=="
    assert isinstance(done_ev.message.content[1], TextBlock)
    assert done_ev.message.content[1].text == "正文内容"
    assert done_ev.message.content[1].text_signature == "WVlZWQ=="
    assert isinstance(done_ev.message.content[2], ToolCallBlock)
    assert done_ev.message.content[2].name == "read_lore"
    assert done_ev.message.content[2].thought_signature == "WlpaWg=="
    assert any(isinstance(ev, ToolCallEndEvent) for ev in events)

    assert done_ev.usage.input == 700
    assert done_ev.usage.cache_read == 300
    assert done_ev.usage.output == 100
    assert done_ev.usage.reasoning == 40


# ==============================================================================
# 5. Abort 中断、CancelledError 与网络/HTTP 异常收口测试
# ==============================================================================


async def test_abort_event_stops_stream_immediately_and_preserves_partial_content() -> None:
    """验证 abort_event 在流读半途触发时毫秒级停止，并保留已生成思考块与正文供落库。"""
    first_chunk_arrived = asyncio.Event()
    chunks = [
        'data: {"id":"c1","choices":[{"index":0,"delta":{"reasoning_content":"已生成的思考","content":"前半段正文"}}]}\n\n'.encode(),
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"永远不该到达的后半段"},"finish_reason":"stop"}]}\n\n'.encode(),
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            stream=_SlowChunkStream(
                chunks,
                delay_before_index=1,
                delay_seconds=10.0,
                on_chunk_yielded=first_chunk_arrived,
            ),
        )

    driver = OpenAICompletionsDriver()
    provider = ProviderConfig(
        id="openai",
        api_type="openai-completions",
        base_url="https://api.openai.com/v1",
        api_key="sk-test",
    )
    model = ModelConfig(
        id="openai/gpt-4o",
        provider_id="openai",
        model_name="gpt-4o",
        context_window=128000,
    )
    abort_event = asyncio.Event()

    async def abort_after_first_chunk() -> None:
        await first_chunk_arrived.wait()
        await asyncio.sleep(0.02)
        abort_event.set()

    killer = asyncio.create_task(abort_after_first_chunk())
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        events = [
            ev
            async for ev in driver.stream(
                provider,
                model,
                LLMContext(messages=[UserMessage(content="写长文")]),
                StreamOptions(abort_event=abort_event),
                client=client,
            )
        ]
    await killer

    err_ev = events[-1]
    assert isinstance(err_ev, StreamErrorEvent)
    assert err_ev.stop_reason == "aborted"
    assert err_ev.message.stop_reason == "aborted"
    assert len(err_ev.message.content) == 2
    assert isinstance(err_ev.message.content[0], ThinkingBlock)
    assert err_ev.message.content[0].thinking == "已生成的思考"
    assert isinstance(err_ev.message.content[1], TextBlock)
    assert err_ev.message.content[1].text == "前半段正文"


async def test_cancelled_error_and_http_errors_converted_to_stream_error_event() -> None:
    """验证 CancelledError 与 401/429 异常统一收口为流内 StreamErrorEvent，不抛出未捕获异常。"""
    chunks = [
        'data: {"id":"c2","choices":[{"index":0,"delta":{"content":"取消前片段"}}]}\n\n'.encode(),
        'data: {"id":"c2","choices":[{"index":0,"delta":{"content":"不可达"}}]}\n\n'.encode(),
    ]

    def cancel_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=_SlowChunkStream(chunks, raise_cancelled_at=1))

    driver = OpenAICompletionsDriver()
    provider = ProviderConfig(
        id="openai",
        api_type="openai-completions",
        base_url="https://api.openai.com/v1",
        api_key="sk-test",
    )
    model = ModelConfig(
        id="openai/gpt-4o",
        provider_id="openai",
        model_name="gpt-4o",
        context_window=128000,
    )

    async with httpx.AsyncClient(transport=httpx.MockTransport(cancel_handler)) as client:
        msg = await driver.complete(
            provider,
            model,
            LLMContext(messages=[UserMessage(content="hi")]),
            client=client,
        )
    assert msg.stop_reason == "aborted"
    assert len(msg.content) == 1
    assert isinstance(msg.content[0], TextBlock)
    assert msg.content[0].text == "取消前片段"

    # 401 错误不重试且收口为 StreamErrorEvent
    call_count = 0

    def auth_err_handler(request: httpx.Request) -> httpx.Response:
        nonlocal call_count
        call_count += 1
        return httpx.Response(401, json={"error": {"message": "Invalid API key"}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(auth_err_handler)) as client:
        events = [
            ev
            async for ev in driver.stream(
                provider,
                model,
                LLMContext(messages=[UserMessage(content="hi")]),
                StreamOptions(max_retries=2),
                client=client,
            )
        ]
    assert call_count == 1
    assert isinstance(events[-1], StreamErrorEvent)
    assert events[-1].stop_reason == "error"
    assert "Invalid API key" in events[-1].error_message

    # 429 自动重试 1 次后成功
    retry_calls = 0

    def retry_then_ok(request: httpx.Request) -> httpx.Response:
        nonlocal retry_calls
        retry_calls += 1
        if retry_calls == 1:
            return httpx.Response(429, headers={"retry-after-ms": "10"}, text="rate limited")
        return httpx.Response(
            200,
            content=_sse_bytes(
                [
                    'data: {"id":"c3","choices":[{"index":0,"delta":{"content":"重试成功"},"finish_reason":"stop"}]}\n\n',
                    "data: [DONE]\n\n",
                ]
            ),
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(retry_then_ok)) as client:
        ok_msg = await driver.complete(
            provider,
            model,
            LLMContext(messages=[UserMessage(content="hi")]),
            StreamOptions(max_retries=2),
            client=client,
        )
    assert retry_calls == 2
    assert ok_msg.stop_reason == "stop"
    assert isinstance(ok_msg.content[0], TextBlock)
    assert ok_msg.content[0].text == "重试成功"


async def test_openai_completions_reasoning_details_opaque_tool_images_and_finish_guard() -> None:
    """验证 OpenRouter reasoning_details/opaque 聚合回放、工具图片外挂及 finish_reason 护栏。"""
    sse_details = _sse_bytes(
        [
            'data: {"id":"or-1","choices":[{"index":0,"delta":{"reasoning_details":[{"index":0,"type":"reasoning.text","text":"思"},{"index":0,"type":"reasoning.text","text":"考"}]}}]}\n\n',
            'data: {"id":"or-1","choices":[{"index":0,"delta":{"content":"完成"},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
        ]
    )
    driver = OpenAICompletionsDriver()
    provider = ProviderConfig(
        id="openrouter",
        api_type="openai-completions",
        base_url="https://openrouter.ai/api/v1",
        api_key="sk-or",
        compat_json={
            "requires_assistant_after_tool_result": True,
            "requires_tool_result_name": True,
            "thinking_format": "chat-template",
            "chat_template_kwargs": {
                "enable_thinking": {"$var": "thinking.enabled"},
                "budget": {"$var": "thinking.budget"},
            },
            "thinking_token_budget_field": "thinking_budget",
        },
    )
    model = ModelConfig(
        id="openrouter/qwen/qwq",
        provider_id="openrouter",
        model_name="qwen/qwq",
        context_window=128000,
        max_output_tokens=8192,
        supports_vision=True,
        supports_reasoning=True,
    )
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda req: httpx.Response(200, content=sse_details))
    ) as client:
        msg = await driver.complete(
            provider,
            model,
            LLMContext(messages=[UserMessage(content="测试")]),
            StreamOptions(thinking_level="low"),
            client=client,
        )
    assert msg.stop_reason == "stop"
    assert isinstance(msg.content[0], ThinkingBlock)
    assert msg.content[0].thinking == "思考"
    assert msg.content[0].thinking_signature is not None
    assert json.loads(msg.content[0].thinking_signature)[0]["text"] == "思考"

    # 回放该消息 + 工具图片外挂与 assistant 桥接
    _, _, body, _ = driver.build_request(
        provider,
        model,
        LLMContext(
            messages=[
                UserMessage(content="开始"),
                msg,
                AssistantMessage(
                    provider_id="openrouter",
                    api_type="openai-completions",
                    model_name="qwen/qwq",
                    stop_reason="tool_use",
                    content=[ToolCallBlock(id="tc_img", name="gen_img", arguments={})],
                ),
                ToolResultMessage(
                    tool_call_id="tc_img",
                    tool_name="gen_img",
                    content=[ImageBlock(data="BASE64IMG", mime_type="image/png")],
                ),
            ]
        ),
        StreamOptions(thinking_level="low"),
    )
    assert body["thinking_budget"] == 2048
    assert body["chat_template_kwargs"] == {"enable_thinking": True, "budget": 2048}
    assert body["messages"][1]["reasoning_details"][0]["text"] == "思考"
    tool_msg = next(m for m in body["messages"] if m["role"] == "tool")
    assert tool_msg["name"] == "gen_img"
    # requires_assistant_after_tool_result 在 tool 与外挂图片 user 之间插入桥接 assistant
    tool_pos = body["messages"].index(tool_msg)
    assert body["messages"][tool_pos + 1]["role"] == "assistant"
    assert body["messages"][tool_pos + 2]["role"] == "user"
    assert body["messages"][tool_pos + 2]["content"][1]["type"] == "image_url"

    # 缺失 finish_reason 时：supports_finish_reason=True 报错，False 自动推断 stop
    no_finish_sse = _sse_bytes(
        ['data: {"id":"nf-1","choices":[{"index":0,"delta":{"content":"断流片段"}}]}\n\n', "data: [DONE]\n\n"]
    )
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda req: httpx.Response(200, content=no_finish_sse))
    ) as client:
        err_msg = await driver.complete(
            provider,
            model,
            LLMContext(messages=[UserMessage(content="x")]),
            client=client,
        )
        assert err_msg.stop_reason == "error"

        relaxed_provider = provider.model_copy(
            update={"compat_json": {**provider.compat_json, "supports_finish_reason": False}}
        )
        inferred_msg = await driver.complete(
            relaxed_provider,
            model,
            LLMContext(messages=[UserMessage(content="x")]),
            client=client,
        )
        assert inferred_msg.stop_reason == "stop"


async def test_responses_anthropic_google_protocol_edge_guards() -> None:
    """验证 Responses 断流护栏、Anthropic Budget/redacted/断流、Google 审核拦截与多模态工具结果。"""
    # 1. Responses 缺失 completed 终态报错 + 跨模型 function_call 省略 id
    resp_driver = OpenAIResponsesDriver()
    resp_provider = ProviderConfig(
        id="openai",
        api_type="openai-responses",
        base_url="https://api.openai.com/v1",
        api_key="sk-oai",
    )
    resp_model = ModelConfig(
        id="openai/o4-mini",
        provider_id="openai",
        model_name="o4-mini",
        context_window=200000,
        supports_reasoning=True,
    )
    _, _, cross_body, _ = resp_driver.build_request(
        resp_provider,
        resp_model,
        LLMContext(
            messages=[
                UserMessage(content="hi"),
                AssistantMessage(
                    provider_id="other_provider",
                    api_type="openai-responses",
                    model_name="other-model",
                    stop_reason="tool_use",
                    content=[ToolCallBlock(id="call_1|fc_1", name="fn", arguments={})],
                ),
                ToolResultMessage(tool_call_id="call_1|fc_1", tool_name="fn", content=[TextBlock(text="ok")]),
            ]
        ),
        StreamOptions(),
    )
    cross_fc = next(i for i in cross_body["input"] if i.get("type") == "function_call")
    assert "id" not in cross_fc

    truncated_resp = _sse_bytes(
        [
            'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_cut"}}\n\n',
            'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message"}}\n\n',
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"半截"}\n\n',
        ]
    )
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda req: httpx.Response(200, content=truncated_resp))
    ) as client:
        cut_msg = await resp_driver.complete(
            resp_provider,
            resp_model,
            LLMContext(messages=[UserMessage(content="x")]),
            client=client,
        )
    assert cut_msg.stop_reason == "error"
    assert cut_msg.content[0].text == "半截"

    # 2. Anthropic Budget 模式自动扩张 max_tokens、redacted_thinking、原生 json_schema 与缺 message_stop 断流
    ant_driver = AnthropicMessagesDriver()
    ant_provider = ProviderConfig(
        id="anthropic",
        api_type="anthropic-messages",
        base_url="https://api.anthropic.com",
        api_key="sk-ant",
        compat_json={"supports_native_json_schema": True},
    )
    ant_model = ModelConfig(
        id="anthropic/claude-3-7-sonnet",
        provider_id="anthropic",
        model_name="claude-3-7-sonnet",
        context_window=200000,
        max_output_tokens=16384,
        supports_reasoning=True,
    )
    _, _, ant_body, _, structured_name = ant_driver.build_request(
        ant_provider,
        ant_model,
        LLMContext(
            messages=[
                UserMessage(content="q"),
                AssistantMessage(
                    provider_id="anthropic",
                    api_type="anthropic-messages",
                    model_name="claude-3-7-sonnet",
                    stop_reason="stop",
                    content=[
                        ThinkingBlock(thinking="[Reasoning redacted]", thinking_signature="ENC_DATA", redacted=True),
                        TextBlock(text="ok"),
                    ],
                ),
                UserMessage(content="next"),
            ]
        ),
        StreamOptions(
            thinking_level="medium",
            max_tokens=4096,  # 小于 medium 8192 预算，应自动扩张 max_tokens 至 9216
            json_schema={"type": "object", "properties": {"a": {"type": "string"}}},
        ),
    )
    assert structured_name is None
    assert ant_body["thinking"] == {"type": "enabled", "budget_tokens": 8192}
    assert ant_body["max_tokens"] == 9216
    assert ant_body["output_config"]["format"]["type"] == "json_schema"
    assert ant_body["messages"][1]["content"][0] == {"type": "redacted_thinking", "data": "ENC_DATA"}

    ant_cut_sse = _sse_bytes(
        [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"m_cut","usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"SECRET_R"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        ]
    )
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda req: httpx.Response(200, content=ant_cut_sse))
    ) as client:
        ant_cut_msg = await ant_driver.complete(
            ant_provider,
            ant_model,
            LLMContext(messages=[UserMessage(content="x")]),
            client=client,
        )
    assert ant_cut_msg.stop_reason == "error"
    assert isinstance(ant_cut_msg.content[0], ThinkingBlock)
    assert ant_cut_msg.content[0].redacted is True
    assert ant_cut_msg.content[0].thinking_signature == "SECRET_R"

    # 3. Google GenAI Prompt 审核拦截与 Gemini 3+ 内嵌图片 vs Gemini 2.5 外挂图片
    g_driver = GoogleGenAIDriver()
    g_provider = ProviderConfig(
        id="google",
        api_type="google-genai",
        base_url="https://generativelanguage.googleapis.com",
        api_key="AIza-k",
    )
    g3_model = ModelConfig(
        id="google/gemini-3-pro",
        provider_id="google",
        model_name="gemini-3-pro",
        context_window=1000000,
        supports_vision=True,
    )
    g25_model = ModelConfig(
        id="google/gemini-2.5-pro",
        provider_id="google",
        model_name="gemini-2.5-pro",
        context_window=1000000,
        supports_vision=True,
    )
    tr_ctx = LLMContext(
        messages=[
            UserMessage(content="看图"),
            AssistantMessage(
                provider_id="google",
                api_type="google-genai",
                model_name="gemini-3-pro",
                stop_reason="tool_use",
                content=[ToolCallBlock(id="fc_1", name="snap", arguments={})],
            ),
            ToolResultMessage(
                tool_call_id="fc_1",
                tool_name="snap",
                content=[TextBlock(text="截图完成"), ImageBlock(data="AAAA", mime_type="image/png")],
            ),
        ]
    )
    _, _, g3_body, _ = g_driver.build_request(g_provider, g3_model, tr_ctx, StreamOptions())
    g3_fr = g3_body["contents"][2]["parts"][0]["functionResponse"]
    assert g3_fr["id"] == "fc_1"
    assert g3_fr["parts"][0]["inlineData"]["data"] == "AAAA"

    _, _, g25_body, _ = g_driver.build_request(g_provider, g25_model, tr_ctx, StreamOptions())
    g25_parts = g25_body["contents"][2]["parts"]
    assert "id" not in g25_parts[0]["functionResponse"]
    assert "parts" not in g25_parts[0]["functionResponse"]
    assert any("inlineData" in p for p in g25_parts[1:])

    blocked_sse = _sse_bytes(
        ['data: {"promptFeedback":{"blockReason":"PROHIBITED_CONTENT"}}\n\n']
    )
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda req: httpx.Response(200, content=blocked_sse))
    ) as client:
        blocked_msg = await g_driver.complete(
            g_provider,
            g3_model,
            LLMContext(messages=[UserMessage(content="bad")]),
            client=client,
        )
    assert blocked_msg.stop_reason == "error"
    assert "PROHIBITED_CONTENT" in (blocked_msg.error_message or "")


def test_thinking_off_omit_vs_explicit_disabled_compat() -> None:
    """验证 thinking_level=off 默认省略 thinking/reasoning（兼容 MiniMax-M4 等始终推理模型），显式开关才发 disabled/none。"""
    ctx = LLMContext(messages=[UserMessage(content="你好")])

    # 1. Anthropic Messages
    ant_driver = AnthropicMessagesDriver()
    ant_model = ModelConfig(
        id="p/MiniMax-M4",
        provider_id="p",
        model_name="MiniMax-M4",
        context_window=1000000,
        supports_reasoning=True,
    )
    ant_default = ProviderConfig(
        id="p",
        api_type="anthropic-messages",
        base_url="http://example.com/v1",
        api_key="sk-x",
    )
    _, _, body_default, _, _ = ant_driver.build_request(
        ant_default, ant_model, ctx, StreamOptions(thinking_level="off")
    )
    assert "thinking" not in body_default

    ant_explicit = ant_default.model_copy(update={"compat_json": {"send_thinking_disabled": True}})
    _, _, body_explicit, _, _ = ant_driver.build_request(
        ant_explicit, ant_model, ctx, StreamOptions(thinking_level="off")
    )
    assert body_explicit["thinking"] == {"type": "disabled"}

    # 2. OpenAI Responses
    resp_driver = OpenAIResponsesDriver()
    resp_model = ModelConfig(
        id="r/MiniMax-M4",
        provider_id="r",
        model_name="MiniMax-M4",
        context_window=1000000,
        supports_reasoning=True,
    )
    resp_default = ProviderConfig(
        id="r",
        api_type="openai-responses",
        base_url="http://example.com/v1",
        api_key="sk-x",
    )
    _, _, rbody_default, _ = resp_driver.build_request(
        resp_default, resp_model, ctx, StreamOptions(thinking_level="off")
    )
    assert "reasoning" not in rbody_default

    resp_explicit = resp_default.model_copy(update={"compat_json": {"send_reasoning_effort_none": True}})
    _, _, rbody_explicit, _ = resp_driver.build_request(
        resp_explicit, resp_model, ctx, StreamOptions(thinking_level="off")
    )
    assert rbody_explicit["reasoning"] == {"effort": "none"}


# ==============================================================================
# 6. 新增回归测试：动态上下文裁剪、密钥拦截、三家协议边界与 compat 驼峰别名
# ==============================================================================


async def test_base_clamp_max_tokens_to_context_and_resolve_api_key_guards() -> None:
    """验证 clamp_max_tokens_to_context 15% 裕度动态收缩，以及 resolve_api_key 拒绝未解密/未解析占位。"""
    model = ModelConfig(
        id="openrouter/anthropic/claude-sonnet-4",
        provider_id="openrouter",
        model_name="anthropic/claude-sonnet-4",
        context_window=32000,
        max_output_tokens=8192,
    )
    # 余量充足时不收缩
    assert clamp_max_tokens_to_context(None, model, estimated_input_tokens=2000) == 8192
    # 高水位：26000 * 1.15 = 29900 -> 剩余 2100
    assert clamp_max_tokens_to_context(8192, model, estimated_input_tokens=26000) == 2100
    # 极端满窗：不返回 0 或负数，保底合理正整数 256
    assert clamp_max_tokens_to_context(8192, model, estimated_input_tokens=31000) == 256
    # 请求本身小于保底值时保持原请求
    assert clamp_max_tokens_to_context(64, model, estimated_input_tokens=31000) == 64

    # 驱动 build_request 自动接入上下文动态收缩
    driver = OpenAICompletionsDriver()
    provider = ProviderConfig(
        id="openrouter",
        api_type="openai-completions",
        base_url="https://openrouter.ai/api/v1",
        api_key="sk-or",
    )
    big_text = "x" * (26000 * 4)  # 约 29715 tokens，叠加 15% 触发动态收缩
    _, _, body, _ = driver.build_request(
        provider,
        model,
        LLMContext(messages=[UserMessage(content=big_text)]),
        StreamOptions(),
    )
    assert 256 <= body["max_completion_tokens"] < 8192

    # resolve_api_key 拒绝未解密 enc: / 未解析 env: / 原始 Fernet 密文
    for bad_enc in ("enc:gAAAAAB_demo_cipher", "env:OPENAI_API_KEY", "gAAAAAB_raw_fernet_token"):
        bad_provider = ProviderConfig(
            id="p_bad",
            api_type="openai-completions",
            base_url="https://api.example.com/v1",
            api_key_enc=bad_enc,
        )
        with pytest.raises(ValueError):
            BaseDriver.resolve_api_key(bad_provider)

        # 经由 stream() 时统一收口为 StreamErrorEvent
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(lambda req: httpx.Response(200))
        ) as client:
            events = [
                ev
                async for ev in driver.stream(
                    bad_provider,
                    model,
                    LLMContext(messages=[UserMessage(content="hi")]),
                    client=client,
                )
            ]
        assert isinstance(events[-1], StreamErrorEvent)
        assert events[-1].stop_reason == "error"


async def test_google_genai_truncation_guard_and_model_thinking_clamps() -> None:
    """验证 Google GenAI 流式无 finishReason 断流报错，以及 2.5 Pro / 3 Pro / xhigh 思考档位裁剪。"""
    driver = GoogleGenAIDriver()
    provider = ProviderConfig(
        id="google",
        api_type="google-genai",
        base_url="https://generativelanguage.googleapis.com",
        api_key="AIza-test",
    )
    ctx = LLMContext(messages=[UserMessage(content="测试")])

    # 1. Gemini 2.5 Pro：off 回退至最低合法 budget 128；2.5 Flash：off 保持 0
    g25_pro = ModelConfig(
        id="google/gemini-2.5-pro",
        provider_id="google",
        model_name="gemini-2.5-pro",
        supports_reasoning=True,
    )
    _, _, body_25p_off, _ = driver.build_request(
        provider, g25_pro, ctx, StreamOptions(thinking_level="off")
    )
    assert body_25p_off["generationConfig"]["thinkingConfig"] == {
        "includeThoughts": False,
        "thinkingBudget": 128,
    }

    g25_flash = ModelConfig(
        id="google/gemini-2.5-flash",
        provider_id="google",
        model_name="gemini-2.5-flash",
        supports_reasoning=True,
    )
    _, _, body_25f_off, _ = driver.build_request(
        provider, g25_flash, ctx, StreamOptions(thinking_level="off")
    )
    assert body_25f_off["generationConfig"]["thinkingConfig"] == {"thinkingBudget": 0}

    # 2. Gemini 3 Pro：off/minimal 回退 LOW，xhigh/max 裁剪到 HIGH
    g3_pro = ModelConfig(
        id="google/gemini-3-pro-preview",
        provider_id="google",
        model_name="gemini-3-pro-preview",
        supports_reasoning=True,
    )
    _, _, body_3p_off, _ = driver.build_request(
        provider, g3_pro, ctx, StreamOptions(thinking_level="off")
    )
    assert body_3p_off["generationConfig"]["thinkingConfig"] == {
        "includeThoughts": False,
        "thinkingLevel": "LOW",
    }
    _, _, body_3p_min, _ = driver.build_request(
        provider, g3_pro, ctx, StreamOptions(thinking_level="minimal")
    )
    assert body_3p_min["generationConfig"]["thinkingConfig"] == {
        "includeThoughts": True,
        "thinkingLevel": "LOW",
    }
    _, _, body_3p_xhigh, _ = driver.build_request(
        provider, g3_pro, ctx, StreamOptions(thinking_level="xhigh")
    )
    assert body_3p_xhigh["generationConfig"]["thinkingConfig"] == {
        "includeThoughts": True,
        "thinkingLevel": "HIGH",
    }

    # 3. Gemini 3 Flash：off 发 MINIMAL，xhigh 裁剪到 HIGH（不发 XHIGH）
    g3_flash = ModelConfig(
        id="google/gemini-3-flash-preview",
        provider_id="google",
        model_name="gemini-3-flash-preview",
        supports_reasoning=True,
    )
    _, _, body_3f_off, _ = driver.build_request(
        provider, g3_flash, ctx, StreamOptions(thinking_level="off")
    )
    assert body_3f_off["generationConfig"]["thinkingConfig"] == {
        "includeThoughts": False,
        "thinkingLevel": "MINIMAL",
    }
    _, _, body_3f_xhigh, _ = driver.build_request(
        provider, g3_flash, ctx, StreamOptions(thinking_level="xhigh")
    )
    assert body_3f_xhigh["generationConfig"]["thinkingConfig"] == {
        "includeThoughts": True,
        "thinkingLevel": "HIGH",
    }

    # 4. 流式断流完整性校验：SSE 提前 EOF 无 finishReason 必须产出 StreamErrorEvent 并保留半截内容
    truncated_sse = _sse_bytes(
        [
            'data: {"responseId":"gem_cut","candidates":[{"content":{"parts":[{"text":"半截未完"}]}}]}\n\n',
        ]
    )
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda req: httpx.Response(200, content=truncated_sse))
    ) as client:
        events = [ev async for ev in driver.stream(provider, g3_pro, ctx, StreamOptions(), client=client)]
    err_ev = events[-1]
    assert isinstance(err_ev, StreamErrorEvent)
    assert err_ev.stop_reason == "error"
    assert "finishReason" in err_ev.error_message
    assert len(err_ev.message.content) == 1
    assert isinstance(err_ev.message.content[0], TextBlock)
    assert err_ev.message.content[0].text == "半截未完"


def test_anthropic_thinking_disabled_inherited_budget_bounds_and_adaptive_display() -> None:
    """验证 Anthropic 继承 default_thinking_level='off' 发 disabled、小 max_output_tokens 边界保护与 Adaptive display。"""
    driver = AnthropicMessagesDriver()
    ctx = LLMContext(messages=[UserMessage(content="测试")])

    # 1. options.thinking_level=None 继承 model.default_thinking_level="off" 时仍尊重 send_thinking_disabled
    provider_disabled = ProviderConfig(
        id="anthropic",
        api_type="anthropic-messages",
        base_url="https://api.anthropic.com",
        api_key="sk-ant",
        compat_json={"send_thinking_disabled": True},
    )
    model_default_off = ModelConfig(
        id="anthropic/claude-3-7-sonnet",
        provider_id="anthropic",
        model_name="claude-3-7-sonnet",
        supports_reasoning=True,
        default_thinking_level="off",
    )
    _, _, body_off, _, _ = driver.build_request(
        provider_disabled,
        model_default_off,
        ctx,
        StreamOptions(thinking_level=None),
    )
    assert body_off["thinking"] == {"type": "disabled"}

    # 2. max_output_tokens <= 1024 时不启用非法 budget thinking（避免 budget >= max_tokens 触发 400）
    provider_plain = ProviderConfig(
        id="anthropic",
        api_type="anthropic-messages",
        base_url="https://api.anthropic.com",
        api_key="sk-ant",
    )
    for tiny_limit in (1024, 512):
        tiny_model = ModelConfig(
            id="anthropic/claude-3-7-sonnet",
            provider_id="anthropic",
            model_name="claude-3-7-sonnet",
            max_output_tokens=tiny_limit,
            supports_reasoning=True,
        )
        _, headers_tiny, body_tiny, _, _ = driver.build_request(
            provider_plain,
            tiny_model,
            ctx,
            StreamOptions(thinking_level="high", temperature=0.5),
        )
        assert "thinking" not in body_tiny
        assert body_tiny["max_tokens"] == tiny_limit
        assert body_tiny["temperature"] == 0.5
        assert "interleaved-thinking" not in headers_tiny.get("anthropic-beta", "")

    # 3. 1024 < max_output_tokens < 2048 时收缩 budget 至 1024（严格满足 1024 <= budget < max_tokens）
    mid_model = ModelConfig(
        id="anthropic/claude-3-7-sonnet",
        provider_id="anthropic",
        model_name="claude-3-7-sonnet",
        max_output_tokens=1500,
        supports_reasoning=True,
    )
    _, _, body_mid, _, _ = driver.build_request(
        provider_plain,
        mid_model,
        ctx,
        StreamOptions(thinking_level="medium"),
    )
    assert body_mid["max_tokens"] == 1500
    assert body_mid["thinking"] == {"type": "enabled", "budget_tokens": 1024}

    # 4. Adaptive 思考模式显式下发 display="summarized"
    adaptive_model = ModelConfig(
        id="anthropic/claude-opus-4-7",
        provider_id="anthropic",
        model_name="claude-opus-4-7",
        supports_reasoning=True,
    )
    _, _, body_adaptive, _, _ = driver.build_request(
        provider_plain,
        adaptive_model,
        ctx,
        StreamOptions(thinking_level="medium"),
    )
    assert body_adaptive["thinking"] == {"type": "adaptive", "display": "summarized"}
    assert body_adaptive["output_config"] == {"effort": "medium"}


async def test_openai_completions_string_thinking_reasoning_details_and_compat_aliases() -> None:
    """验证 string-thinking、OpenRouter reasoning_details 隔离与 signature、prompt_cache_key、zai/qwen/together 与驼峰别名。"""
    driver = OpenAICompletionsDriver()
    ctx = LLMContext(messages=[UserMessage(content="测试")])

    # 1. string-thinking 开启发 effort、关闭发 "none"
    p_str = ProviderConfig(
        id="custom",
        api_type="openai-completions",
        base_url="https://custom.local/v1",
        api_key="sk-c",
        compat_json={"thinkingFormat": "string-thinking"},
    )
    m_str = ModelConfig(
        id="custom/reason-1",
        provider_id="custom",
        model_name="reason-1",
        supports_reasoning=True,
    )
    _, _, body_on, _ = driver.build_request(p_str, m_str, ctx, StreamOptions(thinking_level="xhigh"))
    assert body_on["thinking"] == "high"
    _, _, body_off, _ = driver.build_request(p_str, m_str, ctx, StreamOptions(thinking_level="off"))
    assert body_off["thinking"] == "none"

    # 2. zai / qwen / together 叠加支持 reasoning_effort
    for fmt_name, expected_key in (
        ("zai", "thinking"),
        ("qwen", "enable_thinking"),
        ("together", "reasoning"),
    ):
        p_fmt = ProviderConfig(
            id="custom",
            api_type="openai-completions",
            base_url="https://custom.local/v1",
            api_key="sk-c",
            compat_json={
                "thinkingFormat": fmt_name,
                "supportsReasoningEffort": True,
            },
        )
        _, _, b_fmt, _ = driver.build_request(p_fmt, m_str, ctx, StreamOptions(thinking_level="low"))
        assert expected_key in b_fmt
        assert b_fmt["reasoning_effort"] == "low"

    # 3. prompt_cache_key auto 分支校验 supports_long_cache_retention
    p_no_long = ProviderConfig(
        id="together",
        api_type="openai-completions",
        base_url="https://api.together.xyz/v1",
        api_key="sk-t",
    )
    m_long = ModelConfig(
        id="together/llama",
        provider_id="together",
        model_name="llama",
        cache_retention="long",
    )
    _, _, b_no_key, _ = driver.build_request(
        p_no_long, m_long, ctx, StreamOptions(session_id="sess_together")
    )
    assert "prompt_cache_key" not in b_no_key

    # 4. requires_reasoning_content_on_assistant 使用自定义 reasoning_content_field + pi-ai camelCase 别名
    p_camel = ProviderConfig(
        id="custom_camel",
        api_type="openai-completions",
        base_url="https://camel.local/v1",
        api_key="sk-camel",
        compat_json={
            "supportsDeveloperRole": True,
            "supportsStore": False,
            "maxTokensField": "max_tokens",
            "requiresReasoningContentOnAssistantMessages": True,
            "reasoningContentField": "reasoning",
            "supportsLongCacheRetention": True,
            "promptCacheKeyMode": "auto",
            "openRouterRouting": {"order": ["anthropic"]},
            "vllmPriority": 5,
            "supportsThinkingTokenBudget": True,
        },
    )
    m_camel = ModelConfig(
        id="custom_camel/r1",
        provider_id="custom_camel",
        model_name="r1",
        supports_reasoning=True,
        cache_retention="long",
    )
    resolved_camel = resolve_openai_compat(p_camel, m_camel)
    assert resolved_camel.supports_developer_role is True
    assert resolved_camel.supports_store is False
    assert resolved_camel.max_tokens_field == "max_tokens"
    assert resolved_camel.requires_reasoning_content_on_assistant is True
    assert resolved_camel.reasoning_content_field == "reasoning"
    assert resolved_camel.thinking_token_budget_field == "thinking_token_budget"
    assert resolved_camel.openrouter_routing == {"order": ["anthropic"]}
    assert resolved_camel.vllm_priority == 5

    _, _, b_camel, _ = driver.build_request(
        p_camel,
        m_camel,
        LLMContext(
            system_prompt="sys",
            messages=[
                UserMessage(content="问"),
                AssistantMessage(
                    provider_id="custom_camel",
                    api_type="openai-completions",
                    model_name="r1",
                    stop_reason="stop",
                    content=[TextBlock(text="答")],
                ),
                UserMessage(content="续"),
            ],
        ),
        StreamOptions(session_id="sess_camel", thinking_level="low"),
    )
    assert b_camel["messages"][0]["role"] == "developer"
    assert b_camel["messages"][2]["reasoning"] == ""
    assert "reasoning_content" not in b_camel["messages"][2]
    assert b_camel["prompt_cache_key"] == "sess_camel"
    assert b_camel["provider"] == {"order": ["anthropic"]}
    assert b_camel["priority"] == 5

    # 5. OpenRouter 流式 reasoning_details 合并：保留 signature，且无 index 时隔离 reasoning.text 与 reasoning.encrypted
    or_sse = _sse_bytes(
        [
            'data: {"id":"or-mix","choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.text","text":"第一步"}]}}]}\n\n',
            'data: {"id":"or-mix","choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.text","text":"第二步","signature":"SIG_TEXT_001"}]}}]}\n\n',
            'data: {"id":"or-mix","choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.encrypted","data":"ENC_BLOB_AAA"}]}}]}\n\n',
            'data: {"id":"or-mix","choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.encrypted","data":"ENC_BLOB_BBB"}]}}]}\n\n',
            'data: {"id":"or-mix","choices":[{"index":0,"delta":{"content":"最终答复"},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
        ]
    )
    p_or = ProviderConfig(
        id="openrouter",
        api_type="openai-completions",
        base_url="https://openrouter.ai/api/v1",
        api_key="sk-or",
    )
    m_or = ModelConfig(
        id="openrouter/anthropic/claude-sonnet-4",
        provider_id="openrouter",
        model_name="anthropic/claude-sonnet-4",
        supports_reasoning=True,
    )
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda req: httpx.Response(200, content=or_sse))
    ) as client:
        or_msg = await driver.complete(p_or, m_or, ctx, StreamOptions(thinking_level="medium"), client=client)

    assert or_msg.stop_reason == "stop"
    tb = or_msg.content[0]
    assert isinstance(tb, ThinkingBlock)
    assert tb.thinking == "第一步第二步"
    assert tb.thinking_signature is not None
    details = json.loads(tb.thinking_signature)
    assert len(details) == 3
    text_detail = next(d for d in details if d["type"] == "reasoning.text")
    assert text_detail["text"] == "第一步第二步"
    assert text_detail["signature"] == "SIG_TEXT_001"
    enc_details = [d for d in details if d["type"] == "reasoning.encrypted"]
    assert [d["data"] for d in enc_details] == ["ENC_BLOB_AAA", "ENC_BLOB_BBB"]

