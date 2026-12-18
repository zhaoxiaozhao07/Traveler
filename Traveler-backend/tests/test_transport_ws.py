"""传输层抽象（RelayAdapter、WSManager 与 ChannelSessionHandler）单元测试。"""

from __future__ import annotations

import asyncio
import time
from pathlib import Path
from typing import Any

import pytest

from app.db.database import Database
from app.db.repositories import Repository
from app.transport.relay_adapter import (
    ClientChannel,
    OutboundChannel,
    RelayAdapter,
    RelayConfig,
    TransportKind,
)
from app.transport.ws_manager import ChannelSessionHandler, FastAPIWebSocketChannel, WSManager


class FakeChannel:
    """仅出站内存模拟客户端通道，验证 WSManager 对既有测试 Mock 的向下兼容性。"""

    def __init__(self, channel_id: str, transport_kind: TransportKind = "direct_ws") -> None:
        self.channel_id = channel_id
        self.transport_kind: TransportKind = transport_kind
        self.max_frame_bytes = 1024 * 1024
        self.messages: list[dict[str, Any]] = []
        self.closed = False

    async def send_json(self, payload: dict[str, Any]) -> None:
        if self.closed:
            raise RuntimeError("closed")
        self.messages.append(payload)

    async def send_bytes(self, data: bytes) -> None:
        _ = data

    async def close(self, code: int = 1000, reason: str = "") -> None:
        _ = (code, reason)
        self.closed = True

    def is_open(self) -> bool:
        return not self.closed


class FakeBidirectionalChannel(FakeChannel):
    """完整双向内存通道，实现入站 receive_json 用于验证 ChannelSessionHandler。"""

    def __init__(
        self,
        channel_id: str,
        inbound_messages: list[dict[str, Any]],
        transport_kind: TransportKind = "relay_e2ee",
    ) -> None:
        super().__init__(channel_id, transport_kind=transport_kind)
        self._inbound = list(inbound_messages)

    async def receive_json(self) -> dict[str, Any]:
        if not self._inbound:
            raise EOFError("inbound stream closed")
        return self._inbound.pop(0)


class _SlowMockWebSocket:
    """模拟弱网阻塞写与慢速关闭的底层 WebSocket。"""

    def __init__(self, *, send_delay: float = 0.8, close_delay: float = 0.5) -> None:
        self.send_delay = send_delay
        self.close_delay = close_delay
        self.closed_code: int | None = None
        self.closed_reason: str = ""
        self.close_event = asyncio.Event()

    async def send_json(self, payload: dict[str, Any]) -> None:
        _ = payload
        await asyncio.sleep(self.send_delay)

    async def send_bytes(self, data: bytes) -> None:
        _ = data
        await asyncio.sleep(self.send_delay)

    async def receive_json(self) -> dict[str, Any]:
        raise EOFError("closed")

    async def close(self, code: int = 1000, reason: str = "") -> None:
        await asyncio.sleep(self.close_delay)
        self.closed_code = code
        self.closed_reason = reason
        self.close_event.set()


async def test_relay_adapter_stub_behavior() -> None:
    """验证 RelayAdapter 未启用时安全空转、误启用时明确抛 NotImplementedError，且与会话处理器签名兼容。"""
    manager = WSManager()
    handler = ChannelSessionHandler(manager)
    adapter_disabled = RelayAdapter(RelayConfig(enabled=False))

    await adapter_disabled.start(handler.handle_channel)
    assert adapter_disabled.is_running is False
    await adapter_disabled.stop()

    adapter_enabled = RelayAdapter(RelayConfig(enabled=True, endpoint="relay.example.com"))
    with pytest.raises(NotImplementedError):
        await adapter_enabled.start(handler.handle_channel)


