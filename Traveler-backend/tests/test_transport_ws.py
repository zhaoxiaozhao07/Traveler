"""传输层抽象（RelayAdapter、EncryptedRelayChannel、WSManager 与 ChannelSessionHandler）单元测试。"""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
import websockets
from fastapi import WebSocketDisconnect

from app.config import Settings
from app.db.database import Database
from app.db.repositories import Repository
from app.transport.noise_nk import (
    NoiseProtocolError,
    complete_client_handshake,
    create_client_hello,
)
from app.transport.relay_adapter import (
    ClientChannel,
    EncryptedRelayChannel,
    OutboundChannel,
    RelayAdapter,
    RelayConfig,
    TransportKind,
)
from app.transport.relay_identity import RelayIdentityStore
from app.transport.ws_manager import ChannelSessionHandler, FastAPIWebSocketChannel, WSManager


class FakeChannel:
    """仅出站内存模拟客户端通道，验证 WSManager 对既有测试 Mock 的向下兼容性。"""

    def __init__(self, channel_id: str, transport_kind: TransportKind = "direct_ws") -> None:
        self.channel_id = channel_id
        self.transport_kind: TransportKind = transport_kind
        self.max_frame_bytes = 1024 * 1024
        self.messages: list[dict[str, Any]] = []
        self.binary_messages: list[bytes] = []
        self.closed = False
        self.close_code: int | None = None
        self.close_reason: str = ""

    async def send_json(self, payload: dict[str, Any]) -> None:
        if self.closed:
            raise RuntimeError("closed")
        self.messages.append(payload)

    async def send_bytes(self, data: bytes) -> None:
        if self.closed:
            raise RuntimeError("closed")
        self.binary_messages.append(bytes(data))

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.close_code = code
        self.close_reason = reason
        self.closed = True

    def is_open(self) -> bool:
        return not self.closed


class FakeBidirectionalChannel(FakeChannel):
    """完整双向内存通道，仅实现入站 receive_json 用于验证向下兼容路径。"""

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


class FakeFrameChannel(FakeChannel):
    """支持文本帧与二进制帧的内存双向通道，用于验证 auth 门禁与隧道分发。"""

    def __init__(
        self,
        channel_id: str,
        frames: list[tuple[str, str | bytes]],
        *,
        transport_kind: TransportKind = "relay_e2ee",
        stall_after_empty: bool = False,
    ) -> None:
        super().__init__(channel_id, transport_kind=transport_kind)
        self._frames = list(frames)
        self._stall_after_empty = stall_after_empty

    async def receive_frame(self) -> tuple[str, str | bytes]:
        if not self._frames:
            if self._stall_after_empty:
                await asyncio.sleep(10.0)
            raise EOFError("inbound stream closed")
        return self._frames.pop(0)

    async def receive_json(self) -> dict[str, Any]:
        kind, payload = await self.receive_frame()
        assert kind == "text" and isinstance(payload, str)
        return json.loads(payload)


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


class _FakeTunnelSession:
    """记录 ASGI 隧道分发调用的轻量测试替身。"""

    def __init__(self) -> None:
        self.http_requests: list[dict[str, Any]] = []
        self.http_starts: list[dict[str, Any]] = []
        self.binary_frames: list[bytes] = []
        self.aborts: list[dict[str, Any]] = []
        self.closed = False

    async def handle_http_request(self, msg: dict[str, Any]) -> None:
        self.http_requests.append(msg)

    async def handle_http_request_start(self, msg: dict[str, Any]) -> None:
        self.http_starts.append(msg)

    async def handle_binary_frame(self, data: bytes) -> bool:
        self.binary_frames.append(data)
        return True

    async def handle_http_abort(self, msg: dict[str, Any]) -> None:
        self.aborts.append(msg)

    async def close(self) -> None:
        self.closed = True


class _FakeTunnelExecutor:
    """记录创建会话状态的 ASGI 隧道执行器替身。"""

    def __init__(self) -> None:
        self.sessions: list[_FakeTunnelSession] = []

    def create_session(self, channel: OutboundChannel, *, authenticated: bool = True) -> _FakeTunnelSession:
        _ = (channel, authenticated)
        session = _FakeTunnelSession()
        self.sessions.append(session)
        return session


