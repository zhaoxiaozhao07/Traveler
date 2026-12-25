"""app/llm/utils.py 零耦合底层工具集单元测试。"""

from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime

import pytest

from app.llm.types import AssistantMessage, ModelConfig, Usage
from app.llm.utils import (
    AbortError,
    ProviderHttpError,
    SseDecoder,
    calculate_usage_cost,
    clamp_openai_prompt_cache_key,
    is_context_overflow,
    is_context_overflow_error,
    is_valid_base64_signature,
    merge_headers,
    normalize_json_schema_spec,
    parse_json_with_repair,
    parse_retry_after,
    parse_tool_call_arguments,
    repair_json,
    retry_async,
    sanitize_surrogates,
    short_hash,
    sleep_with_abort,
)


def test_sse_decoder_handles_mixed_newlines_and_split_crlf() -> None:
    """验证 SseDecoder 正确解析 LF、CRLF、CR 以及跨 chunk 拆分的 CR+LF 与多行 data。"""
    decoder = SseDecoder()
    events = []
    events.extend(decoder.push(b": keep-alive comment\n"))
    events.extend(decoder.push(b"event: message_start\r"))
    events.extend(decoder.push(b"\ndata: {\"a\": 1}\r\n"))
    events.extend(decoder.push(b"data: {\"b\": 2}\r\r"))
    events.extend(decoder.push(b"data: tail_without_blank_line"))
    events.extend(decoder.end())

    assert len(events) == 2
    assert events[0].event == "message_start"
    assert events[0].data == '{"a": 1}\n{"b": 2}'
    assert events[1].event is None
    assert events[1].data == "tail_without_blank_line"


def test_sse_decoder_handles_split_utf8_chinese_bytes_linearly() -> None:
    """验证多字节 UTF-8 中文按单字节拆分喂入时解码完全无乱码且保持线性性能。"""
    decoder = SseDecoder()
    payload = 'data: {"text": "你好，世界！测试中文分片"}\n\n'.encode()
    events = []
    for idx in range(len(payload)):
        events.extend(decoder.push(payload[idx : idx + 1]))
    events.extend(decoder.end())

    assert len(events) == 1
    assert events[0].data == '{"text": "你好，世界！测试中文分片"}'


def test_sse_decoder_linear_complexity_on_many_small_chunks() -> None:
    """验证单条大事件被拆成数千碎片时解码保持线性耗时。"""
    decoder = SseDecoder()
    t0 = time.monotonic()
    decoder.push(b"data: ")
    for _ in range(4000):
        decoder.push(b"abcdefghij")
    events = decoder.push(b"\n\n")
    elapsed = time.monotonic() - t0

    assert len(events) == 1
    assert len(events[0].data) == 40000
    assert elapsed < 1.0


def test_sanitize_surrogates_and_short_hash() -> None:
    """验证孤立 UTF-16 代理项被清除，且 short_hash 确定性输出合法 base36。"""
    dirty = "hello\ud800world\udfff中文"
    assert sanitize_surrogates(dirty) == "helloworld中文"
    assert sanitize_surrogates("") == ""

    h1 = short_hash("call_abc|fc_1234567890")
    h2 = short_hash("call_abc|fc_1234567890")
    h3 = short_hash("call_abc|fc_1234567891")
    assert h1 == h2
    assert h1 != h3
    assert h1.isalnum()
    assert h1 == h1.lower()


def test_repair_json_and_parse_tool_call_arguments() -> None:
    """验证 JSON 原始控制字符转义、非法反斜杠修复与工具参数严格对象校验。"""
    broken_ctrl = '{"note": "第一行\n第二行\t制表"}'
    parsed = parse_json_with_repair(broken_ctrl)
    assert parsed == {"note": "第一行\n第二行\t制表"}

    broken_escape = r'{"path": "C:\Users\demo\work.txt"}'
    assert parse_json_with_repair(broken_escape) == {"path": r"C:\Users\demo\work.txt"}
    assert repair_json('{"ok": "\\u4e2d\\u6587"}') == '{"ok": "\\u4e2d\\u6587"}'

    args, err = parse_tool_call_arguments('{"tier": "VIBE", "note": "微风拂过"}')
    assert err is None
    assert args == {"tier": "VIBE", "note": "微风拂过"}

    empty_args, empty_err = parse_tool_call_arguments("   ")
    assert empty_err is None
    assert empty_args == {}

    arr_args, arr_err = parse_tool_call_arguments("[1, 2, 3]")
    assert arr_args == {}
    assert arr_err is not None
    assert "JSON object" in arr_err

    bad_args, bad_err = parse_tool_call_arguments('{"broken": ')
    assert bad_args == {}
    assert bad_err is not None
    assert "Received arguments:" in bad_err


