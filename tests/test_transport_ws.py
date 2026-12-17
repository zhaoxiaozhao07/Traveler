"""传输层抽象（RelayAdapter 与 WSManager）单元测试。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from app.db.database import Database
from app.db.repositories import Repository
from app.transport.relay_adapter import RelayAdapter, RelayConfig, TransportKind
from app.transport.ws_manager import WSManager


class FakeChannel:
    """内存模拟客户端通道，验证 WSManager 与底层传输解耦。"""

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


async def test_relay_adapter_stub_behavior() -> None:
    """验证 RelayAdapter 未启用时安全空转、误启用时明确抛 NotImplementedError。"""
    adapter_disabled = RelayAdapter(RelayConfig(enabled=False))

    async def _noop(ch: Any) -> None:
        _ = ch

    await adapter_disabled.start(_noop)
    assert adapter_disabled.is_running is False
    await adapter_disabled.stop()

    adapter_enabled = RelayAdapter(RelayConfig(enabled=True, endpoint="relay.example.com"))
    with pytest.raises(NotImplementedError):
        await adapter_enabled.start(_noop)


async def test_ws_manager_transient_sync_and_presence(tmp_path: Path) -> None:
    """验证瞬态事件不落库、持久化同步事件按 seq_id 落库并向全端广播以及活跃度追踪。"""
    db = Database(tmp_path / "app.db")
    await db.connect()
    repo = Repository(db)
    manager = WSManager()

    ch1 = FakeChannel("client-1", "direct_ws")
    ch2 = FakeChannel("client-2", "relay_e2ee")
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

    # 2) 持久化同步事件严格递增落库并推送
    ev = await manager.emit_sync_event(
        repo,
        "turn_completed",
        {"turn_index": 1},
        card_id="Card_001",
    )
    assert ev.seq_id == 1
    assert ch1.messages[-1]["kind"] == "sync"
    assert ch1.messages[-1]["seq_id"] == 1
    assert ch2.messages[-1]["event_type"] == "turn_completed"

    # 关闭后自动清理
    await ch2.close()
    await manager.broadcast_transient("phase", {"phase": "main_streaming"}, card_id="Card_001")
    assert manager.active_connection_count() == 1

    await manager.close_all()
    assert manager.active_connection_count() == 0
    await db.close()