class _MiniRelayV2Server:
    """用于测试 RelayAdapter 的内存精简版 v2 Relay WebSocket 服务端。"""

    def __init__(self, *, expected_secret: str = "") -> None:
        self.expected_secret = expected_secret
        self.control_ws: Any | None = None
        self.control_connected = asyncio.Event()
        self.control_headers: dict[str, str] = {}
        self.control_pings: int = 0
        self.data_sockets: dict[str, Any] = {}
        self.data_ready_events: dict[str, asyncio.Event] = {}
        self.server: Any | None = None
        self.port: int = 0

    async def __aenter__(self) -> _MiniRelayV2Server:
        self.server = await websockets.serve(self._handler, "127.0.0.1", 0)
        sock = self.server.sockets[0]
        self.port = int(sock.getsockname()[1])
        return self

    async def __aexit__(self, *args: Any) -> None:
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()

    def ensure_data_event(self, conn_id: str) -> asyncio.Event:
        ev = self.data_ready_events.get(conn_id)
        if ev is None:
            ev = asyncio.Event()
            self.data_ready_events[conn_id] = ev
        return ev

    async def _handler(self, ws: Any) -> None:
        req = ws.request
        if self.expected_secret:
            actual = req.headers.get("x-relay-secret", "")
            if actual != self.expected_secret:
                await ws.close(code=1008, reason="Invalid relay secret")
                return

        parsed = urlsplit(req.path)
        query = parse_qs(parsed.query)
        role = (query.get("role") or [""])[0]
        conn_id = (query.get("connectionId") or [""])[0]

        if role == "server" and not conn_id:
            self.control_headers = dict(req.headers.items())
            self.control_ws = ws
            self.control_connected.set()
            await ws.send(json.dumps({"type": "sync", "connectionIds": []}))
            try:
                async for raw in ws:
                    if isinstance(raw, str):
                        msg = json.loads(raw)
                        if msg.get("type") == "ping":
                            self.control_pings += 1
                            await ws.send(json.dumps({"type": "pong", "ts": int(time.time() * 1000)}))
            except Exception:
                pass
            return

        if role == "server" and conn_id:
            self.data_sockets[conn_id] = ws
            self.ensure_data_event(conn_id).set()
            await ws.wait_closed()


