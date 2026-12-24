"""Traveler-relay / paseo-relay v2 E2EE 中转通道与适配器完整生命周期实现。"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any, Literal, Protocol, runtime_checkable
from urllib.parse import urlencode

import websockets
from pydantic import BaseModel, Field
from websockets.exceptions import ConnectionClosed

if TYPE_CHECKING:
    from app.transport.noise_nk import ProtectedCodec
    from app.transport.relay_identity import RelayIdentityStore, RelayRuntimeConfig

logger = logging.getLogger(__name__)

TransportKind = Literal["direct_ws", "relay_e2ee"]
RelaySecurityMode = Literal["legacy_nacl", "protected_noise_nk"]
RelayConnectionStatus = Literal["disabled", "connecting", "connected", "reconnecting", "error"]

# 与 paseo-relay v2 数据通道帧上限对齐（32 MiB - 14 bytes）
DEFAULT_RELAY_MAX_FRAME_BYTES = 32 * 1024 * 1024 - 14
# 控制通道入站帧上限（64 KiB）
DEFAULT_CONTROL_MAX_FRAME_BYTES = 64 * 1024
# Data WS 握手超时时间（15 秒）
DEFAULT_HANDSHAKE_TIMEOUT_SECONDS = 15.0
# 默认单通道出站背压队列大小（公网 Relay 高频流式吐字抗抖动水位，兼顾有界防 OOM）
DEFAULT_RELAY_OUTBOUND_QUEUE_SIZE = 1024
# 流式二进制下载在途分块窗口上限（8 * 256 KiB = 2 MiB），防多图并发塞爆队列及阻塞实时文本流
DEFAULT_STREAM_OUTBOUND_WINDOW = 8
# 流式下载单块等待排空超时时间（30 秒），仅真阻塞超时才按慢消费者断开
DEFAULT_STREAM_SEND_TIMEOUT_SECONDS = 30.0


@runtime_checkable
class OutboundChannel(Protocol):
    """仅出站客户端通道协议，用于向后兼容只实现发送接口的既有测试 Mock。"""

    channel_id: str
    transport_kind: TransportKind
    max_frame_bytes: int

    async def send_json(self, payload: dict[str, Any]) -> None:
        """向客户端发送一条 JSON 文本消息。"""
        ...

    async def send_bytes(self, data: bytes) -> None:
        """向客户端发送一条二进制帧。"""
        ...

    async def close(self, code: int = 1000, reason: str = "") -> None:
        """优雅关闭通道。"""
        ...

    def is_open(self) -> bool:
        """返回当前通道是否仍处于可写打开状态。"""
        ...


@runtime_checkable
class ClientChannel(OutboundChannel, Protocol):
    """直连 WebSocket 与 Relay 解密通道的统一双向抽象，彻底隔离业务与传输层。"""

    async def receive_json(self) -> dict[str, Any]:
        """从客户端接收一条入站 JSON 文本消息。"""
        ...


class RelayConfig(BaseModel):
    """对接 Traveler-relay / paseo-relay 的运行配置模型（默认禁用）。"""

    enabled: bool = Field(default=False, description="是否启用 paseo-relay 公网 E2EE 中转")
    endpoint: str = Field(default="", description="Relay 服务地址（如 relay.example.com:443）")
    use_tls: bool = Field(default=True, description="是否使用 wss:// 加密连接")
    server_id: str = Field(default="", description="当前守护进程在 Relay 注册的唯一 serverId")
    protocol_version: Literal["1", "2"] = Field(default="2", description="paseo-relay 协议版本")
    require_protected_mode: bool = Field(
        default=True,
        description="是否强制要求 Noise_NK protected 模式，禁止降级至无防重放 legacy NaCl Box",
    )
    auth_secret: str = Field(
        default="",
        description="连接私有 Traveler-relay 时的可选接入密钥",
    )


class SecureChannelCodec(Protocol):
    """面向 E2EE 通道的加解密编解码协议（兼容 legacy NaCl Box 与 protected Noise_NK）。"""

    mode: RelaySecurityMode

    def encrypt(self, data: str | bytes) -> tuple[bool, str | bytes]:
        """加密业务帧，返回 (is_binary_frame, wire_payload)。"""
        ...

    def decrypt(self, is_binary: bool, data: str | bytes) -> str | bytes:
        """解密来自 Relay 的线缆帧，返回原始文本或二进制载荷。"""
        ...


def _extract_ws_close_info(exc: BaseException) -> tuple[int | None, str]:
    """安全提取 websockets 关闭异常中的关闭码与原因文本。"""
    rcvd = getattr(exc, "rcvd", None)
    if rcvd is not None:
        return getattr(rcvd, "code", None), str(getattr(rcvd, "reason", "") or "")
    sent = getattr(exc, "sent", None)
    if sent is not None:
        return getattr(sent, "code", None), str(getattr(sent, "reason", "") or "")
    if isinstance(exc, ConnectionClosed):
        # 底层连接异常中断且无 Close 帧时遵循 RFC 6455 映射为 1006，避免触发 websockets 13+ 弃用属性告警
        return 1006, ""
    code = getattr(exc, "code", None)
    reason = getattr(exc, "reason", "")
    return (int(code) if isinstance(code, int) else None), str(reason or "")


def _is_non_retry_rejection_error(exc: BaseException) -> bool:
    """判断连接失败是否属于鉴权/策略拒绝类错误，便于将实时状态标记为 error。"""
    if isinstance(exc, ConnectionClosed):
        code, _ = _extract_ws_close_info(exc)
        return code in (1002, 1003, 1008, 1009)
    response = getattr(exc, "response", None)
    status_code = getattr(response, "status_code", None)
    if isinstance(status_code, int) and status_code in (400, 401, 403, 404):
        return True
    return False


class EncryptedRelayChannel:
    """封装已建立 E2EE 握手的 Relay Data WS，提供有界背压写队列与受保护分块加解密。"""

    def __init__(
        self,
        websocket: Any,
        codec: ProtectedCodec | SecureChannelCodec,
        *,
        channel_id: str,
        hello_text: str = "",
        ready_text: str = "",
        queue_size: int = DEFAULT_RELAY_OUTBOUND_QUEUE_SIZE,
        max_frame_bytes: int = DEFAULT_RELAY_MAX_FRAME_BYTES,
    ) -> None:
        self._ws = websocket
        self.codec = codec
        self.channel_id = channel_id
        self.transport_kind: TransportKind = "relay_e2ee"
        self.max_frame_bytes = max_frame_bytes
        self._hello_text = hello_text
        self._ready_text = ready_text
        self._queue: asyncio.Queue[tuple[Literal["text", "bytes", "raw_text"], Any, bool] | None] = (
            asyncio.Queue(maxsize=queue_size)
        )
        stream_window = min(DEFAULT_STREAM_OUTBOUND_WINDOW, max(1, queue_size // 2))
        self._stream_sem = asyncio.Semaphore(stream_window)
        self._closed_event = asyncio.Event()
        self._open = True
        self._close_started = False
        self._codec_cleared = False
        self._writer_task: asyncio.Task[None] | None = None
        self._close_task: asyncio.Task[None] | None = None

    def _mark_closed(self) -> None:
        """标记通道不可写并立即唤醒所有等待流式背压窗口的发送协程。"""
        self._open = False
        self._closed_event.set()

    def _clear_codec(self) -> None:
        """幂等擦除会话加解密器中的内存密钥材料。"""
        if self._codec_cleared:
            return
        self._codec_cleared = True
        clear_fn = getattr(self.codec, "clear", None)
        if callable(clear_fn):
            try:
                clear_fn()
            except Exception:
                pass

    def start_writer(self) -> None:
        """启动单连接专属串行加密出站写协程，确保发送 Nonce 严格单调有序。"""
        if self._writer_task is None:
            self._writer_task = asyncio.create_task(
                self._writer_loop(),
                name=f"relay-writer-{self.channel_id}",
            )

    async def _writer_loop(self) -> None:
        from app.transport.noise_nk import DAEMON_RECORD_FAILURE_CLOSE_CODE

        try:
            while True:
                item = await self._queue.get()
                if item is None:
                    break
                kind, payload, release_sem = item
                try:
                    if kind == "raw_text":
                        await self._ws.send(payload)
                        continue
                    try:
                        _is_binary, wire_payload = self.codec.encrypt(payload)
                    except Exception as exc:
                        logger.warning("Relay 通道 %s 出站加密失败，关闭通道: %s", self.channel_id, exc)
                        self._mark_closed()
                        self._clear_codec()
                        try:
                            await self._ws.close(
                                code=DAEMON_RECORD_FAILURE_CLOSE_CODE,
                                reason="E2EE encrypt failure",
                            )
                        except Exception:
                            pass
                        return
                    await self._ws.send(wire_payload)
                finally:
                    if release_sem:
                        self._stream_sem.release()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("Relay 通道 %s 写循环退出: %s", self.channel_id, exc)
            self._mark_closed()

    def _on_close_task_done(self, task: asyncio.Task[None]) -> None:
        """回收后台关闭任务异常状态，避免未检索告警。"""
        if task.cancelled():
            return
        exc = task.exception()
        if exc is not None:
            logger.debug("Relay 通道 %s 后台关闭任务异常: %s", self.channel_id, exc)

    def _schedule_slow_consumer_close(self) -> None:
        """出站队列满载或流排空超时时立即摘除可写态并在后台以 1013 异步断开慢消费者。"""
        self._mark_closed()
        if self._close_task is None or self._close_task.done():
            task = asyncio.create_task(
                self.close(code=1013, reason="Slow consumer"),
                name=f"relay-close-{self.channel_id}",
            )
            self._close_task = task
            task.add_done_callback(self._on_close_task_done)

    def _enqueue_outbound(self, kind: Literal["text", "bytes", "raw_text"], payload: Any) -> None:
        if not self._open:
            return
        if self._writer_task is None:
            self.start_writer()
        try:
            self._queue.put_nowait((kind, payload, False))
        except asyncio.QueueFull:
            logger.warning("Relay 通道 %s 出站队列满载，后台异步关闭慢消费者连接", self.channel_id)
            self._schedule_slow_consumer_close()

    def is_open(self) -> bool:
        """返回当前加密通道是否仍处于可写打开状态。"""
        return self._open

    async def send_json(self, payload: dict[str, Any]) -> None:
        """序列化 JSON 并经由串行加密写队列发出。"""
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        self._enqueue_outbound("text", text)

    async def send_bytes(self, data: bytes) -> None:
        """将原始二进制载荷投递至串行加密写队列发出。"""
        self._enqueue_outbound("bytes", bytes(data))

    async def send_stream_bytes(
        self,
        data: bytes,
        *,
        timeout: float = DEFAULT_STREAM_SEND_TIMEOUT_SECONDS,
    ) -> None:
        """带在途窗口水位控制与超时保护的流式二进制发送（防多图并发误触发 1013 与队头阻塞）。"""
        if not self._open:
            raise EOFError("Relay data channel closed")
        if self._writer_task is None:
            self.start_writer()

        loop = asyncio.get_running_loop()
        deadline = loop.time() + max(0.05, float(timeout))

        if not self._stream_sem.locked():
            await self._stream_sem.acquire()
        else:
            remaining = deadline - loop.time()
            if remaining <= 0:
                self._schedule_slow_consumer_close()
                raise TimeoutError("Relay stream backpressure timeout")
            acq_task = asyncio.create_task(self._stream_sem.acquire())
            close_wait_task = asyncio.create_task(self._closed_event.wait())
            try:
                done, pending = await asyncio.wait(
                    (acq_task, close_wait_task),
                    timeout=remaining,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for p in pending:
                    p.cancel()
                if pending:
                    await asyncio.gather(*pending, return_exceptions=True)

                if acq_task in done and not acq_task.cancelled() and acq_task.exception() is None:
                    pass
                elif close_wait_task in done or not self._open:
                    raise EOFError("Relay data channel closed")
                else:
                    self._schedule_slow_consumer_close()
                    raise TimeoutError("Relay stream backpressure timeout")
            except asyncio.CancelledError:
                acq_task.cancel()
                close_wait_task.cancel()
                await asyncio.gather(acq_task, close_wait_task, return_exceptions=True)
                if acq_task.done() and not acq_task.cancelled() and acq_task.exception() is None:
                    self._stream_sem.release()
                raise

        if not self._open:
            self._stream_sem.release()
            raise EOFError("Relay data channel closed")

        item: tuple[Literal["text", "bytes", "raw_text"], Any, bool] = ("bytes", bytes(data), True)
        try:
            self._queue.put_nowait(item)
        except asyncio.QueueFull:
            remaining = deadline - loop.time()
            if remaining <= 0:
                self._stream_sem.release()
                self._schedule_slow_consumer_close()
                raise TimeoutError("Relay outbound queue full timeout") from None
            try:
                await asyncio.wait_for(self._queue.put(item), timeout=remaining)
            except TimeoutError as exc:
                self._stream_sem.release()
                self._schedule_slow_consumer_close()
                raise TimeoutError("Relay outbound queue full timeout") from exc
            except BaseException:
                self._stream_sem.release()
                raise

    async def receive_frame(self) -> tuple[Literal["text", "binary"], str | bytes]:
        """接收并解密单条业务帧，兼容幂等重发 e2ee_ready 与防篡改强关闭。"""
        from app.transport.noise_nk import (
            DAEMON_RECORD_FAILURE_CLOSE_CODE,
            REHANDSHAKE_MISMATCH_CLOSE_REASON,
            REHANDSHAKE_REJECTION_CODE,
        )

        while self._open:
            try:
                raw = await self._ws.recv()
            except (ConnectionClosed, EOFError, StopAsyncIteration) as exc:
                self._mark_closed()
                self._clear_codec()
                raise EOFError("Relay data channel closed") from exc
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._mark_closed()
                self._clear_codec()
                raise EOFError(f"Relay data channel recv error: {exc}") from exc

            if isinstance(raw, str):
                # 检查是否为客户端在未收到 e2ee_ready 前的握手重试文本帧
                parsed: Any = None
                if raw.lstrip().startswith("{"):
                    try:
                        parsed = json.loads(raw)
                    except ValueError:
                        parsed = None
                if isinstance(parsed, dict):
                    msg_type = parsed.get("type")
                    if msg_type == "e2ee_hello":
                        if self._hello_text and raw == self._hello_text and self._ready_text:
                            self._enqueue_outbound("raw_text", self._ready_text)
                            continue
                        logger.warning(
                            "Relay 通道 %s 收到不一致的 e2ee_hello 重握手请求，立即断开",
                            self.channel_id,
                        )
                        await self.close(
                            code=REHANDSHAKE_REJECTION_CODE,
                            reason=REHANDSHAKE_MISMATCH_CLOSE_REASON,
                        )
                        raise EOFError(REHANDSHAKE_MISMATCH_CLOSE_REASON)
                    if msg_type == "e2ee_ready":
                        continue

                # 非握手文本帧交由解密器处理，若不合法立即以 1011 关闭并擦除密钥
                try:
                    plaintext = self.codec.decrypt(False, raw)
                except Exception as exc:
                    logger.warning("Relay 通道 %s 文本密文帧校验失败: %s", self.channel_id, exc)
                    await self.close(
                        code=DAEMON_RECORD_FAILURE_CLOSE_CODE,
                        reason=str(exc)[:120] or "E2EE record failure",
                    )
                    raise EOFError(f"E2EE decrypt failed: {exc}") from exc
                if isinstance(plaintext, str):
                    return ("text", plaintext)
                return ("binary", bytes(plaintext))

            if isinstance(raw, (bytes, bytearray, memoryview)):
                try:
                    plaintext = self.codec.decrypt(True, bytes(raw))
                except Exception as exc:
                    logger.warning("Relay 通道 %s 二进制密文帧校验失败: %s", self.channel_id, exc)
                    await self.close(
                        code=DAEMON_RECORD_FAILURE_CLOSE_CODE,
                        reason=str(exc)[:120] or "E2EE record failure",
                    )
                    raise EOFError(f"E2EE decrypt failed: {exc}") from exc
                if isinstance(plaintext, str):
                    return ("text", plaintext)
                return ("binary", bytes(plaintext))

        raise EOFError("Relay data channel closed")

    async def receive_json(self) -> dict[str, Any]:
        """向后兼容 ClientChannel 协议：持续读取直到获取一条文本 JSON 对象。"""
        while True:
            frame_kind, payload = await self.receive_frame()
            if frame_kind != "text":
                continue
            try:
                parsed = json.loads(str(payload))
            except ValueError:
                continue
            return parsed if isinstance(parsed, dict) else {}

    async def close(self, code: int = 1000, reason: str = "") -> None:
        """优雅关闭底层 Data WS，结束写协程并擦除会话密钥（幂等防重入）。"""
        self._mark_closed()
        if self._close_started:
            close_task = self._close_task
            if close_task is not None and not close_task.done() and close_task is not asyncio.current_task():
                try:
                    await asyncio.wait_for(asyncio.shield(close_task), timeout=2.5)
                except Exception:
                    pass
            self._clear_codec()
            return
        self._close_started = True

        try:
            writer = self._writer_task
            if writer is not None and not writer.done():
                # 加密损坏或慢消费者直接取消写任务，避免继续使用损坏密钥或阻塞排空
                if code in (1011, 1013):
                    writer.cancel()
                    await asyncio.gather(writer, return_exceptions=True)
                else:
                    cancelled_writer = False
                    try:
                        self._queue.put_nowait(None)
                    except asyncio.QueueFull:
                        writer.cancel()
                        cancelled_writer = True
                    if cancelled_writer:
                        await asyncio.gather(writer, return_exceptions=True)
                    else:
                        try:
                            await asyncio.wait_for(asyncio.shield(writer), timeout=2.0)
                        except (TimeoutError, Exception):
                            writer.cancel()
                            await asyncio.gather(writer, return_exceptions=True)
            try:
                await self._ws.close(code=code, reason=reason)
            except Exception:
                pass
        finally:
            self._clear_codec()


def _coerce_relay_config(config: RelayConfig | RelayRuntimeConfig | None) -> RelayRuntimeConfig:
    """将 RelayConfig 或 RelayRuntimeConfig 统一规整为 RelayRuntimeConfig。"""
    from app.transport.relay_identity import RelayRuntimeConfig

    if config is None:
        return RelayRuntimeConfig()
    if isinstance(config, RelayRuntimeConfig):
        return config.model_copy(deep=True)
    return RelayRuntimeConfig(
        enabled=bool(config.enabled),
        endpoint=str(config.endpoint or ""),
        use_tls=bool(config.use_tls),
        server_id=str(config.server_id or ""),
        protocol_version=config.protocol_version,
        require_protected_mode=bool(config.require_protected_mode),
        auth_secret=str(getattr(config, "auth_secret", "") or ""),
    )


class RelayAdapter:
    """Traveler-relay v2 双通道生命周期管理器（Control WS 保活重连 + 并发 Data WS 池）。"""

    def __init__(
        self,
        config: RelayConfig | RelayRuntimeConfig | None = None,
        *,
        identity_store: RelayIdentityStore | None = None,
        ws_manager: Any | None = None,
        ws_connect: Callable[..., Any] | None = None,
        handshake_timeout_seconds: float = DEFAULT_HANDSHAKE_TIMEOUT_SECONDS,
        control_ping_interval_seconds: float = 20.0,
        initial_backoff_seconds: float = 1.0,
        max_backoff_seconds: float = 30.0,
    ) -> None:
        self._config = _coerce_relay_config(config)
        self.identity_store = identity_store
        self.ws_manager = ws_manager
        self._ws_connect = ws_connect or websockets.connect
        self._handshake_timeout_seconds = max(0.1, float(handshake_timeout_seconds))
        self._control_ping_interval_seconds = max(0.5, float(control_ping_interval_seconds))
        self._initial_backoff_seconds = max(0.05, float(initial_backoff_seconds))
        self._max_backoff_seconds = max(self._initial_backoff_seconds, float(max_backoff_seconds))

        self._running = False
        self._status: RelayConnectionStatus = "disabled"
        self._last_error: str | None = None
        self._on_client_channel: Callable[[ClientChannel], Awaitable[None]] | None = None

        self._lifecycle_lock = asyncio.Lock()
        self._stop_event: asyncio.Event = asyncio.Event()
        self._control_task: asyncio.Task[None] | None = None
        self._control_ws: Any | None = None
        self._data_tasks: dict[str, asyncio.Task[None]] = {}
        self._data_channels: dict[str, EncryptedRelayChannel] = {}
        self._data_raw_ws: dict[str, Any] = {}

    @property
    def config(self) -> RelayRuntimeConfig:
        """返回当前生效的 Relay 运行时配置。"""
        return self._config

    @config.setter
    def config(self, value: RelayConfig | RelayRuntimeConfig) -> None:
        self._config = _coerce_relay_config(value)

    @property
    def is_running(self) -> bool:
        """返回适配器是否处于运行中。"""
        return self._running

    @property
    def status(self) -> RelayConnectionStatus:
        """返回当前 Control WS 实时连接状态。"""
        return self._status

    @property
    def last_error(self) -> str | None:
        """返回最近一次连接或协议异常诊断信息。"""
        return self._last_error

    @property
    def active_data_channels_count(self) -> int:
        """返回当前处于打开状态的活跃 Relay Data WS 通道数。"""
        return sum(1 for ch in self._data_channels.values() if ch.is_open())

    def _resolve_server_id(self) -> str:
        sid = (self._config.server_id or "").strip()
        if sid:
            return sid
        if self.identity_store is not None:
            return self.identity_store.get_identity().server_id
        return ""

    def _build_ws_url(self, *, connection_id: str | None = None) -> str:
        from app.transport.relay_identity import build_relay_ws_url

        base_url = build_relay_ws_url(self._config.endpoint, self._config.use_tls).rstrip("/")
        if not base_url.endswith("/ws"):
            base_url = f"{base_url}/ws"
        params: list[tuple[str, str]] = [
            ("role", "server"),
            ("v", str(self._config.protocol_version or "2")),
            ("serverId", self._resolve_server_id()),
        ]
        if connection_id:
            params.append(("connectionId", connection_id))
        return f"{base_url}?{urlencode(params)}"

    def _build_connect_kwargs(self, *, max_size: int) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "max_size": max_size,
            "open_timeout": 15.0,
            "ping_interval": 20.0,
            "ping_timeout": 30.0,
        }
        secret = (self._config.auth_secret or "").strip()
        if secret:
            kwargs["additional_headers"] = {"x-relay-secret": secret}
        return kwargs

    async def _connect_ws(self, url: str, *, max_size: int) -> Any:
        kwargs = self._build_connect_kwargs(max_size=max_size)
        return await self._ws_connect(url, **kwargs)

    async def start(
        self,
        on_client_channel: Callable[[ClientChannel], Awaitable[None]],
    ) -> None:
        """启动后台控制通道重连循环；未启用或 endpoint 为空时置 disabled 立即返回，绝不阻塞启动。"""
        async with self._lifecycle_lock:
            await self._start_locked(on_client_channel)

    async def _start_locked(
        self,
        on_client_channel: Callable[[ClientChannel], Awaitable[None]],
    ) -> None:
        self._on_client_channel = on_client_channel
        endpoint = (self._config.endpoint or "").strip()
        if not self._config.enabled or not endpoint:
            self._running = False
            self._status = "disabled"
            self._last_error = None
            return

        if self._control_task is not None and not self._control_task.done():
            self._running = True
            return

        self._stop_event = asyncio.Event()
        self._running = True
        self._status = "connecting"
        self._last_error = None
        self._control_task = asyncio.create_task(
            self._control_loop(),
            name=f"relay-control-{self._resolve_server_id() or 'daemon'}",
        )

    async def stop(self) -> None:
        """停止控制通道循环，关闭全部活跃 Data WS 并等待清理。"""
        async with self._lifecycle_lock:
            await self._stop_locked(reason="Relay stopped")

    async def _stop_locked(self, *, reason: str = "Relay stopped", close_code: int = 1000) -> None:
        self._stop_event.set()
        self._running = False

        # 先关闭底层 Control WS 以尽快唤醒阻塞中的 recv()
        control_ws = self._control_ws
        self._control_ws = None
        if control_ws is not None:
            try:
                await control_ws.close(code=close_code, reason=reason)
            except Exception:
                pass

        control_task = self._control_task
        self._control_task = None
        if control_task is not None and not control_task.done():
            control_task.cancel()
            await asyncio.gather(control_task, return_exceptions=True)

        await self._close_all_data_channels(code=close_code, reason=reason)
        self._status = "disabled"

    async def _close_all_data_channels(self, *, code: int = 1008, reason: str = "Relay closed") -> int:
        """优雅关闭并清理全部活跃 Relay Data WS 与会话任务。"""
        channels = list(self._data_channels.values())
        raw_sockets = list(self._data_raw_ws.values())
        tasks = list(self._data_tasks.values())

        self._data_channels.clear()
        self._data_raw_ws.clear()
        self._data_tasks.clear()

        closed_count = len(channels)
        if channels:
            await asyncio.gather(
                *(ch.close(code=code, reason=reason) for ch in channels),
                return_exceptions=True,
            )
        if raw_sockets:
            await asyncio.gather(
                *(ws.close(code=code, reason=reason) for ws in raw_sockets),
                return_exceptions=True,
            )
        if tasks:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

        # 同时通知 WSManager 清理已注册的 relay_e2ee 通道，避免僵尸在线连接残留
        close_relay_fn = getattr(self.ws_manager, "close_relay_channels", None)
        if callable(close_relay_fn):
            try:
                ws_closed = await close_relay_fn(code=code, reason=reason)
                closed_count = max(closed_count, int(ws_closed or 0))
            except Exception:
                pass
        return closed_count

    async def kick_all_clients(self, reason: str = "Identity rotated") -> int:
        """主动踢下线所有当前活跃的 Relay 数据通道客户端。"""
        return await self._close_all_data_channels(code=1008, reason=reason)

    async def reconfigure(self, new_config: RelayConfig | RelayRuntimeConfig) -> None:
        """热更新配置：停止旧连接与活跃 Relay 会话，再按新配置启动或保持禁用。"""
        async with self._lifecycle_lock:
            callback = self._on_client_channel
            await self._stop_locked(reason="Relay reconfigured", close_code=1000)
            self._config = _coerce_relay_config(new_config)
            self._last_error = None
            if callback is not None:
                await self._start_locked(callback)
            else:
                self._status = "disabled"

    async def rotate_and_reconnect(
        self,
        new_config: RelayConfig | RelayRuntimeConfig | None = None,
        *,
        reason: str = "Identity rotated",
    ) -> None:
        """轮换身份后强制踢下线全部旧客户端并按新身份重连控制通道。"""
        async with self._lifecycle_lock:
            callback = self._on_client_channel
            await self._stop_locked(reason=reason, close_code=1008)
            if new_config is not None:
                self._config = _coerce_relay_config(new_config)
            self._last_error = None
            if callback is not None:
                await self._start_locked(callback)
            else:
                self._status = "disabled"

    async def _control_ping_loop(self, ws: Any) -> None:
        """定期向 Control WS 发送应用层 JSON ping，保持连接活性。"""
        ping_payload = json.dumps({"type": "ping"})
        try:
            while not self._stop_event.is_set():
                try:
                    await asyncio.wait_for(
                        self._stop_event.wait(),
                        timeout=self._control_ping_interval_seconds,
                    )
                    return
                except TimeoutError:
                    pass
                await ws.send(ping_payload)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("Relay Control WS 心跳发送结束: %s", exc)

    async def _control_loop(self) -> None:
        """Control WS 主循环：处理 sync / connected / disconnected / pong 并按指数退避自动重连。"""
        backoff = self._initial_backoff_seconds
        has_connected_once = False

        while not self._stop_event.is_set():
            server_id = self._resolve_server_id()
            if not server_id:
                self._status = "error"
                self._last_error = "缺少有效的 Relay serverId"
                logger.error("Relay Control WS 启动失败：缺少有效 serverId")
                return

            try:
                control_url = self._build_ws_url()
            except Exception as exc:
                self._status = "error"
                self._last_error = f"Relay 地址配置无效: {exc}"
                logger.warning("Relay Control WS 地址构造失败: %s", exc)
                return

            self._status = "reconnecting" if has_connected_once else "connecting"
            ws: Any | None = None
            ping_task: asyncio.Task[None] | None = None

            try:
                ws = await self._connect_ws(control_url, max_size=DEFAULT_CONTROL_MAX_FRAME_BYTES)
                self._control_ws = ws
                self._status = "connected"
                self._last_error = None
                has_connected_once = True
                backoff = self._initial_backoff_seconds
                logger.info("Relay Control WS 已就绪 (serverId=%s)", server_id)

                ping_task = asyncio.create_task(
                    self._control_ping_loop(ws),
                    name=f"relay-control-ping-{server_id}",
                )

                while not self._stop_event.is_set():
                    raw = await ws.recv()
                    if not isinstance(raw, str):
                        continue
                    try:
                        msg = json.loads(raw)
                    except ValueError:
                        logger.debug("忽略无法解析的 Control WS 帧")
                        continue
                    if not isinstance(msg, dict):
                        continue
                    await self._handle_control_message(msg)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                if self._stop_event.is_set():
                    break
                if isinstance(exc, ConnectionClosed):
                    code, reason = _extract_ws_close_info(exc)
                    detail = f"Relay 控制通道断开 ({code}): {reason}" if reason else f"Relay 控制通道断开 ({code})"
                else:
                    detail = f"Relay 控制通道连接失败: {exc}"
                self._last_error = detail
                if _is_non_retry_rejection_error(exc) or not has_connected_once:
                    self._status = "error"
                else:
                    self._status = "reconnecting"
                logger.warning("%s，将于 %.1fs 后重试", detail, backoff)
            finally:
                if ping_task is not None and not ping_task.done():
                    ping_task.cancel()
                    await asyncio.gather(ping_task, return_exceptions=True)
                if self._control_ws is ws:
                    self._control_ws = None
                if ws is not None:
                    try:
                        await ws.close()
                    except Exception:
                        pass

            if self._stop_event.is_set():
                break

            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
                break
            except TimeoutError:
                backoff = min(backoff * 2.0, self._max_backoff_seconds)

    async def _handle_control_message(self, msg: dict[str, Any]) -> None:
        """分发来自 Relay 节点的 v2 控制指令（sync / connected / disconnected / pong）。"""
        mtype = msg.get("type")
        if mtype == "pong":
            return
        if mtype == "sync":
            raw_ids = msg.get("connectionIds")
            if isinstance(raw_ids, list):
                for item in raw_ids:
                    if isinstance(item, str) and item.strip():
                        self._spawn_data_channel(item.strip())
            return
        if mtype == "connected":
            conn_id = msg.get("connectionId")
            if isinstance(conn_id, str) and conn_id.strip():
                self._spawn_data_channel(conn_id.strip())
            return
        if mtype == "disconnected":
            conn_id = msg.get("connectionId")
            if isinstance(conn_id, str) and conn_id.strip():
                await self._cancel_data_channel(conn_id.strip(), code=1001, reason="Client disconnected")

    def _spawn_data_channel(self, conn_id: str) -> None:
        """为新客户端 connectionId 并发拉起独立 Data WS 与 E2EE 会话任务。"""
        existing = self._data_tasks.get(conn_id)
        if existing is not None and not existing.done():
            return
        task = asyncio.create_task(
            self._run_data_channel(conn_id),
            name=f"relay-data-{conn_id}",
        )
        self._data_tasks[conn_id] = task

    async def _cancel_data_channel(self, conn_id: str, *, code: int = 1001, reason: str = "") -> None:
        """收到 disconnected 时优雅关闭并回收对应 connectionId 的 Data WS 任务。"""
        channel = self._data_channels.pop(conn_id, None)
        raw_ws = self._data_raw_ws.pop(conn_id, None)
        task = self._data_tasks.pop(conn_id, None)

        if channel is not None:
            try:
                await channel.close(code=code, reason=reason)
            except Exception:
                pass
        elif raw_ws is not None:
            try:
                await raw_ws.close(code=code, reason=reason)
            except Exception:
                pass

        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def _run_data_channel(self, conn_id: str) -> None:
        """建立单客户端 Data WS、执行 15s 限时 Noise_NK 握手并移交业务会话处理器。"""
        from app.transport.noise_nk import (
            NoiseProtocolError,
            SecureChannelRejectedError,
            accept_daemon_handshake,
        )

        ws: Any | None = None
        channel: EncryptedRelayChannel | None = None
        try:
            if self.identity_store is None:
                logger.error("Relay Data WS (%s) 无法握手：未注入 RelayIdentityStore", conn_id)
                return

            data_url = self._build_ws_url(connection_id=conn_id)
            ws = await self._connect_ws(data_url, max_size=DEFAULT_RELAY_MAX_FRAME_BYTES)
            self._data_raw_ws[conn_id] = ws

            # 15 秒超时内等待首个 e2ee_hello 文本帧
            try:
                first_frame = await asyncio.wait_for(
                    ws.recv(),
                    timeout=self._handshake_timeout_seconds,
                )
            except TimeoutError:
                logger.warning("Relay Data WS (%s) 等待 e2ee_hello 超时，关闭连接", conn_id)
                await ws.close(code=1008, reason="Handshake timeout")
                return

            if not isinstance(first_frame, str):
                logger.warning("Relay Data WS (%s) 握手首帧不是文本帧，拒绝连接", conn_id)
                await ws.close(code=1008, reason="Invalid handshake frame")
                return

            daemon_private_key = self.identity_store.get_private_key_bytes()
            try:
                handshake = accept_daemon_handshake(
                    first_frame,
                    daemon_private_key,
                    require_protected_mode=self._config.require_protected_mode,
                )
            except SecureChannelRejectedError as exc:
                logger.warning(
                    "Relay Data WS (%s) 安全握手被策略拒绝 (%s): %s",
                    conn_id,
                    exc.close_code,
                    exc.close_reason,
                )
                await ws.close(code=exc.close_code, reason=exc.close_reason)
                return
            except NoiseProtocolError as exc:
                logger.warning("Relay Data WS (%s) Noise_NK 握手失败: %s", conn_id, exc)
                await ws.close(code=1008, reason="E2EE handshake failed")
                return

            # 握手校验通过后发出 e2ee_ready 明文文本帧
            await ws.send(handshake.ready_text)

            channel = EncryptedRelayChannel(
                ws,
                handshake.codec,
                channel_id=f"relay:{conn_id}",
                hello_text=handshake.hello_text,
                ready_text=handshake.ready_text,
            )
            self._data_raw_ws.pop(conn_id, None)
            self._data_channels[conn_id] = channel

            callback = self._on_client_channel
            if callback is not None:
                await callback(channel)
        except asyncio.CancelledError:
            raise
        except (ConnectionClosed, EOFError):
            pass
        except Exception as exc:
            logger.debug("Relay Data WS (%s) 运行异常退出: %s", conn_id, exc)
        finally:
            self._data_channels.pop(conn_id, None)
            self._data_raw_ws.pop(conn_id, None)
            current = asyncio.current_task()
            if self._data_tasks.get(conn_id) is current:
                self._data_tasks.pop(conn_id, None)
            if channel is not None:
                try:
                    await channel.close()
                except Exception:
                    pass
            elif ws is not None:
                try:
                    await ws.close()
                except Exception:
                    pass