def test_merge_headers_case_insensitive_and_none_removal() -> None:
    """验证请求头大小写不敏感覆盖以及 None 显式抹除默认头。"""
    merged = merge_headers(
        {"Content-Type": "application/json", "Anthropic-Beta": "default-beta", "X-Keep": "1"},
        {"anthropic-beta": None, "content-type": "application/json; charset=utf-8"},
        {"X-Custom": "abc"},
    )
    assert "Anthropic-Beta" not in merged
    assert "anthropic-beta" not in merged
    assert merged["content-type"] == "application/json; charset=utf-8"
    assert merged["X-Keep"] == "1"
    assert merged["X-Custom"] == "abc"


def test_clamp_cache_key_base64_sig_and_schema_spec() -> None:
    """验证 prompt_cache_key 截断、base64 签名校验与 json_schema 规格归一化。"""
    short_key = "session_123"
    assert clamp_openai_prompt_cache_key(short_key) == short_key

    long_key = "card_" + "x" * 120
    clamped = clamp_openai_prompt_cache_key(long_key)
    assert len(clamped) <= 64
    assert clamped == clamp_openai_prompt_cache_key(long_key)
    assert clamped != clamp_openai_prompt_cache_key(long_key + "y")

    assert is_valid_base64_signature("QUJDRA==") is True
    assert is_valid_base64_signature("ab-_cd==") is True  # URL-safe base64 支持 - 与 _
    assert is_valid_base64_signature("_a-b_c-d") is True
    assert is_valid_base64_signature("ab-_====") is False  # 尾部等号超过 2 个
    assert is_valid_base64_signature("abc") is False  # 长度非 4 的倍数
    assert is_valid_base64_signature("not*base64==") is False
    assert is_valid_base64_signature("") is False
    assert is_valid_base64_signature(None) is False

    name1, schema1, strict1 = normalize_json_schema_spec({"type": "object", "properties": {}})
    assert name1 == "structured_output"
    assert strict1 is True
    assert schema1["type"] == "object"

    name2, schema2, strict2 = normalize_json_schema_spec(
        {"name": "director_decision", "schema": {"type": "object"}, "strict": False}
    )
    assert name2 == "director_decision"
    assert schema2 == {"type": "object"}
    assert strict2 is False


