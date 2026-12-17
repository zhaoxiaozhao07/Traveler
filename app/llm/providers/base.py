"""底层 LLM 协议驱动抽象基类与共享流式基础设施。

提供四家协议驱动共用的核心能力：
- StreamAccumulator：基于 list[str] 的严格 O(n) 内容块聚合器，确保 Abort/Error 保留已生成内容；
- BaseDriver：统一 httpx.AsyncClient 建连（支持可中断重试与 abort_event 毫秒级打断）、
  线性 SseDecoder 迭代、异常统一收口为 StreamErrorEvent、以及便捷 complete() 聚合。
"""

from __future__ import annotations

import asyncio
import json
import time
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal

import httpx

from app.llm.types import (
    ApiType,
    AssistantContentBlock,
    AssistantMessage,
    LLMContext,
    ModelConfig,
    ProviderConfig,
    StopReason,
    StreamErrorEvent,
    StreamEvent,
    StreamOptions,
    TextBlock,
    ThinkingBlock,
    ThinkingLevel,
    ToolCallBlock,
    Usage,
)
from app.llm.utils import (
    AbortError,
    ProviderHttpError,
    SseDecoder,
    SseEvent,
    anext_with_abort,
    calculate_usage_cost,
    check_abort,
    merge_headers,
    parse_tool_call_arguments,
    retry_async,
)

# 思考档位对应的默认预算 Token 表（供按 budget 计量的协议使用）
DEFAULT_THINKING_BUDGETS: dict[ThinkingLevel, int] = {
    "off": 0,
    "minimal": 1024,
    "low": 2048,
    "medium": 8192,
    "high": 16384,
    "xhigh": 24576,
    "max": 32768,
}


@dataclass
class _AccumEntry:
    """流式内容块内部增量缓冲槽位，使用 list[str] 避免 O(n^2) 字符串拷贝。"""

    kind: Literal["thinking", "text", "tool_call"]
    chunks: list[str] = field(default_factory=list)
    closed: bool = False
    thinking_signature: str | None = None
    redacted: bool = False
    text_signature: str | None = None
    tool_call_id: str = ""
    tool_call_name: str = ""
    thought_signature: str | None = None
    pre_parsed_arguments: dict[str, Any] | None = None
    arguments_error: str | None = None
    final_block: AssistantContentBlock | None = None


