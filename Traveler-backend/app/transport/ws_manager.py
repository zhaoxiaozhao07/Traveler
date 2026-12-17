"""WebSocket 多端广播管理器、慢消费者背压队列与在线活跃度追踪。"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Any

from fastapi import WebSocket

from app.db.models import SyncEventRecord, new_uuid7
from app.db.repositories import Repository
from app.transport.relay_adapter import ClientChannel, TransportKind

logger = logging.getLogger(__name__)

# 默认单连接最大出站排队帧数，防止弱网慢消费者拖垮全局广播
DEFAULT_OUTBOUND_QUEUE_SIZE = 256


class FastAPIWebSocketChannel:
    """将 FastAPI WebSocket 包装为带独立写协程与有界队列的 ClientChannel 实现。"""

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
        self._writer_task: asyncio.Task[None] | None = None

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
        except Exception as exc:
            logger.debug("WebSocket 通道 %s 写循环退出: %s", self.channel_id, exc)
            self._open = False

    def is_open(self) -> bool:
        """判断通道是否仍然存活。"""
        return self._open

    async def send_json(self, payload: dict[str, Any]) -> None:
        """非阻塞投递 JSON 帧至出站队列；队列溢出则判定慢消费者并关闭。"""
        if not self._open:
            return
        if self._writer_task is None:
            self.start_writer()
        try:
            self._queue.put_nowait(("json", payload))
        except asyncio.QueueFull:
            logger.warning("通道 %s 出站队列满载，主动关闭慢消费者连接", self.channel_id)
            await self.close(code=1013, reason="Slow consumer")

    async def send_bytes(self, data: bytes) -> None:
        """非阻塞投递二进制帧至出站队列；队列溢出则关闭慢端。"""
        if not self._open:
            return
        if self._writer_task is None:
            self.start_writer()
        try:
            self._queue.put_nowait(("bytes", data))
        except asyncio.QueueFull:
            logger.warning("通道 %s 出站队列满载，主动关闭慢消费者连接", self.channel_id)
            await self.close(code=1013, reason="Slow consumer")

    async def close(self, code: int = 1000, reason: str = "") -> None:
        """终止写循环并尝试优雅关闭底层 WebSocket。"""
        if not self._open:
            return
        self._open = False
        if self._writer_task is not None:
            # 尽力推入哨兵，满队时直接取消写任务
            try:
                self._queue.put_nowait(None)
            except asyncio.QueueFull:
                self._writer_task.cancel()
            try:
                await asyncio.wait_for(self._writer_task, timeout=2.0)
            except Exception:
                self._writer_task.cancel()
        try:
            await self.websocket.close(code=code, reason=reason)
        except Exception:
            pass


@dataclass
class ClientPresence:
    """记录单个在线连接的活跃状态与当前浏览卡片（仅作空闲决策，不限制同步事件投递）。"""

    channel: ClientChannel
    connected_at: float = field(default_factory=time.time)
    last_heartbeat_at: float = field(default_factory=time.time)
    active_card_id: str | None = None


class WSManager:
    """多端通道注册、瞬态事件广播与持久化同步事件分发中心。"""

    def __init__(self) -> None:
        self._clients: dict[str, ClientPresence] = {}
        self._lock = asyncio.Lock()

    async def register(self, channel: ClientChannel) -> str:
        """注册一个新的在线客户端通道（直连 WS 或未来 Relay 解密通道）。"""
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

    async def _broadcast_raw(self, envelope: dict[str, Any]) -> None:
        async with self._lock:
            presences = list(self._clients.values())

        dead_ids: list[str] = []
        for presence in presences:
            ch = presence.channel
            if not ch.is_open():
                dead_ids.append(ch.channel_id)
                continue
            try:
                await ch.send_json(envelope)
            except Exception as exc:
                logger.debug("广播至通道 %s 失败: %s", ch.channel_id, exc)
                dead_ids.append(ch.channel_id)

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
        """先持久化写入 sync_events 获取严格递增 seq_id，再向全部在线端广播。"""
        record = await repo.append_sync_event(
            card_id=card_id,
            event_type=event_type,
            payload=payload,
        )
        envelope = {
            "kind": "sync",
            "seq_id": record.seq_id,
            "card_id": record.card_id,
            "event_type": record.event_type,
            "payload": record.payload,
            "created_at": record.created_at,
        }
        await self._broadcast_raw(envelope)
        return record

    async def close_all(self) -> None:
        """关闭所有在线连接（用于服务优雅停机）。"""
        async with self._lock:
            presences = list(self._clients.values())
            self._clients.clear()
        for presence in presences:
            await presence.channel.close(code=1001, reason="Server shutdown")