async def test_ws_manager_transient_sync_and_presence(tmp_path: Path) -> None:
    """验证瞬态事件不落库、持久化同步事件按 seq_id 附带 epoch 落库并向全端广播以及活跃度追踪。"""
    db = Database(tmp_path / "app.db")
    await db.connect()
    repo = Repository(db)
    manager = WSManager()

    ch1 = FakeChannel("client-1", "direct_ws")
    ch2 = FakeChannel("client-2", "relay_e2ee")
    assert isinstance(ch1, OutboundChannel)
    await manager.register(ch1)
    await manager.register(ch2)
    assert manager.active_connection_count() == 2

    # 仅 ch1 正在浏览 Card_001，但事件广播应投递给所有已连接端（Presence != Delivery）
    await manager.update_presence("client-1", active_card_id="Card_001")
    assert manager.is_card_actively_viewed("Card_001") is True
    assert manager.is_card_actively_viewed("Card_002") is False

    # 1) 瞬态事件绝不写入 sync_events
    await manager.broadcast_transient("text_delta", {"delta": "你好"}, card_id="Card_001")
    assert await repo.list_sync_events(after_seq=0) == []
    assert len(ch1.messages) == 1 and ch1.messages[0]["kind"] == "transient"
    assert len(ch2.messages) == 1 and ch2.messages[0]["payload"]["delta"] == "你好"

    # 2) 持久化同步事件严格递增落库并附带一致的同步纪元 epoch
    expected_epoch = await repo.get_or_create_sync_epoch()
    ev = await manager.emit_sync_event(
        repo,
        "turn_completed",
        {"turn_index": 1},
        card_id="Card_001",
    )
    assert ev.seq_id == 1
    assert ch1.messages[-1]["kind"] == "sync"
    assert ch1.messages[-1]["seq_id"] == 1
    assert ch1.messages[-1]["epoch"] == expected_epoch
    assert ch2.messages[-1]["event_type"] == "turn_completed"
    assert ch2.messages[-1]["epoch"] == expected_epoch

    # 关闭后自动清理
    await ch2.close()
    await manager.broadcast_transient("phase", {"phase": "main_streaming"}, card_id="Card_001")
    assert manager.active_connection_count() == 1

    await manager.close_all()
    assert manager.active_connection_count() == 0
    await db.close()


async def test_channel_session_handler_ping_presence_and_cleanup() -> None:
    """验证 ChannelSessionHandler 统一消费双向通道的 ping/presence 帧并在断开后注销清理。"""
    manager = WSManager()
    handler = ChannelSessionHandler(manager)

    seen_card_during_session = False

    class _ObservingChannel(FakeBidirectionalChannel):
        async def receive_json(self) -> dict[str, Any]:
            nonlocal seen_card_during_session
            if not self._inbound:
                seen_card_during_session = manager.is_card_actively_viewed("Card_Relay")
            return await super().receive_json()

    ch = _ObservingChannel(
        "relay-client-1",
        [
            {"type": "ping"},
            {"type": "presence", "card_id": "Card_Relay"},
        ],
        transport_kind="relay_e2ee",
    )
    assert isinstance(ch, ClientChannel)

    await handler.handle_channel(ch)

    assert seen_card_during_session is True
    assert any(m.get("kind") == "control" and m.get("event_type") == "pong" for m in ch.messages)
    assert ch.closed is True
    assert manager.active_connection_count() == 0


async def test_ws_manager_concurrent_broadcast_slow_consumer_non_blocking() -> None:
    """验证慢消费者出站队列溢出时由后台异步关闭，绝不阻塞同批健康客户端的并发广播。"""
    manager = WSManager()
    slow_ws = _SlowMockWebSocket(send_delay=0.8, close_delay=0.35)
    slow_channel = FastAPIWebSocketChannel(slow_ws, channel_id="slow-1", queue_size=1)  # type: ignore[arg-type]
    slow_channel.start_writer()

    healthy = FakeChannel("healthy-1", "direct_ws")
    await manager.register(slow_channel)
    await manager.register(healthy)

    # 连续广播 4 条消息：第 1 条被写协程取走阻塞，第 2 条占满队列，第 3 条触发慢消费者异步关闭
    started = time.monotonic()
    for idx in range(4):
        await manager.broadcast_transient("text_delta", {"seq": idx}, card_id="Card_1")
    elapsed = time.monotonic() - started

    # 广播热路径不应等待慢端写或关闭（远小于 0.35s close_delay）
    assert elapsed < 0.25
    assert len(healthy.messages) == 4
    assert slow_channel.is_open() is False
    assert manager.active_connection_count() == 1

    # 等待后台异步关闭任务完成，确认以 1013 Slow consumer 断开
    await asyncio.wait_for(slow_ws.close_event.wait(), timeout=2.0)
    assert slow_ws.closed_code == 1013
    assert slow_ws.closed_reason == "Slow consumer"
    await manager.close_all()