class StreamAccumulator:
    """严格 O(n) 复杂度的单轮助手响应聚合器。

    特点：
    - 仅在流式块结束或流终态时执行一次 "".join(chunks)，彻底消除高频字符串拼接开销；
    - 流中途 Abort 或发生异常时，build_content_blocks(include_incomplete=True) 会把已收集的
      思考块与文本块完整输出，确保落库不丢失已生成内容。
    """

    def __init__(
        self,
        *,
        provider_id: str,
        api_type: ApiType,
        model_name: str,
    ) -> None:
        self.provider_id = provider_id
        self.api_type: ApiType = api_type
        self.model_name = model_name
        self.response_id: str | None = None
        self.raw_stop_reason: str | None = None
        self.usage = Usage()
        self.start_mono = time.monotonic()
        self._entries: list[_AccumEntry] = []

    def start_thinking(
        self,
        *,
        redacted: bool = False,
        signature: str | None = None,
        initial_text: str = "",
    ) -> int:
        """开启一个新的思考块并返回其 content_index。"""
        entry = _AccumEntry(
            kind="thinking",
            redacted=redacted,
            thinking_signature=signature,
        )
        if initial_text:
            entry.chunks.append(initial_text)
        self._entries.append(entry)
        return len(self._entries) - 1

    def append_thinking(self, index: int, delta: str) -> None:
        """向指定思考块追加文本增量。"""
        if delta:
            self._entries[index].chunks.append(delta)

    def set_thinking_signature(self, index: int, signature: str | None, *, append: bool = False) -> None:
        """更新或追加思考块签名（仅在非空时覆写，防止被 None 冲掉）。"""
        if not signature:
            return
        entry = self._entries[index]
        if append and entry.thinking_signature:
            entry.thinking_signature += signature
        else:
            entry.thinking_signature = signature

    def finish_thinking(self, index: int, signature: str | None = None) -> ThinkingBlock:
        """闭合指定思考块并一次性拼接完整文本。"""
        entry = self._entries[index]
        if signature:
            entry.thinking_signature = signature
        block = ThinkingBlock(
            thinking="".join(entry.chunks),
            thinking_signature=entry.thinking_signature,
            redacted=entry.redacted,
        )
        entry.final_block = block
        entry.closed = True
        return block

    def start_text(self, *, signature: str | None = None) -> int:
        """开启一个新的正文文本块并返回其 content_index。"""
        entry = _AccumEntry(kind="text", text_signature=signature)
        self._entries.append(entry)
        return len(self._entries) - 1

    def append_text(self, index: int, delta: str) -> None:
        """向指定正文块追加文本增量。"""
        if delta:
            self._entries[index].chunks.append(delta)

    def set_text_signature(self, index: int, signature: str | None) -> None:
        """更新正文块签名（仅非空覆写）。"""
        if signature:
            self._entries[index].text_signature = signature

    def finish_text(self, index: int, signature: str | None = None) -> TextBlock:
        """闭合指定正文块并一次性拼接完整文本。"""
        entry = self._entries[index]
        if signature:
            entry.text_signature = signature
        block = TextBlock(
            text="".join(entry.chunks),
            text_signature=entry.text_signature,
        )
        entry.final_block = block
        entry.closed = True
        return block

    def start_tool_call(
        self,
        call_id: str,
        name: str,
        *,
        thought_signature: str | None = None,
    ) -> int:
        """开启一个新的工具调用块并返回其 content_index。"""
        entry = _AccumEntry(
            kind="tool_call",
            tool_call_id=call_id,
            tool_call_name=name,
            thought_signature=thought_signature,
        )
        self._entries.append(entry)
        return len(self._entries) - 1

    def append_tool_call_args(self, index: int, delta: str) -> None:
        """向指定工具调用块追加原始 JSON 参数增量。"""
        if delta:
            self._entries[index].chunks.append(delta)

    def replace_tool_call_args(self, index: int, full_raw: str) -> None:
        """用完整参数串替换缓冲（用于 Responses function_call_arguments.done 补齐）。"""
        entry = self._entries[index]
        entry.chunks = [full_raw] if full_raw else []

    def update_tool_call_meta(
        self,
        index: int,
        *,
        call_id: str | None = None,
        name: str | None = None,
        thought_signature: str | None = None,
    ) -> None:
        """更新流式补齐的工具调用元信息。"""
        entry = self._entries[index]
        if call_id:
            entry.tool_call_id = call_id
        if name:
            entry.tool_call_name = name
        if thought_signature:
            entry.thought_signature = thought_signature

    def finish_tool_call(
        self,
        index: int,
        *,
        pre_parsed_args: dict[str, Any] | None = None,
    ) -> ToolCallBlock:
        """闭合指定工具调用块并执行一次权威 JSON 解析。"""
        entry = self._entries[index]
        if pre_parsed_args is not None:
            parsed_args = pre_parsed_args
            args_error = None
        else:
            raw_json = "".join(entry.chunks)
            parsed_args, args_error = parse_tool_call_arguments(raw_json)
        entry.pre_parsed_arguments = parsed_args
        entry.arguments_error = args_error
        block = ToolCallBlock(
            id=entry.tool_call_id,
            name=entry.tool_call_name,
            arguments=parsed_args,
            thought_signature=entry.thought_signature,
            arguments_error=args_error,
        )
        entry.final_block = block
        entry.closed = True
        return block

    def has_tool_calls(self) -> bool:
        """判断当前响应中是否包含至少一个工具调用块。"""
        return any(entry.kind == "tool_call" for entry in self._entries)

    def get_entry(self, index: int) -> _AccumEntry:
        """按 content_index 获取内部缓冲槽位。"""
        return self._entries[index]

    def build_content_blocks(self, *, include_incomplete: bool = True) -> list[AssistantContentBlock]:
        """构建最终内容块列表；中断或异常时保留所有已收到的文本与思考内容。"""
        blocks: list[AssistantContentBlock] = []
        for entry in self._entries:
            if entry.final_block is not None:
                blocks.append(entry.final_block)
                continue
            if not include_incomplete:
                continue
            if entry.kind == "thinking":
                text = "".join(entry.chunks)
                if text or entry.redacted or entry.thinking_signature:
                    blocks.append(
                        ThinkingBlock(
                            thinking=text,
                            thinking_signature=entry.thinking_signature,
                            redacted=entry.redacted,
                        )
                    )
            elif entry.kind == "text":
                text = "".join(entry.chunks)
                if text or entry.text_signature:
                    blocks.append(TextBlock(text=text, text_signature=entry.text_signature))
            elif entry.kind == "tool_call" and entry.tool_call_id and entry.tool_call_name:
                # 半截未闭合工具调用在中断时不伪造成功参数，仅当可完整解析时保留
                raw_json = "".join(entry.chunks)
                if raw_json.strip():
                    parsed_args, args_err = parse_tool_call_arguments(raw_json)
                    if args_err is None:
                        blocks.append(
                            ToolCallBlock(
                                id=entry.tool_call_id,
                                name=entry.tool_call_name,
                                arguments=parsed_args,
                                thought_signature=entry.thought_signature,
                            )
                        )
        return blocks

    def finalize_usage(
        self,
        model: ModelConfig,
        compat: Mapping[str, Any] | None = None,
    ) -> Usage:
        """补齐 total_tokens 并计算本次调用费用。"""
        if self.usage.total_tokens <= 0:
            self.usage.total_tokens = (
                self.usage.input
                + self.usage.output
                + self.usage.cache_read
                + self.usage.cache_write
            )
        self.usage.cost = calculate_usage_cost(self.usage, model, self.api_type, compat)
        return self.usage

    def build_assistant_message(
        self,
        *,
        model: ModelConfig,
        stop_reason: StopReason,
        compat: Mapping[str, Any] | None = None,
        error_message: str | None = None,
        include_incomplete: bool = True,
    ) -> AssistantMessage:
        """构建终态 AssistantMessage，自动填充耗时与费用。"""
        usage = self.finalize_usage(model, compat)
        duration_ms = int((time.monotonic() - self.start_mono) * 1000)
        return AssistantMessage(
            content=self.build_content_blocks(include_incomplete=include_incomplete),
            provider_id=self.provider_id,
            api_type=self.api_type,
            model_name=self.model_name,
            response_id=self.response_id,
            usage=usage.model_copy(),
            stop_reason=stop_reason,
            raw_stop_reason=self.raw_stop_reason,
            error_message=error_message,
            duration_ms=duration_ms,
        )