def test_parse_retry_after_and_context_overflow_detection() -> None:
    """验证 Retry-After 解析与跨供应商上下文溢出检测（含静默溢出与限流排除）。"""
    assert parse_retry_after({"retry-after-ms": "250"}) == pytest.approx(0.25)
    assert parse_retry_after({"Retry-After": "3"}) == pytest.approx(3.0)
    assert parse_retry_after({"Retry-After": "invalid"}) is None
    # 验证 HTTP-date 格式的 Retry-After（未来时间与过去时间）
    future_http_date = format_datetime(datetime.now(UTC) + timedelta(seconds=12), usegmt=True)
    parsed_future = parse_retry_after({"Retry-After": future_http_date})
    assert parsed_future is not None and 8.0 <= parsed_future <= 15.0
    past_http_date = format_datetime(datetime.now(UTC) - timedelta(seconds=30), usegmt=True)
    assert parse_retry_after({"Retry-After": past_http_date}) == pytest.approx(0.0)

    assert is_context_overflow_error("prompt is too long: 213462 tokens > 200000 maximum") is True
    assert is_context_overflow_error("Your input exceeds the context window of this model") is True
    assert is_context_overflow_error("The input token count (1200000) exceeds the maximum") is True
    assert is_context_overflow_error("413 Request Entity Too Large") is True
    assert is_context_overflow_error("HTTP 413: Payload Too Large") is True
    assert is_context_overflow_error("HTTP 413 (no body)") is True
    assert is_context_overflow_error("400 (no body)", provider_id="cerebras") is True
    assert is_context_overflow_error("HTTP 400 (no body)", provider_id="cerebras") is True
    assert is_context_overflow_error("HTTP 400 (no body)", provider_id="openai") is False
    # 限流类非溢出必须排除
    assert is_context_overflow_error("Rate limit exceeded: too many tokens") is False
    assert is_context_overflow_error("Throttling error: Too many tokens") is False

    # 静默溢出（z.ai 风格）
    silent_msg = AssistantMessage(
        provider_id="zai",
        api_type="openai-completions",
        model_name="glm-5",
        stop_reason="stop",
        usage=Usage(input=100000, cache_read=35000, output=200),
    )
    assert is_context_overflow(silent_msg, context_window=128000) is True

    # 零输出长度截断溢出
    zero_out_msg = AssistantMessage(
        provider_id="mimo",
        api_type="openai-completions",
        model_name="mimo-v2",
        stop_reason="length",
        usage=Usage(input=127500, output=0),
    )
    assert is_context_overflow(zero_out_msg, context_window=128000) is True


def test_calculate_usage_cost_across_providers() -> None:
    """验证 Anthropic 5m/1h 缓存写入差异计费与 compat 自定义费率覆写。"""
    model = ModelConfig(
        id="anthropic/claude-sonnet-4-6",
        provider_id="anthropic",
        model_name="claude-sonnet-4-6",
        context_window=200000,
        input_price_per_m=3.0,
        output_price_per_m=15.0,
    )
    usage = Usage(
        input=1_000_000,
        output=1_000_000,
        cache_read=1_000_000,
        cache_write=2_000_000,
        cache_write_1h=1_000_000,
    )
    # 3.0 + 15.0 + 0.3 (0.1x) + 3.75 (5m 1.25x) + 6.0 (1h 2.0x) = 28.05
    cost = calculate_usage_cost(usage, model, "anthropic-messages")
    assert cost == pytest.approx(28.05)

    # 自定义费率覆盖
    custom_cost = calculate_usage_cost(
        Usage(input=1_000_000, output=0, cache_read=1_000_000, cache_write=0),
        model,
        "openai-completions",
        compat={"cache_read_price_per_m": 0.5},
    )
    assert custom_cost == pytest.approx(3.5)


async def test_retry_async_retries_transient_errors_and_respects_abort() -> None:
    """验证指数退避重试器自动重试 429、不重试 400、并在退避等待时毫秒级响应 abort_event。"""
    attempts = 0

    async def flaky() -> str:
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            raise ProviderHttpError(429, "rate limited", headers={"retry-after-ms": "10"})
        return "ok"

    result = await retry_async(flaky, max_retries=3, base_delay=0.01)
    assert result == "ok"
    assert attempts == 3

    # 400 不可重试
    non_retry_attempts = 0

    async def bad_request() -> str:
        nonlocal non_retry_attempts
        non_retry_attempts += 1
        raise ProviderHttpError(400, "invalid param")

    with pytest.raises(ProviderHttpError) as exc_info:
        await retry_async(bad_request, max_retries=3, base_delay=0.01)
    assert exc_info.value.status_code == 400
    assert non_retry_attempts == 1

    # 退避期间立即被 abort_event 打断
    abort_event = asyncio.Event()

    async def always_503() -> str:
        raise ProviderHttpError(503, "unavailable")

    async def trigger_abort() -> None:
        await asyncio.sleep(0.03)
        abort_event.set()

    t0 = time.monotonic()
    killer = asyncio.create_task(trigger_abort())
    with pytest.raises(AbortError):
        await retry_async(always_503, max_retries=3, base_delay=5.0, abort_event=abort_event)
    await killer
    assert time.monotonic() - t0 < 0.5

    # sleep_with_abort 已置位时立刻抛 AbortError
    with pytest.raises(AbortError):
        await sleep_with_abort(5.0, abort_event)


