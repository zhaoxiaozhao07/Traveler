"""WebSocket 多端广播管理器、慢消费者背压队列、统一会话分发器与在线活跃度追踪。"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect

from app.db.models import SyncEventRecord, new_uuid7, now_ts
from app.db.repositories import Repository
from app.transport.relay_adapter import ClientChannel, OutboundChannel, TransportKind

logger = logging.getLogger(__name__)

# 默认单连接最大出站排队帧数，防止弱网慢消费者拖垮全局广播
DEFAULT_OUTBOUND_QUEUE_SIZE = 256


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
        self._queue: asyncio.Queue[tuple[str, Any] | None] = asyncio.Queue(maxsize=queue_size)
        self._open = True
        self._close_started = False
        self._writer_task: asyncio.Task[None] | None = None
        self._close_task: asyncio.Task[None] | None = None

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
                kind, payload = item
                if kind == "json":
                    await self.websocket.send_json(payload)
                elif kind == "bytes":
                    await self.websocket.send_bytes(payload)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("WebSocket 通道 %s 写循环退出: %s", self.channel_id, exc)
            self._open = False

    def _on_close_task_done(self, task: asyncio.Task[None]) -> None:
        """回收后台关闭任务状态，避免未检索异常告警。"""
        if task.cancelled():
            return
        exc = task.exception()
        if exc is not None:
            logger.debug("WebSocket 通道 %s 后台关闭任务异常: %s", self.channel_id, exc)

    def _schedule_slow_consumer_close(self) -> None:
        """在出站队列满载时立即摘除可写状态并在后台异步关闭，避免阻塞同批广播。"""
        self._open = False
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
            self._queue.put_nowait(("json", payload))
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
            self._queue.put_nowait(("bytes", data))
        except asyncio.QueueFull:
            logger.warning("通道 %s 出站队列满载，后台异步关闭慢消费者连接", self.channel_id)
            self._schedule_slow_consumer_close()

    async def close(self, code: int = 1000, reason: str = "") -> None:
        """终止写循环并尝试优雅关闭底层 WebSocket（幂等防重入）。"""
        self._open = False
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
    """统一承载直连 WebSocket 与未来 Relay E2EE 通道的会话生命周期及入站控制帧分发器。"""

    def __init__(self, ws_manager: WSManager) -> None:
        self.ws_manager = ws_manager

    async def handle_channel(self, channel: ClientChannel) -> None:
        """注册双向客户端通道并持续分发入站控制帧（ping / presence），断连时自动清理。"""
        starter = getattr(channel, "start_writer", None)
        if callable(starter):
            starter()

        channel_id = await self.ws_manager.register(channel)
        try:
            while channel.is_open():
                msg = await channel.receive_json()
                if not isinstance(msg, dict):
                    continue
                mtype = msg.get("type")
                if mtype == "ping":
                    await self.ws_manager.update_presence(channel_id)
                    await channel.send_json({"kind": "control", "event_type": "pong", "ts": now_ts()})
                elif mtype == "presence":
                    active_card = msg.get("card_id")
                    await self.ws_manager.update_presence(
                        channel_id,
                        active_card_id=str(active_card) if active_card else "",
                    )
        except (WebSocketDisconnect, EOFError, StopAsyncIteration):
            pass
        except Exception as exc:
            logger.debug("客户端通道 %s 会话异常退出: %s", channel_id, exc)
        finally:
            await self.ws_manager.unregister(channel_id)
            await channel.close()

    async def __call__(self, channel: ClientChannel) -> None:
        """使会话处理器可直接作为 RelayAdapter.start 的异步通道回调注入。"""
        await self.handle_channel(channel)