async def test_relay_adapter_disabled_and_lifecycle(tmp_path: Path) -> None:
    """验证 RelayAdapter 未启用/空地址安全置 disabled，启用后完整跑通 v2 控制/数据双通道、E2EE 与重握手。"""
    settings = Settings(workspace_dir=tmp_path / "ws", auth_token="secret-tok-123")
    settings.ensure_workspace_layout()
    identity_store = RelayIdentityStore(settings)
    identity = identity_store.load_or_create()

    manager = WSManager()
    handler = ChannelSessionHandler(
        manager,
        auth_token_provider=lambda: settings.auth_token,
        server_version="0.9.9",
    )

    # 1) 未启用或 endpoint 为空时均置 disabled 且不启动后台任务
    adapter_disabled = RelayAdapter(RelayConfig(enabled=False), identity_store=identity_store)
    await adapter_disabled.start(handler.handle_channel)
    assert adapter_disabled.is_running is False
    assert adapter_disabled.status == "disabled"
    await adapter_disabled.stop()

    adapter_empty_ep = RelayAdapter(
        RelayConfig(enabled=True, endpoint=""),
        identity_store=identity_store,
    )
    await adapter_empty_ep.start(handler.handle_channel)
    assert adapter_empty_ep.is_running is False
    assert adapter_empty_ep.status == "disabled"
    await adapter_empty_ep.stop()

    # 2) 连接本地模拟 Relay v2 服务端，验证控制通道、secret 头、Data WS、Noise_NK 握手、幂等重握手与业务帧
    async with _MiniRelayV2Server(expected_secret="priv-relay-key") as relay:
        adapter = RelayAdapter(
            RelayConfig(
                enabled=True,
                endpoint=f"127.0.0.1:{relay.port}",
                use_tls=False,
                server_id=identity.server_id,
                require_protected_mode=True,
                auth_secret="priv-relay-key",
            ),
            identity_store=identity_store,
            ws_manager=manager,
            control_ping_interval_seconds=0.5,
            initial_backoff_seconds=0.1,
            max_backoff_seconds=0.5,
        )
        await adapter.start(handler.handle_channel)
        assert adapter.is_running is True

        await asyncio.wait_for(relay.control_connected.wait(), timeout=3.0)
        # 等待适配器读取完初始 sync 后状态稳定为 connected
        for _ in range(30):
            if adapter.status == "connected":
                break
            await asyncio.sleep(0.05)
        assert adapter.status == "connected"
        assert adapter.last_error is None

        # 触发客户端连入事件
        conn_id = "conn_0123456789abcdef"
        data_ev = relay.ensure_data_event(conn_id)
        assert relay.control_ws is not None
        await relay.control_ws.send(json.dumps({"type": "connected", "connectionId": conn_id}))
        await asyncio.wait_for(data_ev.wait(), timeout=3.0)

        # 模拟客户端在 Data WS 上与守护进程完成 Noise_NK 握手
        server_data_ws = relay.data_sockets[conn_id]
        initiator, hello_text = create_client_hello(identity_store.get_public_key_bytes())
        await server_data_ws.send(hello_text)
        ready_text = await asyncio.wait_for(server_data_ws.recv(), timeout=3.0)
        assert isinstance(ready_text, str)
        client_codec = complete_client_handshake(initiator, ready_text)

        # 发送完全一致的重复 e2ee_hello，验证服务端幂等重发完全相同的 ready_text
        await server_data_ws.send(hello_text)
        retried_ready = await asyncio.wait_for(server_data_ws.recv(), timeout=3.0)
        assert retried_ready == ready_text

        # 在加密通道内发送 auth 完成门禁校验
        _, auth_wire = client_codec.encrypt(json.dumps({"type": "auth", "token": "secret-tok-123"}))
        await server_data_ws.send(auth_wire)
        auth_reply_wire = await asyncio.wait_for(server_data_ws.recv(), timeout=3.0)
        assert isinstance(auth_reply_wire, bytes)
        auth_reply = json.loads(str(client_codec.decrypt(True, auth_reply_wire)))
        assert auth_reply["kind"] == "control"
        assert auth_reply["event_type"] == "auth_ok"
        assert auth_reply["server_version"] == "0.9.9"
        assert manager.active_relay_connection_count() == 1
        assert adapter.active_data_channels_count == 1

        # 发送业务 ping，校验加密往返 pong
        _, ping_wire = client_codec.encrypt(json.dumps({"type": "ping"}))
        await server_data_ws.send(ping_wire)
        pong_wire = await asyncio.wait_for(server_data_ws.recv(), timeout=3.0)
        assert isinstance(pong_wire, bytes)
        pong_reply = json.loads(str(client_codec.decrypt(True, pong_wire)))
        assert pong_reply["event_type"] == "pong"

        # 模拟发送不一致的 e2ee_hello 重握手，验证服务端以 1008 强制断开
        _, bad_hello = create_client_hello(identity_store.get_public_key_bytes())
        await server_data_ws.send(bad_hello)
        with pytest.raises(websockets.exceptions.ConnectionClosed) as exc_info:
            await asyncio.wait_for(server_data_ws.recv(), timeout=3.0)
        assert exc_info.value.rcvd is not None
        assert exc_info.value.rcvd.code == 1008

        # 等待会话清理完成
        for _ in range(30):
            if manager.active_relay_connection_count() == 0:
                break
            await asyncio.sleep(0.05)
        assert manager.active_relay_connection_count() == 0

        # 验证 reconfigure 切换为禁用后优雅关闭
        await adapter.reconfigure(RelayConfig(enabled=False))
        assert adapter.status == "disabled"
        assert adapter.is_running is False
        await adapter.stop()