async def test_retry_async_respects_should_retry_header_http_date_and_max_retry_delay() -> None:
    """验证 x-should-retry=false 立即终止、HTTP-date 解析以及退避超 max_retry_delay 快速失败。"""
    # 1. x-should-retry: false 覆盖 429 状态码，立即失败不重试
    no_retry_calls = 0

    async def server_forbids_retry() -> str:
        nonlocal no_retry_calls
        no_retry_calls += 1
        raise ProviderHttpError(429, "quota exhausted", headers={"x-should-retry": "false"})

    with pytest.raises(ProviderHttpError) as exc_no_retry:
        await retry_async(server_forbids_retry, max_retries=3, base_delay=0.01)
    assert exc_no_retry.value.status_code == 429
    assert no_retry_calls == 1

    # 2. Retry-After 超过 max_retry_delay（默认 60s）时立即快速失败，不静默截断硬等
    excessive_calls = 0

    async def long_retry_after() -> str:
        nonlocal excessive_calls
        excessive_calls += 1
        raise ProviderHttpError(429, "rate limited", headers={"Retry-After": "120"})

    t0 = time.monotonic()
    with pytest.raises(ProviderHttpError) as exc_too_long:
        await retry_async(long_retry_after, max_retries=3, base_delay=0.01)
    assert time.monotonic() - t0 < 0.2
    assert excessive_calls == 1
    assert exc_too_long.value.status_code == 429
    assert "60s" in str(exc_too_long.value)

    # 3. HTTP-date 格式的 Retry-After 超过自定义 max_retry_delay 同样快速失败
    future_date = format_datetime(datetime.now(UTC) + timedelta(seconds=30), usegmt=True)
    http_date_calls = 0

    async def http_date_too_long() -> str:
        nonlocal http_date_calls
        http_date_calls += 1
        raise ProviderHttpError(503, "busy", headers={"Retry-After": future_date})

    t1 = time.monotonic()
    with pytest.raises(ProviderHttpError):
        await retry_async(http_date_too_long, max_retries=2, max_retry_delay=5.0)
    assert time.monotonic() - t1 < 0.2
    assert http_date_calls == 1

    # 4. HTTP-date 为过去时间时立即重试并成功
    past_date = format_datetime(datetime.now(UTC) - timedelta(seconds=5), usegmt=True)
    past_calls = 0

    async def past_http_date_then_ok() -> str:
        nonlocal past_calls
        past_calls += 1
        if past_calls == 1:
            raise ProviderHttpError(429, "retry now", headers={"Retry-After": past_date})
        return "recovered"

    assert await retry_async(past_http_date_then_ok, max_retries=2) == "recovered"
    assert past_calls == 2


def test_repair_json_handles_unescaped_inner_quotes_and_trailing_commas() -> None:
    """验证 repair_json 可修复中文台词中未转义的英文双引号及对象/数组尾随逗号。"""
    # 场景 1：中文台词内包含未转义英文双引号 + 中文标点 + 英文逗号 + 尾随逗号
    malformed = (
        '{"patches": ['
        '{"key": "ruanning_thoughts", "owner_id": "ruan_ning", "op": "set", '
        '"value": "他醒了，还说"我来做"，她把"水"端起来, 心里发慌", '
        '"reason": "她听见"我来做"三个字",},'
        "],}"
    )
    parsed = parse_json_with_repair(malformed)
    assert isinstance(parsed, dict)
    assert len(parsed["patches"]) == 1
    patch = parsed["patches"][0]
    assert patch["key"] == "ruanning_thoughts"
    assert patch["value"] == '他醒了，还说"我来做"，她把"水"端起来, 心里发慌'
    assert patch["reason"] == '她听见"我来做"三个字'

    # 场景 2：带合法冒号的台词内容不误闭合
    malformed_colon = '{"note": "时间停在"23:15"，外面下着雨"}'
    assert parse_json_with_repair(malformed_colon) == {"note": '时间停在"23:15"，外面下着雨'}