def format_http_error(status_code: int, body: str) -> str:
    """将上游非 2xx HTTP 响应格式化为简洁且保留关键诊断语义的错误消息。"""
    detail = body.strip()
    if detail:
        try:
            parsed = json.loads(detail)
            if isinstance(parsed, dict):
                err_obj = parsed.get("error")
                if isinstance(err_obj, dict):
                    msg = err_obj.get("message") or err_obj.get("detail")
                    err_type = err_obj.get("type") or err_obj.get("code")
                    if msg and err_type:
                        detail = f"[{err_type}] {msg}"
                    elif msg:
                        detail = str(msg)
                elif isinstance(err_obj, str):
                    detail = err_obj
                elif isinstance(parsed.get("message"), str):
                    detail = parsed["message"]
                elif isinstance(parsed.get("detail"), str):
                    detail = parsed["detail"]
        except json.JSONDecodeError:
            pass
    if not detail:
        return f"HTTP {status_code} (no body)"
    if len(detail) > 2000:
        detail = detail[:2000] + "...(truncated)"
    return f"HTTP {status_code}: {detail}"


class BaseDriver(ABC):
    """LLM 底层协议驱动抽象基类。"""

    api_type: ApiType

    async def stream(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions | None = None,
        client: httpx.AsyncClient | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """对外统一流式入口，保证所有网络/鉴权/协议/中断异常均收口为 StreamErrorEvent。"""
        opts = options or StreamOptions()
        own_client = client is None
        active_client = client or httpx.AsyncClient(timeout=httpx.Timeout(opts.timeout))
        emitted_terminal = False
        try:
            async for event in self._stream_impl(provider, model, context, opts, active_client):
                if event.type in ("done", "error"):
                    emitted_terminal = True
                yield event
        except (AbortError, asyncio.CancelledError) as exc:
            if not emitted_terminal:
                msg = AssistantMessage(
                    provider_id=provider.id,
                    api_type=self.api_type,
                    model_name=model.model_name,
                    stop_reason="aborted",
                    error_message=str(exc) or "请求已中断",
                )
                yield StreamErrorEvent(
                    stop_reason="aborted",
                    error_message=msg.error_message or "请求已中断",
                    message=msg,
                )
        except Exception as exc:
            if not emitted_terminal:
                err_text = str(exc) or exc.__class__.__name__
                msg = AssistantMessage(
                    provider_id=provider.id,
                    api_type=self.api_type,
                    model_name=model.model_name,
                    stop_reason="error",
                    error_message=err_text,
                )
                yield StreamErrorEvent(
                    stop_reason="error",
                    error_message=err_text,
                    message=msg,
                )
        finally:
            if own_client:
                await active_client.aclose()

    async def complete(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions | None = None,
        client: httpx.AsyncClient | None = None,
    ) -> AssistantMessage:
        """消费完整流并返回终态 AssistantMessage。"""
        final_message: AssistantMessage | None = None
        async for event in self.stream(provider, model, context, options, client=client):
            if event.type == "done":
                final_message = event.message
            elif event.type == "error":
                final_message = event.message
        if final_message is None:
            return AssistantMessage(
                provider_id=provider.id,
                api_type=self.api_type,
                model_name=model.model_name,
                stop_reason="error",
                error_message="流结束但未产生任何终态事件",
            )
        return final_message

    @abstractmethod
    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        """子类实现具体协议的请求构造、流式 SSE 解析与事件产出。"""
        raise NotImplementedError
        yield  # pragma: no cover

    @staticmethod
    def resolve_api_key(provider: ProviderConfig) -> str:
        """提取供应商已解析的明文 API Key。"""
        if provider.api_key is not None:
            return provider.api_key
        if provider.api_key_enc.startswith("plain:"):
            return provider.api_key_enc[len("plain:") :]
        return provider.api_key_enc

    @staticmethod
    def resolve_cache_retention(
        model: ModelConfig,
        options: StreamOptions,
        *,
        prefer_long_cache: bool = False,
    ) -> Literal["none", "short", "long"]:
        """将模型与单次选项的 cache_retention 解析为最终生效的 none / short / long。"""
        raw = options.cache_retention or model.cache_retention
        if raw == "auto":
            return "long" if prefer_long_cache else "short"
        return raw

    @staticmethod
    def resolve_thinking_level(model: ModelConfig, options: StreamOptions) -> ThinkingLevel:
        """解析最终思考档位，非推理模型强制关闭思考。"""
        if not model.supports_reasoning:
            return "off"
        return options.thinking_level or model.default_thinking_level

    @staticmethod
    def clamp_max_tokens(model: ModelConfig, options: StreamOptions) -> int:
        """计算受模型物理上限约束的最大输出 Token 数。"""
        requested = options.max_tokens if options.max_tokens is not None else model.max_output_tokens
        return max(1, min(requested, model.max_output_tokens))

    @staticmethod
    def build_headers(
        default_headers: Mapping[str, str | None],
        provider: ProviderConfig,
        options: StreamOptions,
    ) -> dict[str, str]:
        """按 默认头 -> provider.extra_headers -> options.headers 顺序大小写不敏感合并请求头。"""
        return merge_headers(default_headers, provider.extra_headers, options.headers)

    async def open_sse_stream(
        self,
        client: httpx.AsyncClient,
        url: str,
        *,
        headers: Mapping[str, str],
        json_body: dict[str, Any],
        options: StreamOptions,
    ) -> httpx.Response:
        """发起带可中断指数退避重试的流式 POST 请求，返回已校验 2xx 的 httpx.Response。"""

        async def _attempt() -> httpx.Response:
            check_abort(options.abort_event)
            req = client.build_request(
                "POST",
                url,
                headers=headers,
                json=json_body,
                timeout=options.timeout,
            )
            send_coro = client.send(req, stream=True)
            if options.abort_event is None:
                resp = await send_coro
            else:
                send_task = asyncio.create_task(send_coro)
                abort_task = asyncio.create_task(options.abort_event.wait())
                try:
                    done, pending = await asyncio.wait(
                        {send_task, abort_task},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for task in pending:
                        task.cancel()
                    if pending:
                        await asyncio.gather(*pending, return_exceptions=True)

                    if abort_task in done and options.abort_event.is_set():
                        if send_task.done() and not send_task.cancelled():
                            try:
                                maybe_resp = send_task.result()
                                await maybe_resp.aclose()
                            except Exception:
                                pass
                        raise AbortError("建立连接阶段被调用方中断")
                    resp = send_task.result()
                except BaseException:
                    for task in (send_task, abort_task):
                        if not task.done():
                            task.cancel()
                    await asyncio.gather(send_task, abort_task, return_exceptions=True)
                    raise

            if resp.status_code < 200 or resp.status_code >= 300:
                raw_bytes = await resp.aread()
                await resp.aclose()
                body_text = raw_bytes.decode("utf-8", errors="replace")
                raise ProviderHttpError(
                    resp.status_code,
                    format_http_error(resp.status_code, body_text),
                    body=body_text,
                    headers=resp.headers,
                )
            return resp

        return await retry_async(
            _attempt,
            max_retries=options.max_retries,
            abort_event=options.abort_event,
        )

    @staticmethod
    async def iter_sse_events(
        response: httpx.Response,
        abort_event: asyncio.Event | None = None,
    ) -> AsyncIterator[SseEvent]:
        """以严格 O(n) 线性复杂度迭代上游 SSE 事件流，支持 abort_event 毫秒级打断。"""
        decoder = SseDecoder()
        byte_iter = response.aiter_bytes()
        try:
            while True:
                has_chunk, chunk = await anext_with_abort(byte_iter, abort_event)
                if not has_chunk:
                    break
                if chunk:
                    for ev in decoder.push(chunk):
                        yield ev
            for ev in decoder.end():
                yield ev
        finally:
            await response.aclose()
