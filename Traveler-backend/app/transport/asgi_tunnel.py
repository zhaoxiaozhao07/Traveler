"""HTTP-over-WS 单帧与原生二进制分块流 ASGI 进程内隧道执行器。

将 Relay 加密通道内收到的 REST API 请求直接通过 httpx.ASGITransport 零网络开销注入本地 FastAPI 应用，
复用全部既有路由、鉴权逻辑、VFS 路径监狱与单卡互斥锁，且绝不阻塞主通道的实时事件广播与心跳响应。
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import json
import logging
import struct
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import unquote, urlsplit

import httpx

from app.transport.relay_adapter import OutboundChannel

logger = logging.getLogger(__name__)

# =============================================================================
# 隧道二进制分块协议与护栏常量
# =============================================================================

TUNNEL_MAGIC = b"TR"
STREAM_KIND_REQ_CHUNK = 0x01
STREAM_KIND_RES_CHUNK = 0x02
CHUNK_FLAG_EOF = 0x01
CHUNK_FLAG_ABORT = 0x02

SINGLE_FRAME_THRESHOLD_BYTES = 256 * 1024
STREAM_CHUNK_SIZE = 256 * 1024
MAX_TUNNEL_UPLOAD_BYTES = 35 * 1024 * 1024
MAX_CONCURRENT_REQUESTS = 16

_UPLOAD_QUEUE_MAXSIZE = 16
_MAX_REQ_ID_BYTES = 64
_ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})
_HOP_BY_HOP_HEADERS = frozenset(
    {
        "host",
        "connection",
        "keep-alive",
        "transfer-encoding",
        "upgrade",
        "te",
        "trailer",
        "proxy-authorization",
        "proxy-connection",
    }
)
_TUNNEL_BASE_URL = "http://traveler.local"


# =============================================================================
# 分块帧编解码与路径安全白名单校验
# =============================================================================


def encode_tunnel_chunk(stream_kind: int, flags: int, req_id: str, data: bytes) -> bytes:
    """将单块请求体或响应体编码为以 'TR' 开头的隧道二进制分块帧。"""
    if stream_kind not in (STREAM_KIND_REQ_CHUNK, STREAM_KIND_RES_CHUNK):
        raise ValueError(f"非法的隧道流类型: {stream_kind}")
    if (flags & ~(CHUNK_FLAG_EOF | CHUNK_FLAG_ABORT)) != 0:
        raise ValueError(f"包含未定义的隧道分块标志位: {flags}")
    if not isinstance(req_id, str) or not req_id:
        raise ValueError("req_id 不能为空")
    try:
        req_id_bytes = req_id.encode("ascii")
    except UnicodeEncodeError as exc:
        raise ValueError("req_id 必须为纯 ASCII 字符串") from exc
    if not (1 <= len(req_id_bytes) <= _MAX_REQ_ID_BYTES):
        raise ValueError(f"req_id 字节长度必须在 1..{_MAX_REQ_ID_BYTES} 范围内")

    header = TUNNEL_MAGIC + struct.pack(">BBB", stream_kind, flags, len(req_id_bytes))
    return header + req_id_bytes + bytes(data)


def decode_tunnel_chunk(raw: bytes) -> tuple[int, int, str, bytes]:
    """解包隧道二进制分块帧，返回 (stream_kind, flags, req_id, chunk_data)。"""
    if not isinstance(raw, (bytes, bytearray, memoryview)):
        raise ValueError("分块数据必须为字节序列")
    buf = bytes(raw)
    if len(buf) < 6 or buf[:2] != TUNNEL_MAGIC:
        raise ValueError("非法的隧道分块帧魔数或长度不足")

    stream_kind = buf[2]
    flags = buf[3]
    req_id_len = buf[4]

    if stream_kind not in (STREAM_KIND_REQ_CHUNK, STREAM_KIND_RES_CHUNK):
        raise ValueError(f"非法的隧道流类型: {stream_kind}")
    if (flags & ~(CHUNK_FLAG_EOF | CHUNK_FLAG_ABORT)) != 0:
        raise ValueError(f"包含未定义的隧道分块标志位: {flags}")
    if not (1 <= req_id_len <= _MAX_REQ_ID_BYTES):
        raise ValueError(f"非法的 req_id 长度: {req_id_len}")
    if len(buf) < 5 + req_id_len:
        raise ValueError("隧道分块帧在 req_id 区域截断")

    try:
        req_id = buf[5 : 5 + req_id_len].decode("ascii")
    except UnicodeDecodeError as exc:
        raise ValueError("req_id 包含非法非 ASCII 字节") from exc

    return stream_kind, flags, req_id, buf[5 + req_id_len :]


def _check_clean_path_segments(path_part: str) -> None:
    """检查路径文本及其逐层解码结果中是否存在非法控制字符、反斜杠或路径穿越段。"""
    current = path_part
    for _ in range(3):
        if "\x00" in current or "\r" in current or "\n" in current or "\\" in current:
            raise ValueError("隧道请求路径包含非法字符")
        segments = current.split("/")
        if any(seg in ("..", ".") for seg in segments):
            raise ValueError("隧道请求路径禁止包含相对目录穿越段")
        decoded = unquote(current)
        if decoded == current:
            break
        current = decoded


def _is_whitelisted_path(path_part: str) -> bool:
    """判断路径部分是否命中允许的白名单前缀（/api/v1/*、/api/v1 或 /health）。"""
    if path_part == "/ws" or path_part.startswith("/ws/"):
        return False
    return path_part == "/health" or path_part == "/api/v1" or path_part.startswith("/api/v1/")


def validate_tunnel_path(path: str) -> str:
    """严格校验 HTTP 隧道请求路径白名单，防止越权访问 /ws 或目录穿越攻击。"""
    if not isinstance(path, str) or not path:
        raise ValueError("隧道请求路径不能为空")
    if not path.startswith("/") or path.startswith("//"):
        raise ValueError("隧道请求路径必须以单个 '/' 开头")
    if "\x00" in path or "\r" in path or "\n" in path or "\\" in path:
        raise ValueError("隧道请求路径包含非法控制字符或反斜杠")

    parsed = urlsplit(path)
    if parsed.scheme or parsed.netloc:
        raise ValueError("隧道请求路径禁止携带协议头或主机名")

    raw_path = parsed.path
    _check_clean_path_segments(raw_path)

    decoded_once = unquote(raw_path)
    if not _is_whitelisted_path(raw_path) or not _is_whitelisted_path(decoded_once):
        raise ValueError(f"隧道请求路径不在白名单范围内: {raw_path}")

    return path


def _validate_req_id(req_id: Any) -> str:
    if not isinstance(req_id, str) or not req_id:
        raise ValueError("req_id 必须为非空字符串")
    try:
        raw = req_id.encode("ascii")
    except UnicodeEncodeError as exc:
        raise ValueError("req_id 必须为纯 ASCII 字符串") from exc
    if not (1 <= len(raw) <= _MAX_REQ_ID_BYTES):
        raise ValueError(f"req_id 长度超出限制（最大 {_MAX_REQ_ID_BYTES} 字节）")
    return req_id


def _is_binary_stream_content_type(content_type: str) -> bool:
    """判断响应的 Content-Type 是否应强制走模式二零膨胀二进制分块流。"""
    media_type = content_type.split(";", 1)[0].strip().lower()
    if not media_type:
        return False
    return media_type.startswith("image/") or media_type == "application/octet-stream"


def _sanitize_request_headers(raw_headers: Any) -> dict[str, str]:
    """清洗隧道入站 HTTP 请求头，剔除 hop-by-hop 头并统一键名为小写。"""
    if raw_headers is None:
        return {}
    if not isinstance(raw_headers, dict):
        raise ValueError("headers 必须为对象字典")
    cleaned: dict[str, str] = {}
    for k, v in raw_headers.items():
        if not isinstance(k, str):
            continue
        key = k.strip().lower()
        if not key or key in _HOP_BY_HOP_HEADERS:
            continue
        if isinstance(v, list):
            cleaned[key] = ", ".join(str(item) for item in v)
        elif v is not None:
            cleaned[key] = str(v)
    return cleaned


def _extract_response_headers(response: httpx.Response) -> dict[str, str]:
    """将 httpx 响应头转换为可 JSON 序列化的普通字典。"""
    out: dict[str, str] = {}
    for k, v in response.headers.multi_items():
        key = k.lower()
        if key in _HOP_BY_HOP_HEADERS:
            continue
        if key in out:
            out[key] = f"{out[key]}, {v}"
        else:
            out[key] = v
    return out


# =============================================================================
# 上传流状态与会话执行器
# =============================================================================


@dataclass
class _UploadStreamState:
    """单个流式分块上传请求（模式二）的有界缓冲队列与运行态标记。"""

    req_id: str
    queue: asyncio.Queue[bytes | None] = field(
        default_factory=lambda: asyncio.Queue(maxsize=_UPLOAD_QUEUE_MAXSIZE)
    )
    received_bytes: int = 0
    eof_received: bool = False
    aborted: bool = False
    too_large: bool = False
    closed_event: asyncio.Event = field(default_factory=asyncio.Event)

    def mark_closed(self) -> None:
        """通知所有可能阻塞在上传队列上的生产者立刻退出，防止死锁。"""
        self.closed_event.set()
        while not self.queue.empty():
            try:
                self.queue.get_nowait()
            except asyncio.QueueEmpty:
                break


class ChannelTunnelSession:
    """单条 ClientChannel 专属的 HTTP-over-WS 隧道会话，负责并发调度、分块流与中断回收。"""

    def __init__(
        self,
        app: Any,
        channel: OutboundChannel,
        *,
        authenticated: bool = True,
        auth_token_provider: Callable[[], str] | None = None,
        max_concurrent: int = MAX_CONCURRENT_REQUESTS,
        max_upload_bytes: int = MAX_TUNNEL_UPLOAD_BYTES,
    ) -> None:
        self._app = app
        self._channel = channel
        self._authenticated = authenticated
        self._auth_token_provider = auth_token_provider
        self._max_concurrent = max_concurrent
        self._max_upload_bytes = max_upload_bytes

        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._inflight: set[str] = set()
        self._uploads: dict[str, _UploadStreamState] = {}
        self._closed = False
        self._client: httpx.AsyncClient | None = None

    def _get_http_client(self) -> httpx.AsyncClient:
        """按需创建进程内 httpx.ASGITransport 客户端并复用。"""
        if self._client is None:
            transport = httpx.ASGITransport(app=self._app, raise_app_exceptions=False)
            self._client = httpx.AsyncClient(
                transport=transport,
                base_url=_TUNNEL_BASE_URL,
                follow_redirects=False,
            )
        return self._client

    def _inject_auth_header(self, headers: dict[str, str]) -> dict[str, str]:
        """当通道已完成业务认证且原请求未显式提供 Authorization 时自动继承服务端令牌。"""
        if not self._authenticated or self._auth_token_provider is None:
            return headers
        if "authorization" in headers:
            return headers
        token = (self._auth_token_provider() or "").strip()
        if token:
            headers["authorization"] = f"Bearer {token}"
        return headers

    async def _send_json_error(self, req_id: str, status: int, detail: str) -> None:
        """向客户端发送单帧 JSON 错误响应。"""
        if self._closed or not self._channel.is_open():
            return
        body = json.dumps({"detail": detail}, ensure_ascii=False)
        await self._channel.send_json(
            {
                "kind": "http_response",
                "req_id": req_id,
                "status": status,
                "headers": {"content-type": "application/json"},
                "body_encoding": "utf8",
                "body": body,
            }
        )

    async def _send_single_response(
        self,
        req_id: str,
        status: int,
        headers: dict[str, str],
        body_encoding: Literal["none", "utf8", "base64"],
        body: str,
    ) -> None:
        # 在向客户端投递最终响应前先释放并发槽位，避免对端立即发起下一次请求时因回调调度延迟误触发 429
        self._inflight.discard(req_id)
        if self._closed or not self._channel.is_open():
            return
        await self._channel.send_json(
            {
                "kind": "http_response",
                "req_id": req_id,
                "status": status,
                "headers": headers,
                "body_encoding": body_encoding,
                "body": body,
            }
        )

    async def _send_stream_chunk(self, payload: bytes) -> None:
        """优先经带水位背压的流式发送接口写出分块，防多图并发塞爆队列误触发 1013 及队头阻塞。"""
        send_stream_fn = getattr(self._channel, "send_stream_bytes", None)
        if callable(send_stream_fn):
            await send_stream_fn(payload)
        else:
            await self._channel.send_bytes(payload)

    async def _stream_response_body(
        self,
        req_id: str,
        status: int,
        headers: dict[str, str],
        initial_bytes: bytes,
        chunk_iter: AsyncIterator[bytes],
    ) -> None:
        """按模式二先下发 http_response_start 头帧，再以 256 KiB 切片连续下发 RES_CHUNK 二进制帧。"""
        if self._closed or not self._channel.is_open():
            return
        await self._channel.send_json(
            {
                "kind": "http_response_start",
                "req_id": req_id,
                "status": status,
                "headers": headers,
            }
        )

        # 使用单块前瞻（lookahead）精确标记末帧 EOF，避免非空响应多发一条空帧
        pending: bytes | None = None

        async def _emit_piece(piece: bytes) -> None:
            nonlocal pending
            offset = 0
            piece_len = len(piece)
            while offset < piece_len:
                sub = piece[offset : offset + STREAM_CHUNK_SIZE]
                offset += len(sub)
                if pending is not None:
                    await self._send_stream_chunk(
                        encode_tunnel_chunk(STREAM_KIND_RES_CHUNK, 0, req_id, pending)
                    )
                pending = sub

        try:
            if initial_bytes:
                await _emit_piece(initial_bytes)
            async for raw_chunk in chunk_iter:
                if raw_chunk:
                    await _emit_piece(raw_chunk)

            if self._closed or not self._channel.is_open():
                return
            self._inflight.discard(req_id)
            final_payload = pending if pending is not None else b""
            await self._send_stream_chunk(
                encode_tunnel_chunk(STREAM_KIND_RES_CHUNK, CHUNK_FLAG_EOF, req_id, final_payload)
            )
        except asyncio.CancelledError:
            raise
        except (EOFError, TimeoutError):
            # 底层通道已关闭或已因真实排空超时触发慢消费者断开，安静退出流任务
            return
        except Exception:
            if not self._closed and self._channel.is_open():
                try:
                    await self._send_stream_chunk(
                        encode_tunnel_chunk(STREAM_KIND_RES_CHUNK, CHUNK_FLAG_ABORT, req_id, b"")
                    )
                except Exception:
                    pass
            raise

    async def _deliver_httpx_response(self, req_id: str, response: httpx.Response) -> None:
        """根据响应类型与体积自动选择模式一（单帧 JSON）或模式二（256 KiB 原生二进制流）回传。"""
        status = response.status_code
        headers = _extract_response_headers(response)
        content_type = headers.get("content-type", "")

        declared_len: int | None = None
        raw_cl = headers.get("content-length")
        if raw_cl is not None:
            try:
                declared_len = int(raw_cl.strip())
            except ValueError:
                declared_len = None

        must_stream = _is_binary_stream_content_type(content_type) or (
            declared_len is not None and declared_len > SINGLE_FRAME_THRESHOLD_BYTES
        )

        chunk_iter = response.aiter_bytes(chunk_size=STREAM_CHUNK_SIZE)
        if must_stream:
            await self._stream_response_body(req_id, status, headers, b"", chunk_iter)
            return

        # 轻量探测缓冲：未超 256 KiB 时读完判定；一旦超限立即无缝切换为流式下发
        buffered = bytearray()
        async for chunk in chunk_iter:
            if not chunk:
                continue
            buffered.extend(chunk)
            if len(buffered) > SINGLE_FRAME_THRESHOLD_BYTES:
                await self._stream_response_body(req_id, status, headers, bytes(buffered), chunk_iter)
                return

        body_bytes = bytes(buffered)
        try:
            body_text = body_bytes.decode("utf-8")
        except UnicodeDecodeError:
            # 无法按 UTF-8 解码的二进制流统一走模式二零膨胀下发
            async def _empty_iter() -> AsyncIterator[bytes]:
                if False:
                    yield b""

            await self._stream_response_body(req_id, status, headers, body_bytes, _empty_iter())
            return

        await self._send_single_response(req_id, status, headers, "utf8", body_text)

    def _register_task(self, req_id: str, task: asyncio.Task[None]) -> None:
        self._tasks[req_id] = task
        self._inflight.add(req_id)

        def _cleanup(done_task: asyncio.Task[None]) -> None:
            if self._tasks.get(req_id) is done_task:
                self._tasks.pop(req_id, None)
            self._inflight.discard(req_id)
            if not done_task.cancelled():
                exc = done_task.exception()
                if exc is not None:
                    logger.debug("ASGI 隧道请求 %s 后台任务异常: %s", req_id, exc)

        task.add_done_callback(_cleanup)

    async def handle_http_request(self, msg: dict[str, Any]) -> None:
        """处理模式一紧凑单帧 http_request，在独立异步任务中执行绝不阻塞通道主循环。"""
        if self._closed:
            return
        try:
            req_id = _validate_req_id(msg.get("req_id"))
        except ValueError:
            logger.debug("忽略缺少合法 req_id 的 http_request 帧")
            return

        if req_id in self._inflight:
            await self._send_json_error(req_id, 409, f"重复的隧道请求 req_id: {req_id}")
            return

        if len(self._inflight) >= self._max_concurrent:
            await self._send_json_error(req_id, 429, "Too Many Concurrent Tunnel Requests")
            return

        method = str(msg.get("method") or "").strip().upper()
        if method not in _ALLOWED_METHODS:
            await self._send_json_error(req_id, 400, f"不支持的 HTTP 方法: {method}")
            return

        try:
            path = validate_tunnel_path(str(msg.get("path") or ""))
            headers = _sanitize_request_headers(msg.get("headers"))
        except ValueError as exc:
            await self._send_json_error(req_id, 400, str(exc))
            return

        body_encoding = str(msg.get("body_encoding") or "none").strip().lower()
        raw_body = msg.get("body")
        body_bytes = b""
        if body_encoding == "none":
            body_bytes = b""
        elif body_encoding == "utf8":
            body_bytes = ("" if raw_body is None else str(raw_body)).encode("utf-8")
        elif body_encoding == "base64":
            if raw_body is None:
                body_bytes = b""
            else:
                try:
                    body_bytes = base64.b64decode(str(raw_body), validate=True)
                except (binascii.Error, ValueError):
                    await self._send_json_error(req_id, 400, "无效的 base64 请求体编码")
                    return
        else:
            await self._send_json_error(req_id, 400, f"不支持的 body_encoding: {body_encoding}")
            return

        if len(body_bytes) > self._max_upload_bytes:
            await self._send_json_error(req_id, 413, "隧道请求体超过最大允许上限")
            return

        headers = self._inject_auth_header(headers)

        async def _execute_single() -> None:
            try:
                client = self._get_http_client()
                async with client.stream(
                    method,
                    path,
                    headers=headers,
                    content=body_bytes if body_bytes else None,
                ) as response:
                    await self._deliver_httpx_response(req_id, response)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("ASGI 隧道单帧请求 %s (%s %s) 执行异常: %s", req_id, method, path, exc)
                await self._send_json_error(req_id, 500, "ASGI 隧道内部执行异常")

        task = asyncio.create_task(_execute_single(), name=f"asgi-tunnel-{req_id}")
        self._register_task(req_id, task)

    async def handle_http_request_start(self, msg: dict[str, Any]) -> None:
        """处理模式二流式上传头帧 http_request_start，建立有界队列并启动异步流式 ASGI 请求。"""
        if self._closed:
            return
        try:
            req_id = _validate_req_id(msg.get("req_id"))
        except ValueError:
            logger.debug("忽略缺少合法 req_id 的 http_request_start 帧")
            return

        if req_id in self._inflight or req_id in self._uploads:
            await self._send_json_error(req_id, 409, f"重复的隧道请求 req_id: {req_id}")
            return

        if len(self._inflight) >= self._max_concurrent:
            await self._send_json_error(req_id, 429, "Too Many Concurrent Tunnel Requests")
            return

        method = str(msg.get("method") or "").strip().upper()
        if method not in _ALLOWED_METHODS:
            await self._send_json_error(req_id, 400, f"不支持的 HTTP 方法: {method}")
            return

        try:
            path = validate_tunnel_path(str(msg.get("path") or ""))
            headers = _sanitize_request_headers(msg.get("headers"))
        except ValueError as exc:
            await self._send_json_error(req_id, 400, str(exc))
            return

        declared_total = msg.get("total_bytes")
        if declared_total is not None:
            if type(declared_total) is not int or declared_total < 0:
                await self._send_json_error(req_id, 400, "非法的 total_bytes 参数")
                return
            if declared_total > self._max_upload_bytes:
                await self._send_json_error(req_id, 413, "上传总字节数超过 35 MiB 硬限制")
                return

        headers = self._inject_auth_header(headers)
        upload_state = _UploadStreamState(req_id=req_id)
        self._uploads[req_id] = upload_state

        async def _upload_body_iterator() -> AsyncIterator[bytes]:
            while True:
                item = await upload_state.queue.get()
                if item is None:
                    break
                if item:
                    yield item

        async def _execute_upload() -> None:
            try:
                client = self._get_http_client()
                async with client.stream(
                    method,
                    path,
                    headers=headers,
                    content=_upload_body_iterator(),
                ) as response:
                    await self._deliver_httpx_response(req_id, response)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                if not upload_state.too_large and not upload_state.aborted:
                    logger.warning(
                        "ASGI 隧道流式上传请求 %s (%s %s) 执行异常: %s",
                        req_id,
                        method,
                        path,
                        exc,
                    )
                    await self._send_json_error(req_id, 500, "ASGI 隧道上传执行异常")
            finally:
                if self._uploads.get(req_id) is upload_state:
                    self._uploads.pop(req_id, None)
                upload_state.mark_closed()

        task = asyncio.create_task(_execute_upload(), name=f"asgi-upload-{req_id}")
        self._register_task(req_id, task)

    async def _put_upload_item(self, state: _UploadStreamState, item: bytes | None) -> bool:
        """向有界上传队列写入分块，若对应 ASGI 任务已提前结束则立刻返回 False 避免主循环阻塞。"""
        if state.closed_event.is_set():
            return False
        try:
            state.queue.put_nowait(item)
            return True
        except asyncio.QueueFull:
            put_task = asyncio.create_task(state.queue.put(item))
            closed_task = asyncio.create_task(state.closed_event.wait())
            try:
                done, pending = await asyncio.wait(
                    (put_task, closed_task),
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for p in pending:
                    p.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
                return put_task in done and not put_task.cancelled() and put_task.exception() is None
            except asyncio.CancelledError:
                put_task.cancel()
                closed_task.cancel()
                await asyncio.gather(put_task, closed_task, return_exceptions=True)
                raise

    async def handle_binary_frame(self, data: bytes) -> bool:
        """处理通道入站二进制帧：若以 'TR' 魔数开头则解包并路由至对应上传流，返回 True。"""
        if not isinstance(data, (bytes, bytearray, memoryview)) or len(data) < 2:
            return False
        raw = bytes(data)
        if raw[:2] != TUNNEL_MAGIC:
            return False

        try:
            stream_kind, flags, req_id, chunk_data = decode_tunnel_chunk(raw)
        except ValueError as exc:
            logger.debug("丢弃畸形隧道二进制分块帧: %s", exc)
            return True

        if stream_kind != STREAM_KIND_REQ_CHUNK:
            return True

        upload_state = self._uploads.get(req_id)
        if upload_state is None:
            return True

        if flags & CHUNK_FLAG_ABORT:
            upload_state.aborted = True
            self._uploads.pop(req_id, None)
            self._inflight.discard(req_id)
            upload_state.mark_closed()
            task = self._tasks.pop(req_id, None)
            if task is not None and not task.done():
                task.cancel()
            return True

        next_total = upload_state.received_bytes + len(chunk_data)
        if next_total > self._max_upload_bytes:
            upload_state.too_large = True
            self._uploads.pop(req_id, None)
            self._inflight.discard(req_id)
            upload_state.mark_closed()
            task = self._tasks.pop(req_id, None)
            if task is not None and not task.done():
                task.cancel()
            await self._send_json_error(req_id, 413, "上传累计字节数超过 35 MiB 硬限制")
            return True

        upload_state.received_bytes = next_total
        if chunk_data:
            pushed = await self._put_upload_item(upload_state, chunk_data)
            if not pushed:
                return True

        if flags & CHUNK_FLAG_EOF:
            upload_state.eof_received = True
            self._uploads.pop(req_id, None)
            await self._put_upload_item(upload_state, None)

        return True

    async def handle_http_abort(self, msg: dict[str, Any]) -> None:
        """立即取消指定 req_id 的在途 ASGI 请求并释放关联上传队列。"""
        req_id = msg.get("req_id")
        if not isinstance(req_id, str) or not req_id:
            return
        self._inflight.discard(req_id)
        upload_state = self._uploads.pop(req_id, None)
        if upload_state is not None:
            upload_state.aborted = True
            upload_state.mark_closed()
        task = self._tasks.pop(req_id, None)
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def close(self) -> None:
        """关闭隧道会话，取消全部在途请求任务并释放内部 ASGI 客户端资源。"""
        self._closed = True
        self._inflight.clear()
        for state in list(self._uploads.values()):
            state.aborted = True
            state.mark_closed()
        self._uploads.clear()

        tasks = list(self._tasks.values())
        self._tasks.clear()
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

        if self._client is not None:
            await self._client.aclose()
            self._client = None


class ASGITunnelExecutor:
    """ASGI 进程内隧道工厂，为每条已接入通道创建相互隔离的 ChannelTunnelSession。"""

    def __init__(
        self,
        app: Any,
        *,
        auth_token_provider: Callable[[], str] | None = None,
        max_concurrent: int = MAX_CONCURRENT_REQUESTS,
        max_upload_bytes: int = MAX_TUNNEL_UPLOAD_BYTES,
    ) -> None:
        self._app = app
        self._auth_token_provider = auth_token_provider
        self._max_concurrent = max_concurrent
        self._max_upload_bytes = max_upload_bytes

    def create_session(
        self,
        channel: OutboundChannel,
        *,
        authenticated: bool = True,
    ) -> ChannelTunnelSession:
        """为指定客户端通道创建独立的 HTTP-over-WS 隧道会话实例。"""
        return ChannelTunnelSession(
            self._app,
            channel,
            authenticated=authenticated,
            auth_token_provider=self._auth_token_provider,
            max_concurrent=self._max_concurrent,
            max_upload_bytes=self._max_upload_bytes,
        )
