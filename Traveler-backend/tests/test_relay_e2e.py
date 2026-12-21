"""R3 与 R4 全栈端到端集成测试：真实 Go Traveler-relay + FastAPI RelayAdapter + Noise_NK + ASGI 隧道。

覆盖范围：
1. 端到端握手、非法 X25519 公钥拦截、错误/正确 RP_AUTH_TOKEN 门禁、角色卡与健康查询及越权路径拒绝；
2. 端到端流式对话吐字（phase / text_delta / turn_completed）与同通道并发隧道请求无阻塞及轮次持久化；
3. 19MB+（逼近 20MB 上限）合法 PNG 原图经 "TR" 256 KiB 二进制分块上传/下载、SHA-256 校验与 /metrics 计数校验；
4. > 300 KiB 合法 .charx 角色卡经 "TR" 分块流导入构建师与头像提取流式拉取；
5. 离线期间 /api/v1/sync 增量补拉与 http_abort 请求取消恢复；
6. R4 故障恢复（Go Relay 进程同端口重启自动重连）、密钥轮换吊销旧会话及 pairing-offer URI 一键连入；
7. 三方跨语言真实线缆互操作验证：官方 paseo TypeScript 协议栈 <-> Go Traveler-relay <-> Python Traveler-backend。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import os
import secrets
import shutil
import socket
import struct
import subprocess
import time
import zipfile
import zlib
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import pytest
import websockets
from websockets.exceptions import ConnectionClosed

from app.config import Settings
from app.llm.providers.base import BaseDriver
from app.llm.registry import LLMRegistry
from app.llm.types import (
    AssistantMessage,
    LLMContext,
    ModelConfig,
    ProviderConfig,
    StreamDoneEvent,
    StreamEvent,
    StreamOptions,
    StreamStartEvent,
    TextBlock,
    TextDeltaEvent,
    TextEndEvent,
    TextStartEvent,
    Usage,
)
from app.main import create_app
from app.transport.asgi_tunnel import (
    CHUNK_FLAG_ABORT,
    CHUNK_FLAG_EOF,
    STREAM_KIND_REQ_CHUNK,
    STREAM_KIND_RES_CHUNK,
    TUNNEL_MAGIC,
    decode_tunnel_chunk,
    encode_tunnel_chunk,
)
from app.transport.noise_nk import (
    ProtectedCodec,
    complete_client_handshake,
    create_client_hello,
    validate_x25519_public_key_b64,
)
from app.transport.relay_adapter import DEFAULT_RELAY_MAX_FRAME_BYTES
from tests.factories import ensure_role_identity, role_yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
RELAY_GO_DIR = REPO_ROOT / "Traveler-relay"
PASEO_RELAY_SRC_DIR = (
    Path(__file__).resolve().parents[1] / "references" / "paseo" / "packages" / "relay" / "src"
)
LOCAL_TS_COMPILER = REPO_ROOT / "Traveler-web" / "node_modules" / "typescript" / "lib" / "typescript.js"


# =============================================================================
# 通用工具：端口分配、Go Relay 子进程管理、PNG/.charx 构造与 Mock LLM 驱动
# =============================================================================


def _pick_unused_local_port() -> int:
    """分配一个当前未被占用的本地 TCP 回环端口。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


async def _wait_condition(
    predicate: Callable[[], bool],
    *,
    timeout: float = 10.0,
    interval: float = 0.05,
    desc: str = "条件满足",
) -> None:
    """在超时时间内异步轮询等待给定条件成立。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(interval)
    raise TimeoutError(f"等待超时（{timeout:.1f}s）: {desc}")


async def _wait_port_released(port: int, *, timeout: float = 5.0) -> None:
    """等待本地 TCP 端口完全释放，避免 Windows 下同端口快速重启触发绑定冲突。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind(("127.0.0.1", port))
                return
            except OSError:
                await asyncio.sleep(0.05)


