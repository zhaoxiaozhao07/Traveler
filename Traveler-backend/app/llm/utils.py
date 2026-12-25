"""LLM 适配层零耦合底层工具集。

提供以下核心能力：
- SseDecoder：严格 O(n) 线性时间复杂度的 UTF-8 SSE 流解码器；
- sanitize_surrogates：清除孤立 UTF-16 代理项码点；
- short_hash：对齐 pi-ai 的确定性双 32 位 base36 短哈希；
- repair_json / parse_json_with_repair / parse_tool_call_arguments：容错 JSON 修复与工具参数解析；
- merge_headers：大小写不敏感请求头合并（支持 None 显式清除默认头）；
- retry_async / sleep_with_abort / anext_with_abort：支持 asyncio.Event 与 CancelledError 毫秒级中断的重试与异步流读工具；
- is_context_overflow / is_context_overflow_error：跨供应商上下文溢出检测；
- calculate_usage_cost：跨供应商缓存折扣与思考计费计算。
"""

from __future__ import annotations

import asyncio
import codecs
import json
import math
import random
import re
import ssl
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from functools import lru_cache
from typing import Any

import httpx

from app.llm.types import ApiType, AssistantMessage, ModelConfig, Usage

_BASE36_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"


@lru_cache(maxsize=1)
def get_default_ssl_context() -> ssl.SSLContext:
    """获取进程级缓存的默认 TLS SSLContext。

    避免在 Windows 环境下每次新建 httpx.AsyncClient 时重复枚举并加载系统根证书库
    （单次可耗费数秒），同时保持完整的默认系统证书校验行为。
    """
    return ssl.create_default_context()
_VALID_JSON_ESCAPES = frozenset({'"', "\\", "/", "b", "f", "n", "r", "t"})
_HEX4_RE = re.compile(r"^[0-9a-fA-F]{4}$")
_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")
_BASE64_SIG_RE = re.compile(r"^[A-Za-z0-9+/_-]+={0,2}$")

# 对齐 pi-ai overflow.ts 的跨供应商上下文溢出正则表
OVERFLOW_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"prompt (?:is )?too long", re.IGNORECASE),
    re.compile(r"prompt exceeds max length", re.IGNORECASE),
    re.compile(r"(?<![a-z0-9_])request_too_large(?![a-z0-9_])", re.IGNORECASE),
    re.compile(r"decoded body exceeds \d+ bytes", re.IGNORECASE),
    re.compile(r"input is too long for requested model", re.IGNORECASE),
    re.compile(r"exceeds the context window", re.IGNORECASE),
    re.compile(
        r"exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))",
        re.IGNORECASE,
    ),
    re.compile(r"context window exceeded", re.IGNORECASE),
    re.compile(r"input token count.*exceeds the maximum", re.IGNORECASE),
    re.compile(r"maximum prompt length is \d+", re.IGNORECASE),
    re.compile(r"reduce the length of the messages", re.IGNORECASE),
    re.compile(r"maximum context length is \d+ tokens", re.IGNORECASE),
    re.compile(r"exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?", re.IGNORECASE),
    re.compile(
        r"input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)",
        re.IGNORECASE,
    ),
    re.compile(r"exceeds the limit of \d+", re.IGNORECASE),
    re.compile(r"exceeds the available context size", re.IGNORECASE),
    re.compile(r"greater than the context length", re.IGNORECASE),
    re.compile(r"context window exceeds limit", re.IGNORECASE),
    re.compile(r"exceeded model token limit", re.IGNORECASE),
    re.compile(r"too large for model with \d+ maximum context length", re.IGNORECASE),
    re.compile(
        r"prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?",
        re.IGNORECASE,
    ),
    re.compile(r"model_context_window_exceeded", re.IGNORECASE),
    re.compile(r"prompt too long; exceeded (?:max )?context length", re.IGNORECASE),
    re.compile(r"range of input length should be", re.IGNORECASE),
    re.compile(r"context[_ ]length[_ ]exceeded", re.IGNORECASE),
    re.compile(r"too many tokens", re.IGNORECASE),
    re.compile(r"token limit exceeded", re.IGNORECASE),
    re.compile(r"^(?:[\w -]+ API error \(413\):|(?:HTTP\s+)?413(?:\s|:|$))", re.IGNORECASE),
)

