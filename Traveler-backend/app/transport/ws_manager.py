"""WebSocket 多端广播管理器、慢消费者背压队列、统一会话分发器与在线活跃度追踪。"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

from fastapi import WebSocket, WebSocketDisconnect

from app.db.models import SyncEventRecord, new_uuid7, now_ts
from app.db.repositories import Repository
from app.transport.relay_adapter import ClientChannel, OutboundChannel, TransportKind

if TYPE_CHECKING:
    from app.transport.asgi_tunnel import ASGITunnelExecutor

logger = logging.getLogger(__name__)

# 默认单连接最大出站排队帧数，防止弱网慢消费者拖垮全局广播
DEFAULT_OUTBOUND_QUEUE_SIZE = 256
# 流式二进制下载在途分块窗口上限（8 * 256 KiB = 2 MiB）
DEFAULT_STREAM_OUTBOUND_WINDOW = 8
DEFAULT_STREAM_SEND_TIMEOUT_SECONDS = 30.0


class FastAPIWebSocketChannel:
    """将 FastAPI WebSocket 包装为带独立写协程与有界队列的双向 ClientChannel 实现。"""

    def __init__(
        self,
        websocket: WebSocket,
        *,
        channel_id: str | None = None,
        queue_size: int = DEFAULT_OUTBOUND_QUEUE_SIZE,
        max_frame_bytes: int = 16 * 1024 * 1024,
    ) -> None:
        self.websocket = websocket
        self.channel_id = channel_id or new_uuid7()
        self.transport_kind: TransportKind = "direct_ws"
        self.max_frame_bytes = max_frame_bytes
        self._queue: asyncio.Queue[tuple[str, Any, bool] | None] = asyncio.Queue(maxsize=queue_size)
        stream_window = min(DEFAULT_STREAM_OUTBOUND_WINDOW, max(1, queue_size // 2))
        self._stream_sem = asyncio.Semaphore(stream_window)
        self._closed_event = asyncio.Event()
        self._open = True
        self._close_started = False
        self._writer_task: asyncio.Task[None] | None = None
        self._close_task: asyncio.Task[None] | None = None

    def _mark_closed(self) -> None:
        """标记通道不可写并立即唤醒所有等待流式背压窗口的发送协程。"""
        self._open = False
        self._closed_event.set()

    def start_writer(self) -> None:
        """启动单连接专属出站写协程。"""
        if self._writer_task is None:
            self._writer_task = asyncio.create_task(self._writer_loop(), name=f"ws-writer-{self.channel_id}")

    async def _writer_loop(self) -> None:
        try:
            while True:
                item = await self._queue.get()
                if item is None:
                    break
                kind, payload, release_sem = item
                try:
                    if kind == "json":
                        await self.websocket.send_json(payload)
                    elif kind == "bytes":
                        await self.websocket.send_bytes(payload)
                finally:
                    if release_sem:
                        self._stream_sem.release()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("WebSocket 通道 %s 写循环退出: %s", self.channel_id, exc)
            self._mark_closed()

    def _on_close_task_done(self, task: asyncio.Task[None]) -> None:
        """回收后台关闭任务状态，避免未检索异常告警。"""
        if task.cancelled():
            return
        exc = task.exception()
        if exc is not None:
            logger.debug("WebSocket 通道 %s 后台关闭任务异常: %s", self.channel_id, exc)

    def _schedule_slow_consumer_close(self) -> None:
        """在出站队列满载或流排空超时时立即摘除可写状态并在后台异步关闭，避免阻塞同批广播。"""
        self._mark_closed()
        if self._close_task is None or self._close_task.done():
            task = asyncio.create_task(
                self.close(code=1013, reason="Slow consumer"),
                name=f"ws-close-{self.channel_id}",
            )
            self._close_task = task
            task.add_done_callback(self._on_close_task_done)

    def is_open(self) -> bool:
        """判断通道是否仍然存活。"""
        return self._open

    async def receive_frame(self) -> tuple[Literal["text", "binary"], str | bytes]:
        """从底层 FastAPI WebSocket 接收文本或二进制帧，断连时抛出 WebSocketDisconnect。"""
        message = await self.websocket.receive()
        msg_type = message.get("type")
        if msg_type == "websocket.disconnect":
            raise WebSocketDisconnect(code=int(message.get("code", 1000)))
        if msg_type != "websocket.receive":
            raise WebSocketDisconnect(code=1000)
        text = message.get("text")
        if text is not None:
            return ("text", text)
        raw_bytes = message.get("bytes")
        if raw_bytes is not None:
            return ("binary", raw_bytes)
        return ("text", "")

    async def receive_json(self) -> dict[str, Any]:
        """从底层 WebSocket 接收一条入站 JSON 消息。"""
        data = await self.websocket.receive_json()
        return data if isinstance(data, dict) else {}

    async def send_json(self, payload: dict[str, Any]) -> None:
        """非阻塞投递 JSON 帧至出站队列；队列溢出则立即标记关闭并交由后台异步断开慢端。"""
        if not self._open:
            return
        if self._writer_task is None:
            self.start_writer()
        try:
            self._queue.put_nowait(("json", payload, False))
        except asyncio.QueueFull:
            logger.warning("通道 %s 出站队列满载，后台异步关闭慢消费者连接", self.channel_id)
            self._schedule_slow_consumer_close()

    async def send_bytes(self, data: bytes) -> None:
        """非阻塞投递二进制帧至出站队列；队列溢出则立即标记关闭并交由后台异步断开慢端。"""
        if not self._open:
            return
        if self._writer_task is None:
            self.start_writer()
        try:
            self._queue.put_nowait(("bytes", data, False))
        except asyncio.QueueFull:
            logger.warning("通道 %s 出站队列满载，后台异步关闭慢消费者连接", self.channel_id)
            self._schedule_slow_consumer_close()

    async def send_stream_bytes(
        self,
        data: bytes,
        *,
        timeout: float = DEFAULT_STREAM_SEND_TIMEOUT_SECONDS,
    ) -> None:
        """带在途窗口水位控制与超时保护的流式二进制发送。"""
        if not self._open:
            raise EOFError("WebSocket channel closed")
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
                raise TimeoutError("WebSocket stream backpressure timeout")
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
                    raise EOFError("WebSocket channel closed")
                else:
                    self._schedule_slow_consumer_close()
                    raise TimeoutError("WebSocket stream backpressure timeout")
            except asyncio.CancelledError:
                acq_task.cancel()
                close_wait_task.cancel()
                await asyncio.gather(acq_task, close_wait_task, return_exceptions=True)
                if acq_task.done() and not acq_task.cancelled() and acq_task.exception() is None:
                    self._stream_sem.release()
                raise

        if not self._open:
            self._stream_sem.release()
            raise EOFError("WebSocket channel closed")

        item = ("bytes", bytes(data), True)
        try:
            self._queue.put_nowait(item)
        except asyncio.QueueFull:
            remaining = deadline - loop.time()
            if remaining <= 0:
                self._stream_sem.release()
                self._schedule_slow_consumer_close()
                raise TimeoutError("WebSocket outbound queue full timeout") from None
            try:
                await asyncio.wait_for(self._queue.put(item), timeout=remaining)
            except TimeoutError as exc:
                self._stream_sem.release()
                self._schedule_slow_consumer_close()
                raise TimeoutError("WebSocket outbound queue full timeout") from exc
            except BaseException:
                self._stream_sem.release()
                raise

    async def close(self, code: int = 1000, reason: str = "") -> None:
        """终止写循环并尝试优雅关闭底层 WebSocket（幂等防重入）。"""
        self._mark_closed()
        if self._close_started:
            close_task = self._close_task
            if close_task is not None and not close_task.done() and close_task is not asyncio.current_task():
                try:
                    await asyncio.wait_for(asyncio.shield(close_task), timeout=2.5)
                except Exception:
                    pass
            return
        self._close_started = True

        writer = self._writer_task
        if writer is not None and not writer.done():
            # 尽力推入哨兵，满队时直接取消写任务避免等待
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
            await self.websocket.close(code=code, reason=reason)
        except Exception:
            pass


@dataclass
class ClientPresence:
    """记录单个在线连接的活跃状态与当前浏览卡片（仅作空闲决策，不限制同步事件投递）。"""

    channel: OutboundChannel
    connected_at: float = field(default_factory=time.time)
    last_heartbeat_at: float = field(default_factory=time.time)
    active_card_id: str | None = None


class WSManager:
    """多端通道注册、并发瞬态事件广播与带纪元标识的持久化同步事件分发中心。"""

    def __init__(self) -> None:
        self._clients: dict[str, ClientPresence] = {}
        self._lock = asyncio.Lock()
        # 按底层数据库实例缓存 sync_epoch，减少高频事件广播时的重复读取
        self._sync_epoch_cache: dict[int, str] = {}

    async def register(self, channel: OutboundChannel) -> str:
        """注册一个新的在线客户端通道（直连 WS、未来 Relay 解密通道或仅出站测试通道）。"""
        async with self._lock:
            self._clients[channel.channel_id] = ClientPresence(channel=channel)
        return channel.channel_id

    async def unregister(self, channel_id: str) -> None:
        """注销已断开的客户端通道。"""
        async with self._lock:
            self._clients.pop(channel_id, None)

    async def update_presence(
        self,
        channel_id: str,
        *,
        active_card_id: str | None = None,
    ) -> None:
        """更新客户端心跳时间与当前正在查看的角色卡。"""
        async with self._lock:
            presence = self._clients.get(channel_id)
            if presence is not None:
                presence.last_heartbeat_at = time.time()
                if active_card_id is not None:
                    presence.active_card_id = active_card_id or None

    def active_connection_count(self) -> int:
        """返回当前在线连接数。"""
        return sum(1 for p in self._clients.values() if p.channel.is_open())

    def active_relay_connection_count(self) -> int:
        """返回当前通过 Relay E2EE 接入的在线连接数。"""
        return sum(
            1
            for p in self._clients.values()
            if p.channel.is_open() and p.channel.transport_kind == "relay_e2ee"
        )

    async def close_relay_channels(self, *, code: int = 1008, reason: str = "Identity rotated") -> int:
        """注销并并发关闭全部在线 Relay E2EE 通道，返回受影响的通道数量。"""
        async with self._lock:
            relay_presences = [
                p for p in self._clients.values() if p.channel.transport_kind == "relay_e2ee"
            ]
            for presence in relay_presences:
                self._clients.pop(presence.channel.channel_id, None)
        if relay_presences:
            await asyncio.gather(
                *(presence.channel.close(code=code, reason=reason) for presence in relay_presences),
                return_exceptions=True,
            )
        return len(relay_presences)

    def is_card_actively_viewed(self, card_id: str, *, within_seconds: float = 120.0) -> bool:
        """判断当前是否有在线端近期正在查看指定角色卡（供空闲调度参考）。"""
        cutoff = time.time() - within_seconds
        return any(
            p.channel.is_open() and p.active_card_id == card_id and p.last_heartbeat_at >= cutoff
            for p in self._clients.values()
        )

    async def _resolve_sync_epoch(self, repo: Repository) -> str | None:
        """缓存获取当前数据库的同步纪元标识，兼容未实现该方法的测试替身。"""
        cache_key = id(getattr(repo, "db", repo))
        cached = self._sync_epoch_cache.get(cache_key)
        if cached:
            return cached
        epoch_fn = getattr(repo, "get_or_create_sync_epoch", None)
        if not callable(epoch_fn):
            return None
        epoch = await epoch_fn()
        if isinstance(epoch, str) and epoch.strip():
            cleaned = epoch.strip()
            self._sync_epoch_cache[cache_key] = cleaned
            return cleaned
        return None

    async def _broadcast_raw(self, envelope: dict[str, Any]) -> None:
        """并发向全部在线客户端派发消息帧，自动隔离并清理失败或满队关闭的通道。"""
        async with self._lock:
            presences = list(self._clients.values())

        dead_ids: list[str] = []
        live_channels: list[OutboundChannel] = []
        for presence in presences:
            ch = presence.channel
            if not ch.is_open():
                dead_ids.append(ch.channel_id)
            else:
                live_channels.append(ch)

        if live_channels:

            async def _dispatch_one(channel: OutboundChannel) -> str | None:
                try:
                    await channel.send_json(envelope)
                except Exception as exc:
                    logger.debug("广播至通道 %s 失败: %s", channel.channel_id, exc)
                    return channel.channel_id
                if not channel.is_open():
                    return channel.channel_id
                return None

            results = await asyncio.gather(
                *(_dispatch_one(ch) for ch in live_channels),
                return_exceptions=True,
            )
            for ch, res in zip(live_channels, results, strict=False):
                if isinstance(res, BaseException):
                    logger.debug("并发广播通道 %s 异常: %s", ch.channel_id, res)
                    dead_ids.append(ch.channel_id)
                elif isinstance(res, str):
                    dead_ids.append(res)

        if dead_ids:
            async with self._lock:
                for cid in dead_ids:
                    self._clients.pop(cid, None)

    async def broadcast_transient(
        self,
        event_type: str,
        payload: dict[str, Any],
        *,
        card_id: str | None = None,
    ) -> None:
        """广播瞬态事件（phase / text_delta / thinking_delta），绝不落 sync_events 表。"""
        envelope = {
            "kind": "transient",
            "card_id": card_id,
            "event_type": event_type,
            "payload": payload,
            "ts": int(time.time()),
        }
        await self._broadcast_raw(envelope)

    async def emit_sync_event(
        self,
        repo: Repository,
        event_type: str,
        payload: dict[str, Any],
        *,
        card_id: str | None = None,
    ) -> SyncEventRecord:
        """先持久化写入 sync_events 获取严格递增 seq_id，再附带同步纪元向全部在线端并发广播。"""
        record = await repo.append_sync_event(
            card_id=card_id,
            event_type=event_type,
            payload=payload,
        )
        epoch = await self._resolve_sync_epoch(repo)
        envelope: dict[str, Any] = {
            "kind": "sync",
            "seq_id": record.seq_id,
            "card_id": record.card_id,
            "event_type": record.event_type,
            "payload": record.payload,
            "created_at": record.created_at,
        }
        if epoch:
            envelope["epoch"] = epoch
        await self._broadcast_raw(envelope)
        return record

    async def close_all(self) -> None:
        """并发关闭所有在线连接（用于服务优雅停机）。"""
        async with self._lock:
            presences = list(self._clients.values())
            self._clients.clear()
        if presences:
            await asyncio.gather(
                *(presence.channel.close(code=1001, reason="Server shutdown") for presence in presences),
                return_exceptions=True,
            )


class ChannelSessionHandler:
    """统一承载直连 WebSocket 与 Relay E2EE 通道的认证门禁、控制帧与 ASGI 隧道分发器。"""

    def __init__(
        self,
        ws_manager: WSManager,
        *,
        auth_token_provider: Callable[[], str] | None = None,
        asgi_tunnel: ASGITunnelExecutor | None = None,
        auth_timeout_seconds: float = 10.0,
        server_version: str = "0.1.0",
    ) -> None:
        self.ws_manager = ws_manager
        self._auth_token_provider = auth_token_provider
        self._asgi_tunnel = asgi_tunnel
        self.auth_timeout_seconds = max(0.1, float(auth_timeout_seconds))
        self.server_version = server_version

    def _get_expected_auth_token(self) -> str:
        """动态获取当前生效的全局鉴权令牌（留空表示免密模式）。"""
        if self._auth_token_provider is None:
            return ""
        raw = self._auth_token_provider()
        return (raw or "").strip() if isinstance(raw, str) else ""

    @staticmethod
    async def _receive_next_frame(
        channel: ClientChannel,
    ) -> tuple[Literal["text", "binary", "json"], str | bytes | dict[str, Any]]:
        """优先读取多路复用文本/二进制帧，对仅实现 receive_json 的旧测试替身自动回退。"""
        receive_frame_fn = getattr(channel, "receive_frame", None)
        if callable(receive_frame_fn):
            frame_kind, payload = await receive_frame_fn()
            return (frame_kind, payload)
        msg = await channel.receive_json()
        return ("json", msg)

    @staticmethod
    def _decode_json_frame(
        frame_kind: Literal["text", "binary", "json"],
        payload: str | bytes | dict[str, Any],
    ) -> dict[str, Any] | None:
        """将文本帧或已解析 JSON 帧规整为字典，非合法 JSON 对象时返回 None。"""
        if frame_kind == "json":
            return payload if isinstance(payload, dict) else None
        if frame_kind == "text" and isinstance(payload, str):
            try:
                parsed = json.loads(payload)
            except ValueError:
                return None
            return parsed if isinstance(parsed, dict) else None
        return None

    async def _send_auth_ok(self, channel: ClientChannel) -> None:
        """向已通过认证的通道回复标准 auth_ok 控制帧。"""
        await channel.send_json(
            {
                "kind": "control",
                "event_type": "auth_ok",
                "server_version": self.server_version,
                "ts": now_ts(),
            }
        )

    async def handle_channel(self, channel: ClientChannel) -> None:
        """执行通道认证门禁、注册在线表并持续分发控制帧与 ASGI 隧道流量，断连时自动清理。"""
        starter = getattr(channel, "start_writer", None)
        if callable(starter):
            starter()

        expected_token = self._get_expected_auth_token()
        authenticated = channel.transport_kind == "direct_ws" or not expected_token

        registered_channel_id: str | None = None
        tunnel_session: Any | None = None
        close_code = 1000
        close_reason = ""

        try:
            if not authenticated:
                # Relay E2EE 在启用全局鉴权时，必须在限定时间内完成首帧 auth 校验
                try:
                    frame_kind, payload = await asyncio.wait_for(
                        self._receive_next_frame(channel),
                        timeout=self.auth_timeout_seconds,
                    )
                except TimeoutError:
                    close_code = 1008
                    close_reason = "Auth timeout"
                    return

                if frame_kind == "binary":
                    close_code = 1008
                    close_reason = "Unauthorized"
                    return

                auth_msg = self._decode_json_frame(frame_kind, payload)
                if auth_msg is None or auth_msg.get("type") != "auth":
                    close_code = 1008
                    close_reason = "Unauthorized"
                    return

                raw_token = auth_msg.get("token")
                provided_token = raw_token.strip() if isinstance(raw_token, str) else ""
                if not hmac.compare_digest(provided_token, expected_token):
                    await channel.send_json(
                        {
                            "kind": "control",
                            "event_type": "auth_error",
                            "detail": "鉴权令牌无效或缺失",
                        }
                    )
                    close_code = 1008
                    close_reason = "Unauthorized"
                    return

                authenticated = True
                registered_channel_id = await self.ws_manager.register(channel)
                if self._asgi_tunnel is not None:
                    tunnel_session = self._asgi_tunnel.create_session(channel, authenticated=True)
                await self._send_auth_ok(channel)
            else:
                registered_channel_id = await self.ws_manager.register(channel)
                if self._asgi_tunnel is not None:
                    tunnel_session = self._asgi_tunnel.create_session(channel, authenticated=True)

            while channel.is_open():
                frame_kind, payload = await self._receive_next_frame(channel)
                if frame_kind == "binary":
                    if tunnel_session is not None and isinstance(payload, (bytes, bytearray, memoryview)):
                        await tunnel_session.handle_binary_frame(bytes(payload))
                    continue

                msg = self._decode_json_frame(frame_kind, payload)
                if msg is None:
                    continue

                mtype = msg.get("type")
                if mtype == "ping":
                    if registered_channel_id is not None:
                        await self.ws_manager.update_presence(registered_channel_id)
                    await channel.send_json({"kind": "control", "event_type": "pong", "ts": now_ts()})
                elif mtype == "presence":
                    if registered_channel_id is not None:
                        active_card = msg.get("card_id")
                        await self.ws_manager.update_presence(
                            registered_channel_id,
                            active_card_id=str(active_card) if active_card else "",
                        )
                elif mtype == "auth":
                    # 已认证或免密模式下幂等回复 auth_ok，兼容移动端统一握手流程
                    await self._send_auth_ok(channel)
                elif mtype == "http_request":
                    if tunnel_session is not None:
                        await tunnel_session.handle_http_request(msg)
                elif mtype == "http_request_start":
                    if tunnel_session is not None:
                        await tunnel_session.handle_http_request_start(msg)
                elif mtype == "http_abort":
                    if tunnel_session is not None:
                        await tunnel_session.handle_http_abort(msg)
        except (WebSocketDisconnect, EOFError, StopAsyncIteration):
            pass
        except Exception as exc:
            logger.debug("客户端通道 %s 会话异常退出: %s", channel.channel_id, exc)
        finally:
            if tunnel_session is not None:
                try:
                    await tunnel_session.close()
                except Exception as exc:
                    logger.debug("关闭通道 %s ASGI 隧道会话异常: %s", channel.channel_id, exc)
            if registered_channel_id is not None:
                await self.ws_manager.unregister(registered_channel_id)
            await channel.close(code=close_code, reason=close_reason)

    async def __call__(self, channel: ClientChannel) -> None:
        """使会话处理器可直接作为 RelayAdapter.start 的异步通道回调注入。"""
        await self.handle_channel(channel)