async def test_encrypted_relay_channel_tampered_ciphertext_closes_1011(tmp_path: Path) -> None:
    """验证收到被篡改密文帧时 EncryptedRelayChannel 以 1011 关闭并擦除会话密钥。"""
    from app.transport.noise_nk import accept_daemon_handshake

    settings = Settings(workspace_dir=tmp_path / "ws")
    settings.ensure_workspace_layout()
    store = RelayIdentityStore(settings)
    store.load_or_create()

    initiator, hello_text = create_client_hello(store.get_public_key_bytes())
    hs = accept_daemon_handshake(hello_text, store.get_private_key_bytes())
    client_codec = complete_client_handshake(initiator, hs.ready_text)
    _, valid_wire = client_codec.encrypt('{"type":"ping"}')
    assert isinstance(valid_wire, bytes)
    tampered = bytearray(valid_wire)
    tampered[-1] ^= 0xFF

    class _MockRawWS:
        def __init__(self) -> None:
            self.closed_code: int | None = None
            self.closed_reason: str = ""
            self.sent: list[Any] = []
            self._inbox: list[Any] = [bytes(tampered)]

        async def recv(self) -> Any:
            if not self._inbox:
                raise EOFError("closed")
            return self._inbox.pop(0)

        async def send(self, data: Any) -> None:
            self.sent.append(data)

        async def close(self, code: int = 1000, reason: str = "") -> None:
            self.closed_code = code
            self.closed_reason = reason

    raw_ws = _MockRawWS()
    ch = EncryptedRelayChannel(
        raw_ws,
        hs.codec,
        channel_id="relay:tamper-1",
        hello_text=hs.hello_text,
        ready_text=hs.ready_text,
    )
    with pytest.raises(EOFError):
        await ch.receive_frame()

    assert raw_ws.closed_code == 1011
    assert ch.is_open() is False
    # 验证双端会话密钥均已擦除，且清除后再次加密会被 NoiseProtocolError 阻断
    assert hs.codec._sender.has_key() is False
    assert hs.codec._receiver.has_key() is False
    with pytest.raises(NoiseProtocolError):
        hs.codec.encrypt("should-fail-after-clear")