_CEREBRAS_BODYLESS_OVERFLOW_RE = re.compile(
    r"^(?:HTTP\s+)?4(?:00|13)\s*(?:status code)?\s*\(no body\)",
    re.IGNORECASE,
)

NON_OVERFLOW_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^(?:Throttling error|Service unavailable):", re.IGNORECASE),
    re.compile(r"rate limit", re.IGNORECASE),
    re.compile(r"too many requests", re.IGNORECASE),
)

RETRYABLE_STATUS_CODES: frozenset[int] = frozenset({408, 409, 429, 500, 502, 503, 504, 529})


class AbortError(Exception):
    """表示调用方通过 abort_event 主动取消当前请求或流式读取。"""


class ProviderHttpError(Exception):
    """封装上游供应商 HTTP 非 2xx 响应错误，便于重试器与流式层统一处理。"""

    def __init__(
        self,
        status_code: int,
        message: str,
        *,
        body: str = "",
        headers: Mapping[str, str] | None = None,
        retryable: bool | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.body = body
        self.headers: dict[str, str] = dict(headers) if headers else {}
        if retryable is not None:
            self.retryable = retryable
        else:
            should_retry = _get_header_ci(self.headers, "x-should-retry")
            if should_retry == "false":
                self.retryable = False
            elif should_retry == "true":
                self.retryable = True
            else:
                self.retryable = status_code in RETRYABLE_STATUS_CODES


def _get_header_ci(headers: Mapping[str, str] | None, name: str) -> str | None:
    """大小写不敏感提取响应头并做空白与小写归一化。"""
    if not headers:
        return None
    target = name.lower()
    for key, val in headers.items():
        if key.lower() == target and isinstance(val, str):
            return val.strip().lower()
    return None


@dataclass(slots=True)
class SseEvent:
    """单条已解析的 Server-Sent Event。"""

    event: str | None
    data: str
    raw: list[str] = field(default_factory=list)


class SseDecoder:
    """严格 O(n) 线性时间复杂度的 UTF-8 SSE 流式解码器。

    特点：
    - 内置 UTF-8 增量解码器，安全处理多字节中文字符跨网络 chunk 截断；
    - 支持 LF、CRLF、CR 换行及跨 chunk 拆分的 CR + LF；
    - 使用 list[str] 收集未换行碎片与 data 行，避免 Python 字符串拼接导致 O(n^2) 退化。
    """

    def __init__(self) -> None:
        self._utf8_decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self._pending_line_parts: list[str] = []
        self._skip_leading_lf = False
        self._event: str | None = None
        self._data: list[str] = []
        self._raw: list[str] = []

    def push(self, chunk: bytes) -> list[SseEvent]:
        """输入下一批字节并返回由此闭合的全部 SSE 事件。"""
        if not chunk:
            return []
        text = self._utf8_decoder.decode(chunk, final=False)
        return self._decode_text(text)

    def end(self) -> list[SseEvent]:
        """结束字节流并刷出解码器内剩余的尾行与最后一条事件。"""
        events = self._decode_text(self._utf8_decoder.decode(b"", final=True))
        if self._pending_line_parts:
            line = "".join(self._pending_line_parts)
            self._pending_line_parts.clear()
            ev = self._decode_line(line)
            if ev is not None:
                events.append(ev)
        self._skip_leading_lf = False
        last = self._flush()
        if last is not None:
            events.append(last)
        return events

    def _decode_text(self, text: str) -> list[SseEvent]:
        if not text:
            return []
        events: list[SseEvent] = []
        length = len(text)
        start = 1 if (self._skip_leading_lf and text[0] == "\n") else 0
        self._skip_leading_lf = False

        idx = start
        while idx < length:
            ch = text[idx]
            if ch != "\r" and ch != "\n":
                idx += 1
                continue

            if self._pending_line_parts:
                if idx > start:
                    self._pending_line_parts.append(text[start:idx])
                line = "".join(self._pending_line_parts)
                self._pending_line_parts.clear()
            else:
                line = text[start:idx]

            ev = self._decode_line(line)
            if ev is not None:
                events.append(ev)

            if ch == "\r":
                if idx + 1 == length:
                    self._skip_leading_lf = True
                elif text[idx + 1] == "\n":
                    idx += 1
            idx += 1
            start = idx

        if start < length:
            self._pending_line_parts.append(text[start:])
        return events

    def _decode_line(self, line: str) -> SseEvent | None:
        if line == "":
            return self._flush()
        self._raw.append(line)
        if line.startswith(":"):
            return None
        colon = line.find(":")
        if colon == -1:
            field_name = line
            value = ""
        else:
            field_name = line[:colon]
            value = line[colon + 1 :]
            if value.startswith(" "):
                value = value[1:]
        if field_name == "event":
            self._event = value
        elif field_name == "data":
            self._data.append(value)
        return None

    def _flush(self) -> SseEvent | None:
        if self._event is None and not self._data:
            self._raw = []
            return None
        ev = SseEvent(
            event=self._event,
            data="\n".join(self._data),
            raw=self._raw,
        )
        self._event = None
        self._data = []
        self._raw = []
        return ev


def sanitize_surrogates(text: str) -> str:
    """移除字符串中孤立的 UTF-16 代理项码点（U+D800~U+DFFF），防止 UTF-8 序列化异常。"""
    if not text:
        return text
    return _SURROGATE_RE.sub("", text)


def _to_base36(value: int) -> str:
    """将无符号非负整数编码为小写 base36 字符串。"""
    if value == 0:
        return "0"
    chars: list[str] = []
    n = value
    while n > 0:
        n, rem = divmod(n, 36)
        chars.append(_BASE36_ALPHABET[rem])
    chars.reverse()
    return "".join(chars)


def _imul32(a: int, b: int) -> int:
    """模拟 JavaScript Math.imul 的 32 位有符号整数乘法。"""
    res = (a * b) & 0xFFFFFFFF
    return res - 0x100000000 if (res & 0x80000000) else res


def short_hash(text: str) -> str:
    """确定性双 32 位哈希转 base36（完全对齐 pi-ai shortHash 算法），用于缩短超长 ID。"""
    h1 = 0xDEADBEEF
    h2 = 0x41C6CE57
    for ch in text:
        code = ord(ch)
        h1 = _imul32(h1 ^ code, 2654435761)
        h2 = _imul32(h2 ^ code, 1597334677)
    h1 = _imul32(h1 ^ ((h1 & 0xFFFFFFFF) >> 16), 2246822507) ^ _imul32(
        h2 ^ ((h2 & 0xFFFFFFFF) >> 13), 3266489909
    )
    h2 = _imul32(h2 ^ ((h2 & 0xFFFFFFFF) >> 16), 2246822507) ^ _imul32(
        h1 ^ ((h1 & 0xFFFFFFFF) >> 13), 3266489909
    )
    return _to_base36(h2 & 0xFFFFFFFF) + _to_base36(h1 & 0xFFFFFFFF)


def _escape_control_char(ch: str) -> str:
    """转义 JSON 字符串字面量中非法出现的原始控制字符。"""
    mapping = {
        "\b": "\\b",
        "\f": "\\f",
        "\n": "\\n",
        "\r": "\\r",
        "\t": "\\t",
    }
    if ch in mapping:
        return mapping[ch]
    return f"\\u{ord(ch):04x}"


def _is_valid_closing_quote(
    raw: str,
    quote_idx: int,
    *,
    is_object_key: bool,
    containers: list[str],
) -> bool:
    """启发式判断 JSON 字符串内遇到的双引号是否为合法闭合引号，避免台词内未转义引号截断字符串。"""
    length = len(raw)
    j = quote_idx + 1
    while j < length and raw[j] in " \t\r\n":
        j += 1
    if j >= length:
        return True

    nxt = raw[j]
    if is_object_key:
        return nxt == ":"

    current_container = containers[-1] if containers else None
    if nxt == "}":
        return current_container == "{" or current_container is None
    if nxt == "]":
        return current_container == "[" or current_container is None
    if nxt == ",":
        k = j + 1
        while k < length and raw[k] in " \t\r\n":
            k += 1
        if k >= length:
            return True
        after_comma = raw[k]
        if current_container == "{":
            if after_comma == "}":
                return True
            if after_comma != '"':
                return False
            # 进一步确认逗号后的引号确实开启了一个 "key": 形态，防止台词中出现 `", "xxx"` 误闭合
            scan = k + 1
            while scan < length:
                c = raw[scan]
                if c == "\\":
                    scan += 2
                    continue
                if c == '"':
                    m = scan + 1
                    while m < length and raw[m] in " \t\r\n":
                        m += 1
                    return m < length and raw[m] == ":"
                if c in "\r\n":
                    return False
                scan += 1
            return False
        if current_container == "[":
            return after_comma in '"{[-0123456789tfn]'
        return True

    return False


def repair_json(raw: str) -> str:
    """修复畸形 JSON：转义控制字符、补全非法反斜杠、修复字符串内未转义双引号并清理尾随逗号。"""
    out: list[str] = []
    containers: list[str] = []
    last_struct_char = ""
    in_string = False
    is_object_key = False
    idx = 0
    length = len(raw)

    while idx < length:
        ch = raw[idx]
        if not in_string:
            if ch == ",":
                # 清理对象或数组闭合前的多余尾随逗号
                look = idx + 1
                while look < length and raw[look] in " \t\r\n":
                    look += 1
                if look < length and raw[look] in "}]":
                    idx += 1
                    continue
                out.append(ch)
                last_struct_char = ch
                idx += 1
                continue

            out.append(ch)
            if ch == '"':
                in_string = True
                is_object_key = bool(
                    containers and containers[-1] == "{" and last_struct_char in ("{", ",")
                )
            elif ch in "{[":
                containers.append(ch)
                last_struct_char = ch
            elif ch in "}]":
                if containers:
                    containers.pop()
                last_struct_char = ch
            elif ch == ":":
                last_struct_char = ch
            elif ch not in " \t\r\n":
                last_struct_char = ch
            idx += 1
            continue

        if ch == '"':
            if _is_valid_closing_quote(
                raw,
                idx,
                is_object_key=is_object_key,
                containers=containers,
            ):
                out.append(ch)
                in_string = False
                is_object_key = False
                last_struct_char = '"'
            else:
                out.append('\\"')
            idx += 1
            continue

        if ch == "\\":
            if idx + 1 >= length:
                out.append("\\\\")
                idx += 1
                continue
            next_ch = raw[idx + 1]
            if next_ch == "u" and idx + 6 <= length and _HEX4_RE.match(raw[idx + 2 : idx + 6]):
                out.append(raw[idx : idx + 6])
                idx += 6
                continue
            if next_ch in _VALID_JSON_ESCAPES:
                out.append("\\" + next_ch)
                idx += 2
                continue
            out.append("\\\\")
            idx += 1
            continue

        if ord(ch) <= 0x1F:
            out.append(_escape_control_char(ch))
        else:
            out.append(ch)
        idx += 1

    return "".join(out)


def parse_json_with_repair(raw: str) -> Any:
    """优先使用标准 json.loads 解析，失败时自动执行 repair_json 后重试。"""
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        repaired = repair_json(raw)
        if repaired != raw:
            return json.loads(repaired)
        raise


def parse_tool_call_arguments(raw: str | None) -> tuple[dict[str, Any], str | None]:
    """权威解析已结束工具调用的完整 JSON 参数。

    返回值：
    - (arguments_dict, None)：解析成功且根类型为对象；
    - ({}, error_message)：解析失败或根类型非 JSON 对象时返回空字典与完整错误诊断文本。
    """
    if not raw or not raw.strip():
        return {}, None
    try:
        parsed = parse_json_with_repair(raw)
        if not isinstance(parsed, dict):
            raise ValueError("Tool arguments must be a JSON object")
        return parsed, None
    except Exception as exc:
        return {}, f"{exc}\n\nReceived arguments:\n{raw}"


def merge_headers(*header_maps: Mapping[str, str | None] | None) -> dict[str, str]:
    """大小写不敏感合并多层请求头，后层覆盖前层，值为 None 时显式移除对应键。"""
    result: dict[str, str] = {}
    canonical_key: dict[str, str] = {}

    for header_map in header_maps:
        if not header_map:
            continue
        for key, value in header_map.items():
            lower = key.lower()
            existing = canonical_key.get(lower)
            if existing is not None:
                result.pop(existing, None)
                canonical_key.pop(lower, None)
            if value is not None:
                result[key] = value
                canonical_key[lower] = key
    return result


def clamp_openai_prompt_cache_key(key: str, max_len: int = 64) -> str:
    """将 OpenAI prompt_cache_key 安全截断至不超过 64 字符且保持确定性唯一。"""
    if len(key) <= max_len:
        return key
    digest = short_hash(key)
    prefix_len = max(1, max_len - len(digest) - 1)
    return f"{key[:prefix_len]}_{digest}"[:max_len]


def is_valid_base64_signature(sig: str | None) -> bool:
    """校验 Google thoughtSignature 是否为合法非空 base64 / URL-safe base64 字符串（长度为 4 的倍数）。"""
    if not sig or len(sig) % 4 != 0:
        return False
    return bool(_BASE64_SIG_RE.match(sig))


def normalize_json_schema_spec(
    schema: dict[str, Any],
    default_name: str = "structured_output",
) -> tuple[str, dict[str, Any], bool]:
    """归一化调用方传入的 json_schema 规格。

    同时兼容以下两种调用形式：
    1. 原始 JSON Schema：`{"type": "object", "properties": {...}, "required": [...]}`；
    2. 包装形式：`{"name": "director_decision", "schema": {...}, "strict": true}`。
    """
    if (
        isinstance(schema.get("schema"), dict)
        and isinstance(schema.get("name"), str)
        and schema["name"].strip()
    ):
        name = schema["name"].strip()
        inner = schema["schema"]
        strict = bool(schema.get("strict", True))
        return name, inner, strict
    return default_name, schema, True


def check_abort(abort_event: asyncio.Event | None) -> None:
    """若已收到中断信号则立即抛出 AbortError。"""
    if abort_event is not None and abort_event.is_set():
        raise AbortError("请求已被调用方中断")


async def sleep_with_abort(seconds: float, abort_event: asyncio.Event | None = None) -> None:
    """支持被 abort_event 立即唤醒打断的异步休眠，用于重试退避等待。"""
    if seconds <= 0:
        check_abort(abort_event)
        return
    if abort_event is None:
        await asyncio.sleep(seconds)
        return
    if abort_event.is_set():
        raise AbortError("重试等待阶段被调用方中断")
    try:
        await asyncio.wait_for(abort_event.wait(), timeout=seconds)
    except TimeoutError:
        return
    raise AbortError("重试等待阶段被调用方中断")


_STREAM_END_SENTINEL = object()


async def anext_with_abort[T](
    aiter: AsyncIterator[T],
    abort_event: asyncio.Event | None,
) -> tuple[bool, T | None]:
    """从异步迭代器读取下一元素，并允许 abort_event 在网络静默阻塞时毫秒级打断。

    返回 (has_item, value)：迭代自然耗尽时返回 (False, None)；被中断时抛出 AbortError。
    """
    check_abort(abort_event)
    if abort_event is None:
        try:
            item = await anext(aiter)
            return True, item
        except StopAsyncIteration:
            return False, None

    async def _next_item() -> Any:
        try:
            return await anext(aiter)
        except StopAsyncIteration:
            return _STREAM_END_SENTINEL

    next_task = asyncio.create_task(_next_item())
    abort_task = asyncio.create_task(abort_event.wait())
    try:
        done, pending = await asyncio.wait(
            {next_task, abort_task},
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

        if abort_task in done and abort_event.is_set():
            if not next_task.done():
                next_task.cancel()
                await asyncio.gather(next_task, return_exceptions=True)
            else:
                # 若两个任务同帧完成，取出可能异常防止未检索异常警告
                next_task.exception() if not next_task.cancelled() else None
            raise AbortError("流式读取被调用方中断")

        result = next_task.result()
        if result is _STREAM_END_SENTINEL:
            return False, None
        return True, result
    except BaseException:
        for task in (next_task, abort_task):
            if not task.done():
                task.cancel()
        await asyncio.gather(next_task, abort_task, return_exceptions=True)
        raise


def is_retryable_status(status_code: int) -> bool:
    """判断 HTTP 状态码是否属于可重试的瞬时错误。"""
    return status_code in RETRYABLE_STATUS_CODES


def parse_retry_after(headers: Mapping[str, str] | None) -> float | None:
    """从上游响应头解析建议退避时长（秒），支持 retry-after-ms、数字秒数及 HTTP-date 格式。"""
    if not headers:
        return None
    lower_map = {k.lower(): v for k, v in headers.items()}
    ms_val = lower_map.get("retry-after-ms")
    if ms_val is not None:
        try:
            parsed_ms = float(ms_val)
            if math.isfinite(parsed_ms) and parsed_ms >= 0:
                return parsed_ms / 1000.0
        except ValueError:
            pass
    sec_val = lower_map.get("retry-after")
    if sec_val is not None:
        raw_sec = sec_val.strip()
        try:
            parsed_sec = float(raw_sec)
            if math.isfinite(parsed_sec) and parsed_sec >= 0:
                return parsed_sec
        except ValueError:
            pass
        # 兼容 RFC 7231 HTTP-date（如 "Wed, 21 Oct 2026 07:28:00 GMT"）
        try:
            parsed_dt = parsedate_to_datetime(raw_sec)
        except (TypeError, ValueError):
            parsed_dt = None
        if parsed_dt is not None:
            if parsed_dt.tzinfo is None:
                parsed_dt = parsed_dt.replace(tzinfo=UTC)
            delta = (parsed_dt - datetime.now(UTC)).total_seconds()
            return max(0.0, delta)
    return None


def _is_retryable_exception(exc: Exception) -> bool:
    """判断捕获的异常是否适合进行指数退避重试，严格尊重 x-should-retry 响应头。"""
    if isinstance(exc, AbortError):
        return False
    if isinstance(exc, ProviderHttpError):
        should_retry = _get_header_ci(exc.headers, "x-should-retry")
        if should_retry == "false":
            return False
        if should_retry == "true":
            return True
        return exc.retryable
    if isinstance(exc, (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError)):
        return True
    return False


async def retry_async[T](
    func: Callable[[], Awaitable[T]],
    *,
    max_retries: int = 2,
    base_delay: float = 0.5,
    max_delay: float = 8.0,
    max_retry_delay: float = 60.0,
    abort_event: asyncio.Event | None = None,
) -> T:
    """支持可中断指数退避重试的通用异步执行器。

    - 仅重试 408/409/429/5xx HTTP 错误及 httpx 网络/超时异常；
    - 尊重上游 x-should-retry 响应头（为 "false" 时立即终止不重试）；
    - 遇到 AbortError 或 asyncio.CancelledError 立即终止，绝不继续重试；
    - 尊重上游 Retry-After（含数字秒数与 HTTP-date）与 retry-after-ms 响应头；
    - 当计算退避超过 max_retry_delay（默认 60.0s，<=0 表示不限）时立即快速失败，避免静默截断硬等。
    """
    attempt = 0
    while True:
        check_abort(abort_event)
        try:
            return await func()
        except (AbortError, asyncio.CancelledError):
            raise
        except Exception as exc:
            if attempt >= max_retries or not _is_retryable_exception(exc):
                raise
            retry_after = parse_retry_after(exc.headers) if isinstance(exc, ProviderHttpError) else None
            if retry_after is not None:
                delay = retry_after
            else:
                exp_delay = min(base_delay * (2**attempt), max_delay)
                jitter = random.uniform(0.0, exp_delay * 0.25)
                delay = min(exp_delay + jitter, max_delay)

            if max_retry_delay > 0 and delay > max_retry_delay:
                fail_msg = (
                    f"服务端要求重试等待 {math.ceil(delay)}s，超过最大允许退避上限 "
                    f"{math.ceil(max_retry_delay)}s，已快速失败: {exc}"
                )
                if isinstance(exc, ProviderHttpError):
                    raise ProviderHttpError(
                        exc.status_code,
                        fail_msg,
                        body=exc.body,
                        headers=exc.headers,
                        retryable=False,
                    ) from exc
                raise RuntimeError(fail_msg) from exc

            attempt += 1
            await sleep_with_abort(delay, abort_event)


def is_context_overflow_error(error_message: str, provider_id: str | None = None) -> bool:
    """检查错误文本是否属于任意主流供应商的上下文窗口溢出错误。"""
    if not error_message:
        return False
    if any(pattern.search(error_message) for pattern in NON_OVERFLOW_PATTERNS):
        return False
    if any(pattern.search(error_message) for pattern in OVERFLOW_PATTERNS):
        return True
    if provider_id == "cerebras" and _CEREBRAS_BODYLESS_OVERFLOW_RE.search(error_message):
        return True
    return False


def is_context_overflow(message: AssistantMessage, context_window: int | None = None) -> bool:
    """全面检测显式错误溢出、静默溢出（z.ai 等）以及零输出长度截断溢出。"""
    if message.stop_reason == "error" and message.error_message:
        if is_context_overflow_error(message.error_message, provider_id=message.provider_id):
            return True

    if context_window and context_window > 0:
        prompt_tokens = message.usage.input + message.usage.cache_read
        if message.stop_reason == "stop" and prompt_tokens > context_window:
            return True
        if (
            message.stop_reason == "length"
            and message.usage.output == 0
            and prompt_tokens >= context_window * 0.99
        ):
            return True
    return False


def calculate_usage_cost(
    usage: Usage,
    model: ModelConfig,
    api_type: ApiType,
    compat: Mapping[str, Any] | None = None,
) -> float:
    """根据模型百万 Token 单价与协议缓存倍率估算本次调用总费用（USD）。

    倍率规则：
    - 若 compat 中提供 cache_read_price_per_m / cache_write_price_per_m 则优先使用；
    - 否则按主流协议默认折扣：
      - anthropic-messages：cache_read = 0.1x input，5m cache_write = 1.25x input，1h cache_write = 2.0x input；
      - openai-completions / openai-responses：cache_read = 0.5x input，cache_write = 1.0x input；
      - google-genai：cache_read = 0.25x input，cache_write = 0.0。
    """
    input_price = max(0.0, float(model.input_price_per_m))
    output_price = max(0.0, float(model.output_price_per_m))
    compat_dict = compat or {}

    custom_read = compat_dict.get("cache_read_price_per_m")
    custom_write = compat_dict.get("cache_write_price_per_m")

    if custom_read is not None:
        cache_read_price = float(custom_read)
    elif api_type == "anthropic-messages":
        cache_read_price = input_price * 0.1
    elif api_type == "google-genai":
        cache_read_price = input_price * 0.25
    else:
        cache_read_price = input_price * 0.5

    if custom_write is not None:
        cache_write_5m_price = float(custom_write)
    elif api_type == "anthropic-messages":
        cache_write_5m_price = input_price * 1.25
    elif api_type == "google-genai":
        cache_write_5m_price = 0.0
    else:
        cache_write_5m_price = input_price

    cache_write_1h_tokens = max(0, usage.cache_write_1h)
    cache_write_5m_tokens = max(0, usage.cache_write - cache_write_1h_tokens)
    cache_write_1h_price = input_price * 2.0 if api_type == "anthropic-messages" else cache_write_5m_price

    cost = (
        usage.input * input_price
        + usage.output * output_price
        + usage.cache_read * cache_read_price
        + cache_write_5m_tokens * cache_write_5m_price
        + cache_write_1h_tokens * cache_write_1h_price
    ) / 1_000_000.0
    return round(cost, 8)