@pytest.fixture(scope="session")
def compiled_relay_binary(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """会话级动态编译最新 Go Traveler-relay 源码到临时目录，确保不污染工作区并始终测试最新源码。"""
    go_bin = shutil.which("go")
    assert go_bin is not None, "测试环境未找到 go 工具链"
    assert RELAY_GO_DIR.is_dir(), f"未找到 Go 中转目录: {RELAY_GO_DIR}"

    out_dir = tmp_path_factory.mktemp("traveler_relay_bin")
    exe_name = "traveler-relay.exe" if os.name == "nt" else "traveler-relay"
    bin_path = out_dir / exe_name

    env = dict(os.environ)
    env["CGO_ENABLED"] = "0"
    proc = subprocess.run(
        [go_bin, "build", "-o", str(bin_path), "./cmd/traveler-relay"],
        cwd=str(RELAY_GO_DIR),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    assert proc.returncode == 0, f"编译 Traveler-relay 失败:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    assert bin_path.is_file()
    return bin_path


class GoRelayProcess:
    """真实 Go Traveler-relay 子进程托管器，支持启动探活、读取 /metrics 及同端口重启。"""

    def __init__(
        self,
        binary_path: Path,
        *,
        port: int | None = None,
        extra_env: dict[str, str] | None = None,
    ) -> None:
        self.binary_path = binary_path
        self.port = port or _pick_unused_local_port()
        self.extra_env = dict(extra_env or {})
        self._proc: subprocess.Popen[bytes] | None = None

    @property
    def endpoint(self) -> str:
        return f"127.0.0.1:{self.port}"

    @property
    def http_base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def ws_base(self) -> str:
        return f"ws://127.0.0.1:{self.port}"

    async def start(self, *, timeout: float = 10.0) -> None:
        """启动子进程并轮询 /ready 直至中转服务完全就绪。"""
        if self._proc is not None and self._proc.poll() is None:
            return

        env = dict(os.environ)
        env.update(
            {
                "TRAVELER_RELAY_HOST": "127.0.0.1",
                "TRAVELER_RELAY_PORT": str(self.port),
                "TRAVELER_RELAY_LOG_LEVEL": "warn",
            }
        )
        env.update(self.extra_env)

        self._proc = subprocess.Popen(
            [str(self.binary_path)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        deadline = time.monotonic() + timeout
        async with httpx.AsyncClient(timeout=1.0) as client:
            while time.monotonic() < deadline:
                if self._proc.poll() is not None:
                    out, err = self._proc.communicate(timeout=2.0)
                    raise RuntimeError(
                        f"Go Traveler-relay 进程提前退出 (code={self._proc.returncode}):\n"
                        f"STDOUT: {out.decode('utf-8', errors='replace')}\n"
                        f"STDERR: {err.decode('utf-8', errors='replace')}"
                    )
                try:
                    resp = await client.get(f"{self.http_base}/ready")
                    if resp.status_code == 200:
                        return
                except httpx.HTTPError:
                    pass
                await asyncio.sleep(0.05)

        await self.stop()
        raise TimeoutError(f"等待 Go Traveler-relay ({self.http_base}/ready) 就绪超时")

    async def stop(self) -> None:
        """终止 Go Traveler-relay 子进程并等待端口释放。"""
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        if proc.poll() is None:
            proc.terminate()
            try:
                await asyncio.to_thread(proc.wait, 5.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                await asyncio.to_thread(proc.wait, 3.0)
        if proc.stdout is not None:
            proc.stdout.close()
        if proc.stderr is not None:
            proc.stderr.close()
        await _wait_port_released(self.port, timeout=5.0)

    async def restart(self) -> None:
        """停止当前子进程并在完全相同的本地端口重新启动。"""
        await self.stop()
        await self.start()

    async def fetch_metrics(self) -> dict[str, int]:
        """拉取并解析 /metrics 中的无标签整数 Prometheus 指标。"""
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(f"{self.http_base}/metrics")
            assert resp.status_code == 200
            text = resp.text

        parsed: dict[str, int] = {}
        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "{" in line:
                continue
            parts = line.split()
            if len(parts) == 2:
                try:
                    parsed[parts[0]] = int(float(parts[1]))
                except ValueError:
                    continue
        return parsed

    async def __aenter__(self) -> GoRelayProcess:
        await self.start()
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.stop()


class _StreamingFakeDriver(BaseDriver):
    """可控延迟的流式 Mock LLM 驱动，用于验证实时 phase/text_delta 广播与隧道并发无阻塞。"""

    api_type = "openai-completions"

    def __init__(self, *, delta_delay: float = 0.04, segments: list[str] | None = None) -> None:
        self.delta_delay = delta_delay
        self.segments = segments or [
            "细雨敲打着银钟塔的石檐，",
            "我在廊下替你撑开油纸伞，",
            "远处传来悠长的钟声。",
        ]
        self.call_count = 0

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        _ = (options, client)
        self.call_count += 1
        sys_prompt = context.system_prompt

        if "幕后全局导演" in sys_prompt:
            reply_text = json.dumps(
                {
                    "tier": "VIBE",
                    "note": "雨声渐密，保持温柔而克制的节奏。",
                    "state_changed": False,
                },
                ensure_ascii=False,
            )
            pieces = [reply_text]
        else:
            pieces = list(self.segments)
            reply_text = "".join(pieces)

        usage = Usage(input=64, output=32, total_tokens=96, cost=0.001)
        msg = AssistantMessage(
            content=[TextBlock(text=reply_text)],
            provider_id=provider.id,
            api_type=provider.api_type,
            model_name=model.model_name,
            usage=usage,
            stop_reason="stop",
        )
        yield StreamStartEvent()
        yield TextStartEvent(content_index=0)
        for seg in pieces:
            if self.delta_delay > 0 and "幕后全局导演" not in sys_prompt:
                await asyncio.sleep(self.delta_delay)
            yield TextDeltaEvent(content_index=0, delta=seg)
        yield TextEndEvent(content_index=0)
        yield StreamDoneEvent(stop_reason="stop", message=msg, usage=usage)


def _make_png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    """构造带标准 CRC32 校验和的 PNG chunk。"""
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I4s", len(data), chunk_type) + data + struct.pack(">I", crc)


def _build_valid_png(width: int, height: int, *, compress_level: int = 0) -> bytes:
    """构造符合 PNG 规范的 RGB 8-bit 真实 PNG 图像（compress_level=0 可快速生成接近 20MB 原图）。"""
    row_payload = bytes((i * 37 + 11) & 0xFF for i in range(width * 3))
    # 每行首字节为滤镜类型 0x00（None）
    row = b"\x00" + row_payload
    compressor = zlib.compressobj(level=compress_level)
    idat_parts: list[bytes] = []
    # 批量拼接后喂给压缩器，兼顾速度与内存占用
    batch = row * min(height, 64)
    remaining = height
    while remaining > 0:
        take = min(remaining, 64)
        chunk_raw = batch if take == 64 else row * take
        compressed = compressor.compress(chunk_raw)
        if compressed:
            idat_parts.append(compressed)
        remaining -= take
    tail = compressor.flush()
    if tail:
        idat_parts.append(tail)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"".join(
        [
            b"\x89PNG\r\n\x1a\n",
            _make_png_chunk(b"IHDR", ihdr),
            _make_png_chunk(b"IDAT", b"".join(idat_parts)),
            _make_png_chunk(b"IEND", b""),
        ]
    )


def _build_multipart_body(
    fields: list[tuple[str, str]],
    files: list[tuple[str, str, str, bytes]],
    *,
    boundary: str | None = None,
) -> tuple[str, bytes]:
    """手工构造标准 multipart/form-data 字节流，返回 (content_type_header, body_bytes)。"""
    bd = boundary or f"----TravelerRelayBoundary{secrets.token_hex(8)}"
    bd_bytes = bd.encode("ascii")
    parts: list[bytes] = []
    for name, value in fields:
        parts.append(
            b"--"
            + bd_bytes
            + b"\r\n"
            + f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode()
            + value.encode("utf-8")
            + b"\r\n"
        )
    for field_name, filename, content_type, data in files:
        parts.append(
            b"--"
            + bd_bytes
            + b"\r\n"
            + (
                f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
                f"Content-Type: {content_type}\r\n\r\n"
            ).encode()
            + data
            + b"\r\n"
        )
    parts.append(b"--" + bd_bytes + b"--\r\n")
    return f"multipart/form-data; boundary={bd}", b"".join(parts)


def _seed_workspace_card(workspace: Path, card_id: str = "Card_E2E", name: str = "银钟守望者") -> None:
    """在测试工作区预置标准角色卡目录结构与基础设定文件。"""
    card_dir = workspace / "CharacterCards" / card_id
    (card_dir / "MainAgentWorkSpace" / "Worldbook").mkdir(parents=True, exist_ok=True)
    (card_dir / "MainAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True, exist_ok=True)
    (card_dir / "BackAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True, exist_ok=True)
    (card_dir / "card.yaml").write_text(role_yaml(name, card_id=card_id), encoding="utf-8")
    ensure_role_identity(card_dir, name)
    (card_dir / "MainAgentWorkSpace" / "SOUL.md").write_text(
        "温柔沉静的银钟塔守望者，擅长在雨夜记录故事。",
        encoding="utf-8",
    )
    (card_dir / "MainAgentWorkSpace" / "Worldbook" / "silver_tower.md").write_text(
        "# 银钟塔\n雨夜里银钟塔会发出清越回响。",
        encoding="utf-8",
    )


# =============================================================================
# 端到端加密 Relay 客户端（仅通过 Go Traveler-relay /ws?role=client&v=2 接入）
# =============================================================================


@dataclass
class TunnelResponse:
    """通过加密隧道收集重组后的完整 HTTP 响应结果。"""

    req_id: str
    status: int
    headers: dict[str, str]
    body: bytes
    streamed: bool = False
    chunk_count: int = 0
    aborted: bool = False

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8"))

    def text(self) -> str:
        return self.body.decode("utf-8")


@dataclass
class _PendingStreamResponse:
    req_id: str
    status: int
    headers: dict[str, str]
    buffer: bytearray = field(default_factory=bytearray)
    chunk_count: int = 0


class E2EERelayClient:
    """真实移动端视角的 E2EE Relay 客户端：经由 Go Relay 完成 Noise_NK 握手、鉴权与隧道复用。"""

    def __init__(self, ws: Any, codec: ProtectedCodec) -> None:
        self.ws = ws
        self.codec = codec
        self.events: list[dict[str, Any]] = []
        self._responses: dict[str, TunnelResponse] = {}
        self._streaming: dict[str, _PendingStreamResponse] = {}
        self._req_seq = 0

    @classmethod
    async def connect(
        cls,
        relay_ws_base: str,
        *,
        server_id: str,
        daemon_public_key: bytes,
        auth_secret: str = "",
        handshake_timeout: float = 8.0,
    ) -> E2EERelayClient:
        """连接到 Go Traveler-relay 并完成 Noise_NK_25519_ChaChaPoly_SHA256 握手。"""
        base = relay_ws_base.rstrip("/")
        if not base.endswith("/ws"):
            base = f"{base}/ws"
        params = urlencode([("role", "client"), ("v", "2"), ("serverId", server_id)])
        url = f"{base}?{params}"
        kwargs: dict[str, Any] = {
            "max_size": DEFAULT_RELAY_MAX_FRAME_BYTES,
            "open_timeout": 10.0,
        }
        if auth_secret:
            kwargs["additional_headers"] = {"x-relay-secret": auth_secret}

        ws = await websockets.connect(url, **kwargs)
        try:
            initiator, hello_text = create_client_hello(daemon_public_key)
            await ws.send(hello_text)
            ready_raw = await asyncio.wait_for(ws.recv(), timeout=handshake_timeout)
            if not isinstance(ready_raw, str):
                raise AssertionError(f"期望收到文本 e2ee_ready，实际类型: {type(ready_raw)}")
            codec = complete_client_handshake(initiator, ready_raw)
            return cls(ws, codec)
        except Exception:
            await ws.close()
            raise

    def next_req_id(self, prefix: str = "req") -> str:
        self._req_seq += 1
        return f"{prefix}_{self._req_seq:04d}_{secrets.token_hex(3)}"

    async def send_json(self, payload: dict[str, Any]) -> None:
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        _is_bin, wire = self.codec.encrypt(text)
        await self.ws.send(wire)

    async def send_binary(self, data: bytes) -> None:
        _is_bin, wire = self.codec.encrypt(data)
        await self.ws.send(wire)

    async def recv_decrypted(self, *, timeout: float = 10.0) -> tuple[Literal["text", "binary"], Any]:
        raw = await asyncio.wait_for(self.ws.recv(), timeout=timeout)
        if isinstance(raw, (bytes, bytearray, memoryview)):
            plain = self.codec.decrypt(True, bytes(raw))
        else:
            plain = self.codec.decrypt(False, str(raw))
        if isinstance(plain, str):
            return ("text", plain)
        return ("binary", bytes(plain))

    async def authenticate(self, token: str, *, timeout: float = 8.0) -> dict[str, Any]:
        """在已加密通道内发送 auth 门禁帧并等待 control 响应。"""
        await self.send_json({"type": "auth", "token": token})
        kind, payload = await self.recv_decrypted(timeout=timeout)
        assert kind == "text"
        msg = json.loads(str(payload))
        assert isinstance(msg, dict)
        return msg

    async def pump_once(self, *, timeout: float = 10.0) -> tuple[str, Any]:
        """读取并解包下一条加密帧，分类归档至响应表或实时事件队列并返回本帧类别。"""
        kind, payload = await self.recv_decrypted(timeout=timeout)
        if kind == "binary":
            raw = bytes(payload)
            assert raw[:2] == TUNNEL_MAGIC, "收到未知非 TR 二进制帧"
            stream_kind, flags, req_id, chunk_data = decode_tunnel_chunk(raw)
            assert stream_kind == STREAM_KIND_RES_CHUNK
            pending = self._streaming.get(req_id)
            assert pending is not None, f"收到未声明 http_response_start 的分块: {req_id}"
            pending.chunk_count += 1
            if chunk_data:
                pending.buffer.extend(chunk_data)
            if flags & CHUNK_FLAG_ABORT:
                self._streaming.pop(req_id, None)
                resp = TunnelResponse(
                    req_id=req_id,
                    status=pending.status,
                    headers=pending.headers,
                    body=bytes(pending.buffer),
                    streamed=True,
                    chunk_count=pending.chunk_count,
                    aborted=True,
                )
                self._responses[req_id] = resp
                return ("http_response", resp)
            if flags & CHUNK_FLAG_EOF:
                self._streaming.pop(req_id, None)
                resp = TunnelResponse(
                    req_id=req_id,
                    status=pending.status,
                    headers=pending.headers,
                    body=bytes(pending.buffer),
                    streamed=True,
                    chunk_count=pending.chunk_count,
                )
                self._responses[req_id] = resp
                return ("http_response", resp)
            return ("res_chunk", req_id)

        msg = json.loads(str(payload))
        assert isinstance(msg, dict)
        msg_kind = msg.get("kind")
        if msg_kind == "http_response":
            req_id = str(msg["req_id"])
            enc = str(msg.get("body_encoding") or "none")
            raw_body = msg.get("body") or ""
            if enc == "none":
                body_bytes = b""
            elif enc == "utf8":
                body_bytes = str(raw_body).encode("utf-8")
            elif enc == "base64":
                body_bytes = base64.b64decode(str(raw_body))
            else:
                raise AssertionError(f"未知响应 body_encoding: {enc}")
            resp = TunnelResponse(
                req_id=req_id,
                status=int(msg["status"]),
                headers=dict(msg.get("headers") or {}),
                body=body_bytes,
                streamed=False,
                chunk_count=0,
            )
            self._responses[req_id] = resp
            return ("http_response", resp)

        if msg_kind == "http_response_start":
            req_id = str(msg["req_id"])
            self._streaming[req_id] = _PendingStreamResponse(
                req_id=req_id,
                status=int(msg["status"]),
                headers=dict(msg.get("headers") or {}),
            )
            return ("http_response_start", req_id)

        self.events.append(msg)
        return ("event", msg)

    async def wait_response(self, req_id: str, *, timeout: float = 30.0) -> TunnelResponse:
        """持续接收直到指定 req_id 的完整 HTTP 响应到达（兼容流式分块与并发事件）。"""
        deadline = time.monotonic() + timeout
        while True:
            if req_id in self._responses:
                return self._responses.pop(req_id)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"等待隧道响应 {req_id} 超时（{timeout:.1f}s）")
            await self.pump_once(timeout=remaining)

    async def send_http_request(
        self,
        method: str,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        json_body: Any = None,
        raw_body: bytes | None = None,
        req_id: str | None = None,
    ) -> str:
        """仅发出模式一单帧 http_request 并立即返回 req_id（便于并发多路复用测试）。"""
        rid = req_id or self.next_req_id()
        req_headers = dict(headers or {})
        body_encoding = "none"
        body_str = ""
        if json_body is not None:
            req_headers.setdefault("content-type", "application/json")
            body_encoding = "utf8"
            body_str = json.dumps(json_body, ensure_ascii=False)
        elif raw_body is not None:
            body_encoding = "base64"
            body_str = base64.b64encode(raw_body).decode("ascii")

        frame: dict[str, Any] = {
            "type": "http_request",
            "req_id": rid,
            "method": method.upper(),
            "path": path,
            "headers": req_headers,
            "body_encoding": body_encoding,
        }
        if body_encoding != "none":
            frame["body"] = body_str
        await self.send_json(frame)
        return rid

    async def http_request(
        self,
        method: str,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        json_body: Any = None,
        raw_body: bytes | None = None,
        timeout: float = 20.0,
    ) -> TunnelResponse:
        """发送模式一单帧 HTTP 请求并等待响应完成。"""
        rid = await self.send_http_request(
            method,
            path,
            headers=headers,
            json_body=json_body,
            raw_body=raw_body,
        )
        return await self.wait_response(rid, timeout=timeout)

    async def http_request_chunked(
        self,
        method: str,
        path: str,
        *,
        headers: dict[str, str],
        body_bytes: bytes,
        chunk_size: int = 256 * 1024,
        timeout: float = 60.0,
    ) -> tuple[TunnelResponse, int]:
        """以模式二（http_request_start + 'TR' REQ_CHUNK）分块上传大请求体并等待响应。"""
        rid = self.next_req_id("up")
        await self.send_json(
            {
                "type": "http_request_start",
                "req_id": rid,
                "method": method.upper(),
                "path": path,
                "headers": headers,
                "total_bytes": len(body_bytes),
            }
        )

        sent_chunks = 0
        total = len(body_bytes)
        if total == 0:
            await self.send_binary(encode_tunnel_chunk(STREAM_KIND_REQ_CHUNK, CHUNK_FLAG_EOF, rid, b""))
            sent_chunks = 1
        else:
            offset = 0
            while offset < total:
                end = min(total, offset + chunk_size)
                is_last = end >= total
                flags = CHUNK_FLAG_EOF if is_last else 0
                frame = encode_tunnel_chunk(STREAM_KIND_REQ_CHUNK, flags, rid, body_bytes[offset:end])
                await self.send_binary(frame)
                sent_chunks += 1
                offset = end

        resp = await self.wait_response(rid, timeout=timeout)
        return resp, sent_chunks

    async def send_http_abort(self, req_id: str) -> None:
        """发送 http_abort 帧取消指定在途隧道请求。"""
        await self.send_json({"type": "http_abort", "req_id": req_id})

    async def close(self) -> None:
        try:
            await self.ws.close()
        except Exception:
            pass
        self.codec.clear()


# =============================================================================
# 1. 端到端握手、鉴权门禁与角色卡查询
# =============================================================================


async def test_e2e_handshake_auth_gate_and_card_queries(
    tmp_path: Path,
    compiled_relay_binary: Path,
) -> None:
    """验证真实 Go Relay 握手公钥校验、错误 Token auth_error + 1008 关闭、鉴权放行、角色卡查询与越权拦截。"""
    workspace = tmp_path / "ws_e2e_1"
    _seed_workspace_card(workspace, card_id="Card_E2E", name="艾琳")
    auth_token = "e2e-strong-secret-token-01"

    async with GoRelayProcess(compiled_relay_binary) as relay:
        settings = Settings(
            workspace_dir=workspace,
            auth_token=auth_token,
            enable_scheduler=False,
            relay_enabled=True,
            relay_endpoint=relay.endpoint,
            relay_use_tls=False,
        )
        app = create_app(settings=settings)

        async with app.router.lifespan_context(app):
            rt = app.state.runtime
            await _wait_condition(
                lambda: rt.relay_adapter.status == "connected",
                timeout=8.0,
                desc="RelayAdapter 连接真实 Go Relay",
            )
            server_id = rt.relay_identity_store.get_identity().server_id
            daemon_pub = rt.relay_identity_store.get_public_key_bytes()

            # 观测后端 Daemon Data WS 的关闭码，确保错误 Token 确实触发后端以 1008 Unauthorized 关闭
            daemon_close_records: list[tuple[int, str]] = []
            orig_ws_connect = rt.relay_adapter._ws_connect

            class _ObservedWS:
                def __init__(self, inner: Any) -> None:
                    self._inner = inner

                async def close(self, code: int = 1000, reason: str = "") -> None:
                    daemon_close_records.append((code, reason))
                    await self._inner.close(code=code, reason=reason)

                def __getattr__(self, name: str) -> Any:
                    return getattr(self._inner, name)

            async def _observed_connect(url: str, **kwargs: Any) -> Any:
                ws_obj = await orig_ws_connect(url, **kwargs)
                if "connectionId=" in url:
                    return _ObservedWS(ws_obj)
                return ws_obj

            rt.relay_adapter._ws_connect = _observed_connect

            # 1a) 客户端向 Go Relay 发送全零低阶 X25519 公钥 -> Go Relay 直接以 1008 Invalid handshake key 拒绝
            bad_key_b64 = base64.b64encode(b"\x00" * 32).decode("ascii")
            bad_url = f"{relay.ws_base}/ws?role=client&v=2&serverId={server_id}"
            async with websockets.connect(bad_url) as bad_ws:
                await bad_ws.send(json.dumps({"type": "e2ee_hello", "key": bad_key_b64}))
                with pytest.raises(ConnectionClosed) as exc_low:
                    await asyncio.wait_for(bad_ws.recv(), timeout=5.0)
                assert exc_low.value.rcvd is not None
                assert exc_low.value.rcvd.code == 1008
                assert "Invalid handshake key" in exc_low.value.rcvd.reason

            metrics_after_bad = await relay.fetch_metrics()
            assert metrics_after_bad.get("paseo_relay_handshake_rejections_total", 0) >= 1

            # 1b) 合法 Noise_NK 握手后发送错误 RP_AUTH_TOKEN -> 返回 auth_error，后端以 1008 Unauthorized 关闭
            bad_auth_client = await E2EERelayClient.connect(
                relay.ws_base,
                server_id=server_id,
                daemon_public_key=daemon_pub,
            )
            try:
                auth_err = await bad_auth_client.authenticate("wrong-token-value")
                assert auth_err["kind"] == "control"
                assert auth_err["event_type"] == "auth_error"
                assert "鉴权令牌" in auth_err["detail"]

                # 等待连接断开：Go Relay 按官方 paseo-relay 规范联动关闭客户端（1012），同时后端已发 1008
                with pytest.raises(ConnectionClosed) as exc_auth:
                    await asyncio.wait_for(bad_auth_client.ws.recv(), timeout=5.0)
                assert exc_auth.value.rcvd is not None
                assert exc_auth.value.rcvd.code in (1008, 1012)
            finally:
                await bad_auth_client.close()

            await _wait_condition(
                lambda: any(code == 1008 and "Unauthorized" in reason for code, reason in daemon_close_records),
                timeout=5.0,
                desc="后端 Daemon Data WS 以 1008 Unauthorized 关闭",
            )
            await _wait_condition(
                lambda: rt.ws_manager.active_relay_connection_count() == 0,
                timeout=5.0,
                desc="鉴权失败通道已从 WSManager 清理",
            )

            # 1c) 合法 Noise_NK 握手 + 正确 Token -> auth_ok，状态上报与业务/越权路径校验
            client = await E2EERelayClient.connect(
                relay.ws_base,
                server_id=server_id,
                daemon_public_key=daemon_pub,
            )
            try:
                auth_ok = await client.authenticate(auth_token)
                assert auth_ok["kind"] == "control"
                assert auth_ok["event_type"] == "auth_ok"
                assert auth_ok["server_version"] == "0.1.0"

                # 查询 /api/v1/relay/status 验证 connected 且 active_relay_clients >= 1
                status_resp = await client.http_request("GET", "/api/v1/relay/status")
                assert status_resp.status == 200
                st_data = status_resp.json()
                assert st_data["enabled"] is True
                assert st_data["status"] == "connected"
                assert st_data["active_relay_clients"] >= 1
                assert st_data["server_id"] == server_id

                # 调用 GET /health 与 GET /api/v1/cards
                health_resp = await client.http_request("GET", "/health")
                assert health_resp.status == 200
                assert health_resp.json() == {"status": "ok"}

                cards_resp = await client.http_request("GET", "/api/v1/cards")
                assert cards_resp.status == 200
                cards = cards_resp.json()
                assert isinstance(cards, list)
                assert any(c["id"] == "Card_E2E" and c["name"] == "艾琳" for c in cards)

                # 越权路径必须全部被 ASGI 隧道白名单以 400 拒绝
                for evil_path in (
                    "/ws",
                    "/ws?token=" + auth_token,
                    "../etc/passwd",
                    "/../etc/passwd",
                    "/api/v1/../ws",
                    "/api/v1/%2e%2e/ws",
                ):
                    denied = await client.http_request("GET", evil_path)
                    assert denied.status == 400, f"越权路径未被拒绝: {evil_path} -> {denied.status}"

                # 拒绝后通道仍健康可继续服务
                post_check = await client.http_request("GET", "/health")
                assert post_check.status == 200
            finally:
                await client.close()


# =============================================================================
# 2. 端到端流式对话吐字 + 实时事件广播与隧道并发无阻塞
# =============================================================================


async def test_e2e_streaming_turn_and_concurrent_tunnel_non_blocking(
    tmp_path: Path,
    compiled_relay_binary: Path,
) -> None:
    """经由真实 Go Relay 验证流式对话实时广播、同通道并发请求无阻塞及轮次持久化。"""
    workspace = tmp_path / "ws_e2e_2"
    _seed_workspace_card(workspace, card_id="Card_E2E", name="艾琳")
    auth_token = "e2e-stream-token-02"

    segments = [
        "第一段：银钟塔的石阶沾满雨露，",
        "第二段：灯影在微风中轻轻摇曳，",
        "第三段：我替你推开书屋的木门。",
    ]
    fake_driver = _StreamingFakeDriver(delta_delay=0.06, segments=segments)

    async with GoRelayProcess(compiled_relay_binary) as relay:
        settings = Settings(
            workspace_dir=workspace,
            auth_token=auth_token,
            enable_scheduler=False,
            relay_enabled=True,
            relay_endpoint=relay.endpoint,
            relay_use_tls=False,
        )
        registry = LLMRegistry(
            fernet=settings.get_fernet(),
            drivers={"openai-completions": fake_driver},
        )
        app = create_app(settings=settings, llm_registry=registry)

        async with app.router.lifespan_context(app):
            rt = app.state.runtime
            await _wait_condition(
                lambda: rt.relay_adapter.status == "connected",
                timeout=8.0,
                desc="RelayAdapter 就绪",
            )
            server_id = rt.relay_identity_store.get_identity().server_id
            daemon_pub = rt.relay_identity_store.get_public_key_bytes()

            client = await E2EERelayClient.connect(
                relay.ws_base,
                server_id=server_id,
                daemon_public_key=daemon_pub,
            )
            try:
                auth_ok = await client.authenticate(auth_token)
                assert auth_ok["event_type"] == "auth_ok"

                # 通过加密隧道配置 Provider / Model / ModelSlots
                p_resp = await client.http_request(
                    "POST",
                    "/api/v1/providers",
                    json_body={
                        "id": "mock_relay",
                        "display_name": "Mock Relay LLM",
                        "api_type": "openai-completions",
                        "base_url": "https://api.example.invalid/v1",
                        "api_key": "sk-mock-relay-key",
                    },
                )
                assert p_resp.status == 201

                m_resp = await client.http_request(
                    "POST",
                    "/api/v1/models",
                    json_body={
                        "provider_id": "mock_relay",
                        "model_name": "rp-stream",
                        "context_window": 64000,
                        "max_output_tokens": 2048,
                    },
                )
                assert m_resp.status == 201

                slots_resp = await client.http_request(
                    "PUT",
                    "/api/v1/model-slots/__global__",
                    json_body={
                        "slots": [
                            {"slot_name": "main", "model_id": "mock_relay/rp-stream", "temperature": 0.7},
                            {"slot_name": "back", "model_id": "mock_relay/rp-stream", "temperature": 0.3},
                        ]
                    },
                )
                assert slots_resp.status == 200

                # 发起流式对话请求（非阻塞，等待期间同通道并发发 ping 与 GET /health）
                turn_req_id = await client.send_http_request(
                    "POST",
                    "/api/v1/cards/Card_E2E/turns",
                    json_body={"content": "雨夜里银钟塔会发生什么？", "force_director": True},
                    req_id="req_turn_stream",
                )

                health_req_id: str | None = None
                concurrent_health_before_turn_done = False
                concurrent_pong_received = False
                turn_resp: TunnelResponse | None = None
                health_resp: TunnelResponse | None = None

                deadline = time.monotonic() + 20.0
                while time.monotonic() < deadline:
                    if (
                        turn_resp is not None
                        and health_resp is not None
                        and concurrent_pong_received
                        and any(
                            ev.get("kind") == "sync" and ev.get("event_type") == "turn_completed"
                            for ev in client.events
                        )
                    ):
                        break

                    frame_kind, item = await client.pump_once(timeout=max(0.5, deadline - time.monotonic()))
                    if frame_kind == "event":
                        ev = item
                        if ev.get("kind") == "control" and ev.get("event_type") == "pong":
                            concurrent_pong_received = True
                        # 收到首个瞬态事件（phase/text_delta）时，立即在同通道并发插入健康检查与心跳
                        if health_req_id is None and ev.get("kind") == "transient":
                            health_req_id = await client.send_http_request(
                                "GET",
                                "/health",
                                req_id="req_health_inflight",
                            )
                            await client.send_json({"type": "ping"})
                    elif frame_kind == "http_response":
                        resp: TunnelResponse = item
                        if resp.req_id == turn_req_id:
                            turn_resp = resp
                        elif health_req_id is not None and resp.req_id == health_req_id:
                            health_resp = resp
                            if turn_resp is None:
                                concurrent_health_before_turn_done = True

                assert turn_resp is not None and turn_resp.status == 200
                assert health_resp is not None and health_resp.status == 200
                assert health_resp.json() == {"status": "ok"}
                assert concurrent_pong_received is True
                assert concurrent_health_before_turn_done is True, (
                    "同通道并发 GET /health 未能在长耗时 POST /turns 结束前抢先返回，疑似主循环阻塞"
                )

                # 校验实时 transient（phase + text_delta）与 sync（turn_completed）完整到达
                transient_types = [
                    ev.get("event_type") for ev in client.events if ev.get("kind") == "transient"
                ]
                assert "phase" in transient_types
                assert "text_delta" in transient_types

                streamed_text = "".join(
                    str((ev.get("payload") or {}).get("delta") or "")
                    for ev in client.events
                    if ev.get("kind") == "transient" and ev.get("event_type") == "text_delta"
                )
                expected_full = "".join(segments)
                assert streamed_text == expected_full

                sync_completed = [
                    ev
                    for ev in client.events
                    if ev.get("kind") == "sync" and ev.get("event_type") == "turn_completed"
                ]
                assert len(sync_completed) >= 1

                turn_data = turn_resp.json()
                assert turn_data["turn_index"] == 1
                assert turn_data["status"] == "completed"
                assert turn_data["director_tier"] == "VIBE"
                assistant_text = "".join(
                    str(blk.get("text") or "")
                    for blk in (turn_data.get("assistant_content") or [])
                    if isinstance(blk, dict) and blk.get("type") == "text"
                )
                assert assistant_text == expected_full

                # 通过隧道读取持久化轮次，校验数据库落盘一致
                turns_resp = await client.http_request("GET", "/api/v1/cards/Card_E2E/turns")
                assert turns_resp.status == 200
                persisted_turns = turns_resp.json()
                assert len(persisted_turns) == 1
                assert persisted_turns[0]["turn_index"] == 1
                persisted_user_text = "".join(
                    str(blk.get("text") or "")
                    for blk in (persisted_turns[0].get("user_content") or [])
                    if isinstance(blk, dict) and blk.get("type") == "text"
                )
                persisted_assistant_text = "".join(
                    str(blk.get("text") or "")
                    for blk in (persisted_turns[0].get("assistant_content") or [])
                    if isinstance(blk, dict) and blk.get("type") == "text"
                )
                assert persisted_user_text == "雨夜里银钟塔会发生什么？"
                assert persisted_assistant_text == expected_full
            finally:
                await client.close()


# =============================================================================
# 3. 19MB+（逼近 20MB 上限）大媒体原图分块上传与拉取 + /metrics 校验
# =============================================================================


async def test_e2e_large_media_19mb_chunked_upload_and_download_with_metrics(
    tmp_path: Path,
    compiled_relay_binary: Path,
) -> None:
    """构造 19.3 MiB 合法 PNG 经 'TR' 256 KiB 分块流上传/拉取，断言 SHA-256 与 Go Relay /metrics 一致。"""
    workspace = tmp_path / "ws_e2e_3"
    _seed_workspace_card(workspace, card_id="Card_E2E", name="艾琳")
    auth_token = "e2e-media-token-03"

    # 2600x2600 RGB 无压缩 PNG：约 20,284,000 字节（~19.34 MiB），严格大于 19 MiB 且小于 20 MiB 上限
    large_png = _build_valid_png(2600, 2600, compress_level=0)
    assert 19 * 1024 * 1024 < len(large_png) < 20 * 1024 * 1024, (
        f"构造的大 PNG 尺寸不在 (19MiB, 20MiB) 区间: {len(large_png)}"
    )
    expected_sha256 = hashlib.sha256(large_png).hexdigest()

    async with GoRelayProcess(compiled_relay_binary) as relay:
        settings = Settings(
            workspace_dir=workspace,
            auth_token=auth_token,
            enable_scheduler=False,
            relay_enabled=True,
            relay_endpoint=relay.endpoint,
            relay_use_tls=False,
        )
        app = create_app(settings=settings)

        async with app.router.lifespan_context(app):
            rt = app.state.runtime
            await _wait_condition(
                lambda: rt.relay_adapter.status == "connected",
                timeout=8.0,
                desc="RelayAdapter 就绪",
            )
            server_id = rt.relay_identity_store.get_identity().server_id
            daemon_pub = rt.relay_identity_store.get_public_key_bytes()

            client = await E2EERelayClient.connect(
                relay.ws_base,
                server_id=server_id,
                daemon_public_key=daemon_pub,
            )
            try:
                auth_ok = await client.authenticate(auth_token)
                assert auth_ok["event_type"] == "auth_ok"

                metrics_before = await relay.fetch_metrics()
                frames_before = metrics_before.get("paseo_relay_forwarded_frames_total", 0)
                bytes_before = metrics_before.get("paseo_relay_forwarded_bytes_total", 0)

                content_type, multipart_body = _build_multipart_body(
                    fields=[("card_id", "Card_E2E")],
                    files=[("file", "ultra_hd_19mb.png", "image/png", large_png)],
                )
                upload_resp, sent_chunks = await client.http_request_chunked(
                    "POST",
                    "/api/v1/media/upload",
                    headers={
                        "content-type": content_type,
                        "content-length": str(len(multipart_body)),
                    },
                    body_bytes=multipart_body,
                    chunk_size=256 * 1024,
                    timeout=90.0,
                )
                assert sent_chunks >= 75
                assert upload_resp.status == 201, upload_resp.text()
                media_info = upload_resp.json()
                media_id = media_info["id"]
                assert media_info["mime_type"] == "image/png"
                assert media_info["url"] == f"/api/v1/media/{media_id}"

                # 经由同一条加密隧道拉取刚上传的 19MB+ 原图（必须走模式二 http_response_start + RES_CHUNK）
                download_resp = await client.http_request(
                    "GET",
                    f"/api/v1/media/{media_id}",
                    timeout=90.0,
                )
                assert download_resp.status == 200
                assert download_resp.streamed is True
                assert download_resp.chunk_count >= 75
                assert download_resp.headers.get("content-type", "").startswith("image/png")
                assert len(download_resp.body) == len(large_png)
                assert hashlib.sha256(download_resp.body).hexdigest() == expected_sha256

                # 通过 Go Relay /metrics 验证转发帧数与转发字节数已精确计入
                metrics_after = await relay.fetch_metrics()
                delta_frames = metrics_after["paseo_relay_forwarded_frames_total"] - frames_before
                delta_bytes = metrics_after["paseo_relay_forwarded_bytes_total"] - bytes_before
                assert delta_frames >= sent_chunks + download_resp.chunk_count
                assert delta_bytes >= 2 * len(large_png)
            finally:
                await client.close()


# =============================================================================
# 4. .charx 角色卡经隧道分块流导入构建师
# =============================================================================


async def test_e2e_charx_chunked_upload_into_architect(
    tmp_path: Path,
    compiled_relay_binary: Path,
) -> None:
    """构造 > 300 KiB 合法 .charx ZIP 经 'TR' 分块上传至构建师并验证解析结果与头像拉取。"""
    workspace = tmp_path / "ws_e2e_4"
    auth_token = "e2e-charx-token-04"

    # 构造 > 360 KiB 的合法高熵 PNG 作为内嵌头像，使 .charx 压缩包体积稳定超过 300 KiB 触发多块 'TR' 上传
    avatar_png = _build_valid_png(360, 360, compress_level=0)
    assert len(avatar_png) > 350 * 1024
    avatar_sha256 = hashlib.sha256(avatar_png).hexdigest()

    card_json = {
        "spec": "chara_card_v3",
        "spec_version": "3.0",
        "data": {
            "name": "汐羽",
            "description": "守望星港灯塔的航海绘图师。",
            "personality": "冷静敏锐，带着轻微的冒险精神。",
            "scenario": "大雾弥漫的港口夜晚，灯塔光束划过海面。",
            "first_mes": "「欢迎登上星港灯塔，先把外衣上的海雾抖落吧。」",
            "assets": [
                {"type": "icon", "uri": "embeded://assets/icon/main.png", "name": "main", "ext": "png"}
            ],
            "character_book": {
                "name": "星港设定集",
                "entries": [
                    {
                        "id": 1,
                        "comment": "星港灯塔核心法则",
                        "keys": ["星港", "灯塔"],
                        "content": "灯塔顶部的棱镜能在大雾中映出失落航线。",
                        "enabled": True,
                        "constant": True,
                    },
                    {
                        "id": 2,
                        "comment": "沉船暗礁区",
                        "keys": ["暗礁", "海图"],
                        "content": "港口外三海里处埋藏着旧帝国舰队残骸。",
                        "enabled": True,
                        "constant": False,
                    },
                ],
            },
        },
    }

    charx_buf = io.BytesIO()
    # 头像本身以 ZIP_STORED 写入，确保最终 .charx 包体严格 > 300 KiB（必然跨越 256 KiB 分块阈值）
    with zipfile.ZipFile(charx_buf, "w") as zf:
        zf.writestr("card.json", json.dumps(card_json, ensure_ascii=False), compress_type=zipfile.ZIP_DEFLATED)
        zf.writestr("assets/icon/main.png", avatar_png, compress_type=zipfile.ZIP_STORED)
    charx_bytes = charx_buf.getvalue()
    assert len(charx_bytes) > 350 * 1024

    async with GoRelayProcess(compiled_relay_binary) as relay:
        settings = Settings(
            workspace_dir=workspace,
            auth_token=auth_token,
            enable_scheduler=False,
            relay_enabled=True,
            relay_endpoint=relay.endpoint,
            relay_use_tls=False,
        )
        app = create_app(settings=settings)

        async with app.router.lifespan_context(app):
            rt = app.state.runtime
            await _wait_condition(
                lambda: rt.relay_adapter.status == "connected",
                timeout=8.0,
                desc="RelayAdapter 就绪",
            )
            server_id = rt.relay_identity_store.get_identity().server_id
            daemon_pub = rt.relay_identity_store.get_public_key_bytes()

            client = await E2EERelayClient.connect(
                relay.ws_base,
                server_id=server_id,
                daemon_public_key=daemon_pub,
            )
            try:
                auth_ok = await client.authenticate(auth_token)
                assert auth_ok["event_type"] == "auth_ok"

                content_type, multipart_body = _build_multipart_body(
                    fields=[("mode", "import_st")],
                    files=[("file", "xiyu_starport.charx", "application/octet-stream", charx_bytes)],
                )
                start_resp, sent_chunks = await client.http_request_chunked(
                    "POST",
                    "/api/v1/architect/session/start",
                    headers={
                        "content-type": content_type,
                        "content-length": str(len(multipart_body)),
                    },
                    body_bytes=multipart_body,
                    chunk_size=256 * 1024,
                    timeout=30.0,
                )
                assert sent_chunks >= 2
                assert start_resp.status == 200, start_resp.text()
                payload = start_resp.json()
                sess = payload["session"]
                assert sess["mode"] == "import_st"
                assert sess["stage"] == 1
                assert sess["has_avatar"] is True
                assert len(sess["worldbook_entries"]) == 2
                # 验证解析摘要中包含角色名与 charx 源格式
                assert "汐羽" in json.dumps(payload, ensure_ascii=False)

                # 通过隧道流式拉取构建师提取出的候选头像，验证与 .charx 内嵌 PNG 一致
                avatar_resp = await client.http_request("GET", "/api/v1/architect/avatar")
                assert avatar_resp.status == 200
                assert avatar_resp.streamed is True
                assert avatar_resp.headers.get("content-type", "").startswith("image/png")
                assert hashlib.sha256(avatar_resp.body).hexdigest() == avatar_sha256
            finally:
                await client.close()


# =============================================================================
# 5. 离线 /api/v1/sync 增量补拉与 http_abort 取消
# =============================================================================


async def test_e2e_offline_sync_catchup_and_http_abort(
    tmp_path: Path,
    compiled_relay_binary: Path,
) -> None:
    """验证客户端断线期间服务端事件落盘、重连经 Relay 增量补拉 /api/v1/sync 及 http_abort 取消稳定性。"""
    workspace = tmp_path / "ws_e2e_5"
    _seed_workspace_card(workspace, card_id="Card_E2E", name="艾琳")
    auth_token = "e2e-sync-abort-token-05"

    # 慢 LLM 驱动，用于触发在途请求后立即发送 http_abort
    slow_driver = _StreamingFakeDriver(delta_delay=0.35, segments=["慢速片段1", "慢速片段2", "慢速片段3"])

    async with GoRelayProcess(compiled_relay_binary) as relay:
        settings = Settings(
            workspace_dir=workspace,
            auth_token=auth_token,
            enable_scheduler=False,
            relay_enabled=True,
            relay_endpoint=relay.endpoint,
            relay_use_tls=False,
        )
        registry = LLMRegistry(
            fernet=settings.get_fernet(),
            drivers={"openai-completions": slow_driver},
        )
        app = create_app(settings=settings, llm_registry=registry)

        async with app.router.lifespan_context(app):
            rt = app.state.runtime
            await _wait_condition(
                lambda: rt.relay_adapter.status == "connected",
                timeout=8.0,
                desc="RelayAdapter 就绪",
            )
            server_id = rt.relay_identity_store.get_identity().server_id
            daemon_pub = rt.relay_identity_store.get_public_key_bytes()

            # 1) 首次连入记录当前 head_seq 与 epoch，随后主动断线
            client1 = await E2EERelayClient.connect(
                relay.ws_base,
                server_id=server_id,
                daemon_public_key=daemon_pub,
            )
            try:
                assert (await client1.authenticate(auth_token))["event_type"] == "auth_ok"
                sync0 = await client1.http_request("GET", "/api/v1/sync?after_seq=0")
                assert sync0.status == 200
                sync0_data = sync0.json()
                base_seq = int(sync0_data["head_seq"])
                sync_epoch = str(sync0_data["epoch"])
            finally:
                await client1.close()

            await _wait_condition(
                lambda: rt.ws_manager.active_relay_connection_count() == 0,
                timeout=5.0,
                desc="离线测试前旧客户端已断开",
            )

            # 2) 客户端离线期间，服务端产生 2 条新的持久化同步事件
            ev1 = await rt.ws_manager.emit_sync_event(
                rt.repo,
                "card_updated",
                {"reason": "offline_patch_1"},
                card_id="Card_E2E",
            )
            ev2 = await rt.ws_manager.emit_sync_event(
                rt.repo,
                "media_ready",
                {"media_id": "media_offline_002", "status": "ready"},
                card_id="Card_E2E",
            )
            assert ev2.seq_id > ev1.seq_id > base_seq

            # 3) 客户端重新经 Go Relay 建立新 E2EE 会话并补拉离线事件
            client2 = await E2EERelayClient.connect(
                relay.ws_base,
                server_id=server_id,
                daemon_public_key=daemon_pub,
            )
            try:
                assert (await client2.authenticate(auth_token))["event_type"] == "auth_ok"

                sync_after = await client2.http_request("GET", f"/api/v1/sync?after_seq={base_seq}")
                assert sync_after.status == 200
                sdata = sync_after.json()
                assert sdata["epoch"] == sync_epoch
                assert sdata["head_seq"] >= ev2.seq_id
                seqs = [int(item["seq_id"]) for item in sdata["events"]]
                assert ev1.seq_id in seqs
                assert ev2.seq_id in seqs
                types = [item["event_type"] for item in sdata["events"]]
                assert "card_updated" in types
                assert "media_ready" in types

                # 4) 验证 http_abort 取消：先对未完成的流式上传发 abort，再对在途慢请求发 abort
                abort_upload_id = client2.next_req_id("abort_up")
                await client2.send_json(
                    {
                        "type": "http_request_start",
                        "req_id": abort_upload_id,
                        "method": "POST",
                        "path": "/api/v1/media/upload",
                        "headers": {"content-type": "multipart/form-data; boundary=----AbortTest"},
                        "total_bytes": 1024 * 1024,
                    }
                )
                await client2.send_binary(
                    encode_tunnel_chunk(STREAM_KIND_REQ_CHUNK, 0, abort_upload_id, b"partial-data")
                )
                await client2.send_http_abort(abort_upload_id)

                # 再配置模型发起在途慢对话，立即 http_abort 取消
                await client2.http_request(
                    "POST",
                    "/api/v1/providers",
                    json_body={
                        "id": "slow_p",
                        "display_name": "Slow Provider",
                        "api_type": "openai-completions",
                        "base_url": "https://api.example.invalid/v1",
                        "api_key": "sk-slow-key",
                    },
                )
                await client2.http_request(
                    "POST",
                    "/api/v1/models",
                    json_body={
                        "provider_id": "slow_p",
                        "model_name": "slow-m",
                        "context_window": 32000,
                        "max_output_tokens": 1024,
                    },
                )
                await client2.http_request(
                    "PUT",
                    "/api/v1/model-slots/__global__",
                    json_body={"slots": [{"slot_name": "main", "model_id": "slow_p/slow-m"}]},
                )

                abort_turn_id = await client2.send_http_request(
                    "POST",
                    "/api/v1/cards/Card_E2E/turns",
                    json_body={"content": "这条慢请求将被中途取消"},
                    req_id="req_abort_turn",
                )
                await asyncio.sleep(0.08)
                await client2.send_http_abort(abort_turn_id)

                # 取消后等待短暂调度，确认通道不崩溃且后续请求立刻正常返回 200
                await asyncio.sleep(0.1)
                health_after_abort = await client2.http_request("GET", "/health")
                assert health_after_abort.status == 200
                assert health_after_abort.json() == {"status": "ok"}

                cards_after_abort = await client2.http_request("GET", "/api/v1/cards")
                assert cards_after_abort.status == 200
                assert any(c["id"] == "Card_E2E" for c in cards_after_abort.json())
            finally:
                await client2.close()


# =============================================================================
# 6. 故障恢复、密钥轮换吊销与 pairing-offer URI 一致性（R4）
# =============================================================================


async def test_e2e_relay_restart_identity_rotation_and_pairing_offer(
    tmp_path: Path,
    compiled_relay_binary: Path,
) -> None:
    """验证 pairing-offer URI 一键连接、Go Relay 重启自动重连恢复以及密钥轮换吊销旧会话与旧公钥。"""
    workspace = tmp_path / "ws_e2e_6"
    _seed_workspace_card(workspace, card_id="Card_E2E", name="艾琳")
    auth_token = "e2e-r4-recovery-token+06/="

    async with GoRelayProcess(compiled_relay_binary) as relay:
        settings = Settings(
            workspace_dir=workspace,
            auth_token=auth_token,
            enable_scheduler=False,
            relay_enabled=True,
            relay_endpoint=relay.endpoint,
            relay_use_tls=False,
        )
        app = create_app(settings=settings)

        async with app.router.lifespan_context(app):
            rt = app.state.runtime
            await _wait_condition(
                lambda: rt.relay_adapter.status == "connected",
                timeout=8.0,
                desc="初始 RelayAdapter 连接 Go Relay",
            )

            # 通过进程内 ASGI 客户端获取 pairing-offer（模拟桌面 Web 端展示二维码给手机扫码）
            transport = httpx.ASGITransport(app=app)
            api_headers = {"Authorization": f"Bearer {auth_token}"}
            async with httpx.AsyncClient(transport=transport, base_url="http://local.test") as local_api:
                # 6a) 配对 URI 一致性验证：直接从 traveler://pair?... 解析参数一键连接 Go Relay
                offer_resp = await local_api.get(
                    "/api/v1/relay/pairing-offer",
                    headers=api_headers,
                    params={"mode": "relay", "include_token": "1", "name": "DesktopE2E"},
                )
                assert offer_resp.status_code == 200
                uri = offer_resp.json()["uri"]
                parsed_uri = urlsplit(uri)
                assert parsed_uri.scheme == "traveler"
                assert parsed_uri.netloc == "pair"
                qs = parse_qs(parsed_uri.query)
                assert qs["mode"] == ["relay"]
                assert qs["sec"] == ["protected"]

                parsed_relay_url = qs["relay"][0]
                parsed_sid = qs["sid"][0]
                parsed_pk_b64 = qs["pk"][0]
                parsed_token = qs["token"][0]
                parsed_pk_bytes = validate_x25519_public_key_b64(parsed_pk_b64)
                assert parsed_token == auth_token

                client_paired = await E2EERelayClient.connect(
                    parsed_relay_url,
                    server_id=parsed_sid,
                    daemon_public_key=parsed_pk_bytes,
                )
                try:
                    assert (await client_paired.authenticate(parsed_token))["event_type"] == "auth_ok"
                    cards_resp = await client_paired.http_request("GET", "/api/v1/cards")
                    assert cards_resp.status == 200
                    assert any(c["id"] == "Card_E2E" for c in cards_resp.json())

                    # 6b) Go Relay 进程重启自动恢复：终止旧进程 -> 原客户端断开 -> 同端口拉起 -> 自动重连
                    await relay.stop()
                    with pytest.raises(ConnectionClosed):
                        await asyncio.wait_for(client_paired.ws.recv(), timeout=5.0)
                finally:
                    await client_paired.close()

                await _wait_condition(
                    lambda: rt.relay_adapter.status != "connected",
                    timeout=5.0,
                    desc="Relay 停机后 RelayAdapter 离开 connected 状态",
                )

                # 在同一端口重新启动 Go Relay，等待 RelayAdapter 按退避自动重连恢复
                await relay.start()
                await _wait_condition(
                    lambda: rt.relay_adapter.status == "connected",
                    timeout=12.0,
                    desc="Go Relay 重启后 RelayAdapter 自动重连恢复 connected",
                )

                # 重启恢复后，新客户端连入并正常查询角色卡
                client_reconnected = await E2EERelayClient.connect(
                    parsed_relay_url,
                    server_id=parsed_sid,
                    daemon_public_key=parsed_pk_bytes,
                )
                try:
                    assert (await client_reconnected.authenticate(parsed_token))["event_type"] == "auth_ok"
                    rec_cards = await client_reconnected.http_request("GET", "/api/v1/cards")
                    assert rec_cards.status == 200
                    assert any(c["id"] == "Card_E2E" for c in rec_cards.json())

                    # 6c) 密钥轮换吊销旧会话：在客户端在线时调用 rotate-identity
                    old_sid = parsed_sid
                    old_pk_bytes = parsed_pk_bytes

                    rotate_resp = await local_api.post(
                        "/api/v1/relay/rotate-identity",
                        headers=api_headers,
                        json={"rotate_server_id": True, "rotate_keypair": True},
                    )
                    assert rotate_resp.status_code == 200
                    rot_data = rotate_resp.json()
                    new_sid = rot_data["server_id"]
                    new_pk_b64 = rot_data["public_key_b64"]
                    assert new_sid != old_sid
                    assert new_pk_b64 != parsed_pk_b64

                    # 旧在线客户端必须被踢下线断开
                    with pytest.raises(ConnectionClosed):
                        await asyncio.wait_for(client_reconnected.ws.recv(), timeout=5.0)
                finally:
                    await client_reconnected.close()

                # 等待后端使用新 server_id 重新连上 Go Relay
                await _wait_condition(
                    lambda: rt.relay_adapter.status == "connected",
                    timeout=8.0,
                    desc="轮换身份后 RelayAdapter 用新 server_id 重连 Go Relay",
                )

                # 使用新 server_id + 旧公钥尝试握手 -> 后端 Noise_NK 解密失败，必须拒绝断开
                with pytest.raises((ConnectionClosed, TimeoutError, Exception)):
                    stale_client = await E2EERelayClient.connect(
                        relay.ws_base,
                        server_id=new_sid,
                        daemon_public_key=old_pk_bytes,
                        handshake_timeout=4.0,
                    )
                    await stale_client.close()

                # 通过最新 pairing-offer 获取新身份参数并立即恢复通信
                new_offer = await local_api.get(
                    "/api/v1/relay/pairing-offer",
                    headers=api_headers,
                    params={"mode": "relay", "include_token": "1"},
                )
                assert new_offer.status_code == 200
                new_qs = parse_qs(urlsplit(new_offer.json()["uri"]).query)
                assert new_qs["sid"][0] == new_sid
                assert new_qs["pk"][0] == new_pk_b64

                new_client = await E2EERelayClient.connect(
                    new_qs["relay"][0],
                    server_id=new_qs["sid"][0],
                    daemon_public_key=validate_x25519_public_key_b64(new_qs["pk"][0]),
                )
                try:
                    assert (await new_client.authenticate(new_qs["token"][0]))["event_type"] == "auth_ok"
                    ok_cards = await new_client.http_request("GET", "/api/v1/cards")
                    assert ok_cards.status == 200
                    assert any(c["id"] == "Card_E2E" for c in ok_cards.json())
                finally:
                    await new_client.close()


# =============================================================================
# 7. 三方跨语言真实线缆互操作验证：官方 paseo TS <-> Go Relay <-> Python Backend
# =============================================================================


_PASEO_TS_INTEROP_RUNNER = r"""
import crypto from "node:crypto";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const [relayWsBase, serverId, daemonPublicKeyB64, authToken, paseoSrcDir, tsCompilerPath] = process.argv.slice(2);

if (!relayWsBase || !serverId || !daemonPublicKeyB64 || !paseoSrcDir || !tsCompilerPath) {
  throw new Error("缺少必要的跨语言互操作运行参数");
}

const require = createRequire(import.meta.url);
const ts = require(tsCompilerPath);

// 使用 Node 内置 node:crypto 提供官方 paseo TS 源码所需的底层加密原语（零外部依赖安装）
const SHIM_SOURCES = {
  "virtual:@noble/curves/ed25519.js": `
import crypto from "node:crypto";
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function privObj(raw) {
  const buf = Buffer.from(raw);
  if (buf.length !== 32) throw new Error("invalid x25519 secret key length");
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, buf]), format: "der", type: "pkcs8" });
}
function pubObj(raw) {
  const buf = Buffer.from(raw);
  if (buf.length !== 32) throw new Error("invalid x25519 public key length");
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, buf]), format: "der", type: "spki" });
}

export const x25519 = {
  utils: {
    randomSecretKey() {
      return new Uint8Array(crypto.randomBytes(32));
    },
  },
  getPublicKey(secretKey) {
    const pubDer = crypto.createPublicKey(privObj(secretKey)).export({ format: "der", type: "spki" });
    return new Uint8Array(pubDer.subarray(pubDer.length - 32));
  },
  getSharedSecret(secretKey, publicKey) {
    const shared = crypto.diffieHellman({
      privateKey: privObj(secretKey),
      publicKey: pubObj(publicKey),
    });
    return new Uint8Array(shared);
  },
};
`,
  "virtual:@noble/ciphers/chacha.js": `
import crypto from "node:crypto";

export function chacha20poly1305(key, nonce, aad) {
  const keyBuf = Buffer.from(key);
  const nonceBuf = Buffer.from(nonce);
  const aadBuf = aad ? Buffer.from(aad) : Buffer.alloc(0);
  return {
    encrypt(plaintext) {
      const cipher = crypto.createCipheriv("chacha20-poly1305", keyBuf, nonceBuf, { authTagLength: 16 });
      if (aadBuf.length > 0) cipher.setAAD(aadBuf);
      const out = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final(), cipher.getAuthTag()]);
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    },
    decrypt(ciphertext) {
      const buf = Buffer.from(ciphertext);
      if (buf.length < 16) throw new Error("ciphertext too short");
      const ct = buf.subarray(0, buf.length - 16);
      const tag = buf.subarray(buf.length - 16);
      const decipher = crypto.createDecipheriv("chacha20-poly1305", keyBuf, nonceBuf, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      if (aadBuf.length > 0) decipher.setAAD(aadBuf);
      const out = Buffer.concat([decipher.update(ct), decipher.final()]);
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    },
  };
}
`,
  "virtual:@noble/hashes/sha2.js": `
import crypto from "node:crypto";
export function sha256(data) {
  const digest = crypto.createHash("sha256").update(Buffer.from(data)).digest();
  return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength);
}
`,
  "virtual:@noble/hashes/hmac.js": `
import crypto from "node:crypto";
export function hmac(_hashFn, key, message) {
  const digest = crypto.createHmac("sha256", Buffer.from(key)).update(Buffer.from(message)).digest();
  return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength);
}
`,
  "virtual:base64-js": `
export function fromByteArray(bytes) {
  return Buffer.from(bytes).toString("base64");
}
export function toByteArray(b64) {
  const buf = Buffer.from(b64, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}
`,
  "virtual:tweetnacl": `
import crypto from "node:crypto";
import { x25519 } from "@noble/curves/ed25519.js";

const nacl = {
  box: {
    nonceLength: 24,
    publicKeyLength: 32,
    secretKeyLength: 32,
    sharedKeyLength: 32,
    keyPair() {
      const secretKey = x25519.utils.randomSecretKey();
      const publicKey = x25519.getPublicKey(secretKey);
      return { publicKey, secretKey };
    },
    before(publicKey, secretKey) {
      return x25519.getSharedSecret(secretKey, publicKey);
    },
    after() {
      throw new Error("protected 模式测试不应进入 legacy nacl.box.after");
    },
    open: {
      after() {
        throw new Error("protected 模式测试不应进入 legacy nacl.box.open.after");
      },
    },
  },
  scalarMult(secretKey, publicKey) {
    return x25519.getSharedSecret(secretKey, publicKey);
  },
  verify(a, b) {
    if (a.byteLength !== b.byteLength) return false;
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  },
  randomBytes(n) {
    return new Uint8Array(crypto.randomBytes(n));
  },
  setPRNG() {},
};
export default nacl;
`,
};

const SHIM_MAP = new Map([
  ["@noble/curves/ed25519.js", "virtual:@noble/curves/ed25519.js"],
  ["@noble/ciphers/chacha.js", "virtual:@noble/ciphers/chacha.js"],
  ["@noble/hashes/sha2.js", "virtual:@noble/hashes/sha2.js"],
  ["@noble/hashes/hmac.js", "virtual:@noble/hashes/hmac.js"],
  ["base64-js", "virtual:base64-js"],
  ["tweetnacl", "virtual:tweetnacl"],
]);

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (SHIM_MAP.has(specifier)) {
      return { url: SHIM_MAP.get(specifier), shortCircuit: true };
    }
    if (context.parentURL && context.parentURL.startsWith("file:") && specifier.endsWith(".js")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const tsCandidate = path.resolve(parentDir, specifier.slice(0, -3) + ".ts");
      if (fs.existsSync(tsCandidate)) {
        return { url: pathToFileURL(tsCandidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (Object.prototype.hasOwnProperty.call(SHIM_SOURCES, url)) {
      return { format: "module", source: SHIM_SOURCES[url], shortCircuit: true };
    }
    if (url.startsWith("file:") && url.endsWith(".ts")) {
      const filePath = fileURLToPath(url);
      const raw = fs.readFileSync(filePath, "utf8");
      const transpiled = ts.transpileModule(raw, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          verbatimModuleSyntax: false,
        },
      });
      return { format: "module", source: transpiled.outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const secureChannelUrl = pathToFileURL(path.join(paseoSrcDir, "secure-channel.ts")).href;
const { openClientSecureChannel } = await import(secureChannelUrl);

const wsUrl = `${relayWsBase.replace(/\/+$/, "")}/ws?role=client&v=2&serverId=${encodeURIComponent(serverId)}`;

const result = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("三方跨语言互操作测试超时")), 15000);
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";

  const transport = {
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      if (typeof data === "string") {
        ws.send(data);
      } else {
        ws.send(new Uint8Array(data));
      }
    },
    close(code = 1000, reason = "") {
      ws.close(code, reason);
    },
  };

  ws.addEventListener("message", (ev) => {
    const isBinary = typeof ev.data !== "string";
    transport.onmessage?.({ data: ev.data, isBinary });
  });
  ws.addEventListener("close", (ev) => {
    transport.onclose?.(ev.code, ev.reason || "");
  });
  ws.addEventListener("error", () => {
    const err = new Error("WebSocket transport error");
    transport.onerror?.(err);
  });

  const inboundQueue = [];
  const waiters = [];
  function pushInbound(item) {
    if (waiters.length > 0) {
      const w = waiters.shift();
      w(item);
    } else {
      inboundQueue.push(item);
    }
  }
  function nextInbound() {
    if (inboundQueue.length > 0) {
      return Promise.resolve(inboundQueue.shift());
    }
    return new Promise((res) => waiters.push(res));
  }

  ws.addEventListener("open", async () => {
    try {
      let channel = null;
      const opened = new Promise((res, rej) => {
        openClientSecureChannel(transport, {
          daemonPublicKeyB64,
          minimumMode: "protected",
          events: {
            onopen: () => res(),
            onmessage: (data) => pushInbound(data),
            onerror: (err) => rej(err),
            onclose: (code, reason) => rej(new Error(`channel closed unexpectedly: ${code} ${reason}`)),
          },
        }).then((ch) => {
          channel = ch;
        }, rej);
      });

      await opened;
      const mode = channel.securityMode();

      const receivedEvents = [];
      async function waitHttpResponse(reqId) {
        while (true) {
          const raw = await nextInbound();
          const msg = JSON.parse(String(raw));
          if (msg.kind === "http_response" && msg.req_id === reqId) {
            return msg;
          }
          receivedEvents.push(msg);
        }
      }

      // 1. 通道二次 auth 认证
      await channel.send(JSON.stringify({ type: "auth", token: authToken }));
      const authRaw = await nextInbound();
      const authMsg = JSON.parse(String(authRaw));

      // 2. 通过加密隧道请求 GET /health
      await channel.send(JSON.stringify({
        type: "http_request",
        req_id: "ts_req_health",
        method: "GET",
        path: "/health",
        headers: { accept: "application/json" },
        body_encoding: "none",
      }));
      const healthMsg = await waitHttpResponse("ts_req_health");

      // 3. 通过加密隧道请求 GET /api/v1/cards
      await channel.send(JSON.stringify({
        type: "http_request",
        req_id: "ts_req_cards",
        method: "GET",
        path: "/api/v1/cards",
        headers: { accept: "application/json" },
        body_encoding: "none",
      }));
      const cardsMsg = await waitHttpResponse("ts_req_cards");

      // 4. 跨 65513 字节边界的多块 ProtectedRecord 往返测试（> 80 KiB UTF-8 写入与读回）
      const largeContent = "跨语言多块ProtectedRecord验证_".repeat(3500);
      const expectedHash = crypto.createHash("sha256").update(largeContent, "utf8").digest("hex");
      await channel.send(JSON.stringify({
        type: "http_request",
        req_id: "ts_req_put_large",
        method: "PUT",
        path: "/api/v1/cards/Card_E2E/files/MainAgentWorkSpace/USER.md",
        headers: { "content-type": "application/json" },
        body_encoding: "utf8",
        body: JSON.stringify({ content: largeContent }),
      }));
      const putMsg = await waitHttpResponse("ts_req_put_large");

      await channel.send(JSON.stringify({
        type: "http_request",
        req_id: "ts_req_get_large",
        method: "GET",
        path: "/api/v1/cards/Card_E2E/files/MainAgentWorkSpace/USER.md",
        headers: { accept: "application/json" },
        body_encoding: "none",
      }));
      const getMsg = await waitHttpResponse("ts_req_get_large");
      const readBackContent = JSON.parse(getMsg.body).content;
      const actualHash = crypto.createHash("sha256").update(readBackContent, "utf8").digest("hex");

      clearTimeout(timer);
      channel.close(1000, "interop done");
      resolve({
        securityMode: mode,
        authEventType: authMsg.event_type,
        healthStatus: healthMsg.status,
        healthBody: JSON.parse(healthMsg.body),
        cardsStatus: cardsMsg.status,
        cardsCount: JSON.parse(cardsMsg.body).length,
        cardIds: JSON.parse(cardsMsg.body).map((c) => c.id),
        putStatus: putMsg.status,
        getStatus: getMsg.status,
        syncEventTypes: receivedEvents.filter((e) => e.kind === "sync").map((e) => e.event_type),
        largePayloadBytes: Buffer.byteLength(largeContent, "utf8"),
        largeSha256Match: actualHash === expectedHash,
      });
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
});

process.stdout.write(JSON.stringify(result) + "\n");
process.exit(0);
"""


async def test_e2e_cross_language_paseo_ts_client_go_relay_python_backend(
    tmp_path: Path,
    compiled_relay_binary: Path,
) -> None:
    """三方真实线缆互操作：直接运行官方 paseo TS 协议栈 <-> Go Traveler-relay <-> Python Traveler-backend。"""
    node_bin = shutil.which("node")
    assert node_bin is not None, "测试环境未找到 node"
    assert (PASEO_RELAY_SRC_DIR / "secure-channel.ts").is_file(), (
        f"未找到官方 paseo TS 协议栈源码: {PASEO_RELAY_SRC_DIR}"
    )
    assert LOCAL_TS_COMPILER.is_file(), f"未找到本地 TypeScript 编译器: {LOCAL_TS_COMPILER}"

    workspace = tmp_path / "ws_e2e_7"
    _seed_workspace_card(workspace, card_id="Card_E2E", name="跨语言测试卡")
    auth_token = "e2e-paseo-ts-interop-07"

    runner_script = tmp_path / "paseo_ts_interop_client.mjs"
    runner_script.write_text(_PASEO_TS_INTEROP_RUNNER, encoding="utf-8")

    async with GoRelayProcess(compiled_relay_binary) as relay:
        settings = Settings(
            workspace_dir=workspace,
            auth_token=auth_token,
            enable_scheduler=False,
            relay_enabled=True,
            relay_endpoint=relay.endpoint,
            relay_use_tls=False,
        )
        app = create_app(settings=settings)

        async with app.router.lifespan_context(app):
            rt = app.state.runtime
            await _wait_condition(
                lambda: rt.relay_adapter.status == "connected",
                timeout=8.0,
                desc="RelayAdapter 连接 Go Relay",
            )
            identity = rt.relay_identity_store.get_identity()

            proc = await asyncio.create_subprocess_exec(
                node_bin,
                str(runner_script),
                relay.ws_base,
                identity.server_id,
                identity.public_key_b64,
                auth_token,
                str(PASEO_RELAY_SRC_DIR),
                str(LOCAL_TS_COMPILER),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                stdout_bytes, stderr_bytes = await asyncio.wait_for(proc.communicate(), timeout=25.0)
            except TimeoutError:
                proc.kill()
                await proc.wait()
                raise

            stdout_text = stdout_bytes.decode("utf-8", errors="replace").strip()
            stderr_text = stderr_bytes.decode("utf-8", errors="replace").strip()
            assert proc.returncode == 0, (
                f"官方 paseo TS 客户端执行失败 (rc={proc.returncode}):\n"
                f"STDOUT:\n{stdout_text}\nSTDERR:\n{stderr_text}"
            )

            # 取最后一行 JSON 避免 Node 偶发 experimental 警告干扰
            last_line = stdout_text.splitlines()[-1]
            res = json.loads(last_line)
            assert res["securityMode"] == "protected"
            assert res["authEventType"] == "auth_ok"
            assert res["healthStatus"] == 200
            assert res["healthBody"] == {"status": "ok"}
            assert res["cardsStatus"] == 200
            assert res["cardsCount"] == 1
            assert "Card_E2E" in res["cardIds"]
            assert res["putStatus"] == 200
            assert res["getStatus"] == 200
            assert "card_updated" in res["syncEventTypes"]
            assert res["largePayloadBytes"] > 80_000
            assert res["largeSha256Match"] is True