async def test_relay_adapter_disconnect_handshake_timeout_legacy_reject_and_reconnect(
    tmp_path: Path,
) -> None:
    """验证 disconnected 清理、握手超时 1008、缺 protected 拒绝 1008、以及 Control 1008 退避重连。"""
    import base64

    from app.transport.noise_nk import generate_x25519_keypair

    settings = Settings(workspace_dir=tmp_path / "ws", auth_token="")
    settings.ensure_workspace_layout()
    identity_store = RelayIdentityStore(settings)
    identity = identity_store.load_or_create()

    manager = WSManager()
    handler = ChannelSessionHandler(manager)

    control_attempts = 0
    control_reconnected = asyncio.Event()
    data_sockets: dict[str, Any] = {}
    data_events: dict[str, asyncio.Event] = {}
    control_holder: dict[str, Any] = {}

    def _ev(cid: str) -> asyncio.Event:
        if cid not in data_events:
            data_events[cid] = asyncio.Event()
        return data_events[cid]

    async def _relay_handler(ws: Any) -> None:
        nonlocal control_attempts
        parsed = urlsplit(ws.request.path)
        query = parse_qs(parsed.query)
        role = (query.get("role") or [""])[0]
        conn_id = (query.get("connectionId") or [""])[0]
        if role == "server" and not conn_id:
            control_attempts += 1
            if control_attempts == 1:
                # 首次连接立即模拟 1008 Replaced by new connection，触发退避重连
                await ws.close(code=1008, reason="Replaced by new connection")
                return
            control_holder["ws"] = ws
            await ws.send(json.dumps({"type": "sync", "connectionIds": ["conn_from_sync"]}))
            control_reconnected.set()
            await ws.wait_closed()
            return
        if role == "server" and conn_id:
            data_sockets[conn_id] = ws
            _ev(conn_id).set()
            await ws.wait_closed()

    async with websockets.serve(_relay_handler, "127.0.0.1", 0) as server:
        port = int(server.sockets[0].getsockname()[1])
        adapter = RelayAdapter(
            RelayConfig(
                enabled=True,
                endpoint=f"127.0.0.1:{port}",
                use_tls=False,
                server_id=identity.server_id,
                require_protected_mode=True,
            ),
            identity_store=identity_store,
            ws_manager=manager,
            handshake_timeout_seconds=0.2,
            initial_backoff_seconds=0.05,
            max_backoff_seconds=0.2,
        )
        await adapter.start(handler.handle_channel)

        # 等待退避后第 2 次 Control WS 成功接入，并自动响应 sync 中的 conn_from_sync
        await asyncio.wait_for(control_reconnected.wait(), timeout=3.0)
        assert control_attempts >= 2
        await asyncio.wait_for(_ev("conn_from_sync").wait(), timeout=3.0)

        # 1) conn_from_sync 不发送 hello，触发 0.2s 握手超时以 1008 关闭
        timeout_ws = data_sockets["conn_from_sync"]
        with pytest.raises(websockets.exceptions.ConnectionClosed) as exc_to:
            await asyncio.wait_for(timeout_ws.recv(), timeout=2.0)
        assert exc_to.value.rcvd is not None
        assert exc_to.value.rcvd.code == 1008

        # 2) 发送缺少 protected 的 legacy e2ee_hello，验证以 1008 protected endpoint security required 拒绝
        ctrl = control_holder["ws"]
        await ctrl.send(json.dumps({"type": "connected", "connectionId": "conn_legacy_only"}))
        await asyncio.wait_for(_ev("conn_legacy_only").wait(), timeout=3.0)
        legacy_ws = data_sockets["conn_legacy_only"]
        _, pub_bytes = generate_x25519_keypair()
        await legacy_ws.send(
            json.dumps({"type": "e2ee_hello", "key": base64.b64encode(pub_bytes).decode("ascii")})
        )
        with pytest.raises(websockets.exceptions.ConnectionClosed) as exc_leg:
            await asyncio.wait_for(legacy_ws.recv(), timeout=2.0)
        assert exc_leg.value.rcvd is not None
        assert exc_leg.value.rcvd.code == 1008
        assert "protected" in exc_leg.value.rcvd.reason

        # 3) 正常建立连接后，通过 Control WS 下发 disconnected，验证优雅清理 Data WS
        await ctrl.send(json.dumps({"type": "connected", "connectionId": "conn_live_kick"}))
        await asyncio.wait_for(_ev("conn_live_kick").wait(), timeout=3.0)
        live_ws = data_sockets["conn_live_kick"]
        initiator, hello_text = create_client_hello(identity_store.get_public_key_bytes())
        await live_ws.send(hello_text)
        ready_text = await asyncio.wait_for(live_ws.recv(), timeout=3.0)
        _ = complete_client_handshake(initiator, str(ready_text))

        for _ in range(30):
            if manager.active_relay_connection_count() == 1:
                break
            await asyncio.sleep(0.05)
        assert manager.active_relay_connection_count() == 1

        await ctrl.send(json.dumps({"type": "disconnected", "connectionId": "conn_live_kick"}))
        for _ in range(30):
            if manager.active_relay_connection_count() == 0 and adapter.active_data_channels_count == 0:
                break
            await asyncio.sleep(0.05)
        assert manager.active_relay_connection_count() == 0
        assert adapter.active_data_channels_count == 0

        await adapter.stop()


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
    assert manager.active_relay_connection_count() == 1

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
    assert manager.active_relay_connection_count() == 0

    await manager.close_all()
    assert manager.active_connection_count() == 0
    await db.close()


async def test_channel_session_handler_ping_presence_and_cleanup() -> None:
    """验证 ChannelSessionHandler 无额外参数构造的向下兼容性（免密 + 仅实现 receive_json）。"""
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
            {"type": "auth", "token": ""},
            {"type": "ping"},
            {"type": "presence", "card_id": "Card_Relay"},
        ],
        transport_kind="relay_e2ee",
    )
    assert isinstance(ch, ClientChannel)

    await handler.handle_channel(ch)

    assert seen_card_during_session is True
    assert any(m.get("kind") == "control" and m.get("event_type") == "auth_ok" for m in ch.messages)
    assert any(m.get("kind") == "control" and m.get("event_type") == "pong" for m in ch.messages)
    assert ch.closed is True
    assert manager.active_connection_count() == 0


async def test_channel_session_handler_auth_gate_and_tunnel_dispatch() -> None:
    """验证 Relay 二次 Token 认证门禁（成功/失败/越权消息/二进制帧/超时）与隧道消息分发。"""
    manager = WSManager()
    tunnel = _FakeTunnelExecutor()
    handler = ChannelSessionHandler(
        manager,
        auth_token_provider=lambda: "top-secret-token",
        asgi_tunnel=tunnel,  # type: ignore[arg-type]
        auth_timeout_seconds=0.15,
        server_version="1.2.3",
    )

    # 1) 认证成功并分发 http_request / http_request_start / binary / http_abort
    ok_ch = FakeFrameChannel(
        "relay-ok",
        [
            ("text", json.dumps({"type": "auth", "token": "top-secret-token"})),
            ("text", json.dumps({"type": "http_request", "req_id": "r1", "method": "GET", "path": "/health"})),
            ("text", json.dumps({"type": "http_request_start", "req_id": "r2", "method": "POST", "path": "/api/v1/media/upload"})),
            ("binary", b"TR\x01\x01\x02r2hello"),
            ("text", json.dumps({"type": "http_abort", "req_id": "r2"})),
        ],
        transport_kind="relay_e2ee",
    )
    await handler.handle_channel(ok_ch)
    assert ok_ch.messages[0]["event_type"] == "auth_ok"
    assert ok_ch.messages[0]["server_version"] == "1.2.3"
    assert len(tunnel.sessions) == 1
    session = tunnel.sessions[0]
    assert len(session.http_requests) == 1
    assert len(session.http_starts) == 1
    assert session.binary_frames == [b"TR\x01\x01\x02r2hello"]
    assert len(session.aborts) == 1
    assert session.closed is True
    assert manager.active_connection_count() == 0

    # 2) 错误 Token：先回 auth_error，再以 1008 Unauthorized 关闭且绝不创建隧道会话
    bad_tok_ch = FakeFrameChannel(
        "relay-bad-tok",
        [("text", json.dumps({"type": "auth", "token": "wrong-token"}))],
        transport_kind="relay_e2ee",
    )
    await handler.handle_channel(bad_tok_ch)
    assert len(bad_tok_ch.messages) == 1
    assert bad_tok_ch.messages[0]["event_type"] == "auth_error"
    assert bad_tok_ch.close_code == 1008
    assert bad_tok_ch.close_reason == "Unauthorized"
    assert len(tunnel.sessions) == 1

    # 3) 未认证期间发送非 auth 消息或二进制帧：丢弃并以 1008 Unauthorized 关闭
    premature_ch = FakeFrameChannel(
        "relay-premature",
        [("text", json.dumps({"type": "http_request", "req_id": "r9", "method": "GET", "path": "/health"}))],
        transport_kind="relay_e2ee",
    )
    await handler.handle_channel(premature_ch)
    assert premature_ch.messages == []
    assert premature_ch.close_code == 1008
    assert premature_ch.close_reason == "Unauthorized"

    bin_first_ch = FakeFrameChannel(
        "relay-bin-first",
        [("binary", b"TR\x01\x01\x02r9x")],
        transport_kind="relay_e2ee",
    )
    await handler.handle_channel(bin_first_ch)
    assert bin_first_ch.close_code == 1008
    assert bin_first_ch.close_reason == "Unauthorized"

    # 4) 认证超时：以 1008 Auth timeout 关闭
    timeout_ch = FakeFrameChannel(
        "relay-timeout",
        [],
        transport_kind="relay_e2ee",
        stall_after_empty=True,
    )
    await handler.handle_channel(timeout_ch)
    assert timeout_ch.close_code == 1008
    assert timeout_ch.close_reason == "Auth timeout"


async def test_fastapi_websocket_channel_receive_frame() -> None:
    """验证 FastAPIWebSocketChannel.receive_frame 同时支持文本帧、二进制帧与断开事件。"""

    class _MockASGIWebSocket:
        def __init__(self) -> None:
            self._events = [
                {"type": "websocket.receive", "text": '{"type":"ping"}'},
                {"type": "websocket.receive", "bytes": b"\x01\x02\x03"},
                {"type": "websocket.disconnect", "code": 1001},
            ]

        async def receive(self) -> dict[str, Any]:
            return self._events.pop(0)

        async def close(self, code: int = 1000, reason: str = "") -> None:
            _ = (code, reason)

    ch = FastAPIWebSocketChannel(_MockASGIWebSocket())  # type: ignore[arg-type]
    assert await ch.receive_frame() == ("text", '{"type":"ping"}')
    assert await ch.receive_frame() == ("binary", b"\x01\x02\x03")
    with pytest.raises(WebSocketDisconnect) as exc_info:
        await ch.receive_frame()
    assert exc_info.value.code == 1001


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
