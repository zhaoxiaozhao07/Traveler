"""HTTP-over-WS ASGI 进程内隧道（单帧、二进制分块流、取消、限流与安全护栏）单元测试。"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import time
from typing import Any

import pytest
from fastapi import FastAPI, File, Header, Request, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse, Response, StreamingResponse

from app.transport.asgi_tunnel import (
    CHUNK_FLAG_ABORT,
    CHUNK_FLAG_EOF,
    MAX_CONCURRENT_REQUESTS,
    MAX_TUNNEL_UPLOAD_BYTES,
    SINGLE_FRAME_THRESHOLD_BYTES,
    STREAM_CHUNK_SIZE,
    STREAM_KIND_REQ_CHUNK,
    STREAM_KIND_RES_CHUNK,
    TUNNEL_MAGIC,
    ASGITunnelExecutor,
    decode_tunnel_chunk,
    encode_tunnel_chunk,
    validate_tunnel_path,
)
from app.transport.relay_adapter import TransportKind


class RecordingChannel:
    """记录全部出站 JSON 帧与二进制帧的内存测试通道。"""

    def __init__(self, channel_id: str = "tunnel-test-ch") -> None:
        self.channel_id = channel_id
        self.transport_kind: TransportKind = "relay_e2ee"
        self.max_frame_bytes = 32 * 1024 * 1024 - 14
        self.json_frames: list[dict[str, Any]] = []
        self.binary_frames: list[bytes] = []
        self.closed = False
        self._event = asyncio.Event()

    async def send_json(self, payload: dict[str, Any]) -> None:
        if self.closed:
            raise RuntimeError("channel closed")
        self.json_frames.append(payload)
        self._event.set()

    async def send_bytes(self, data: bytes) -> None:
        if self.closed:
            raise RuntimeError("channel closed")
        self.binary_frames.append(bytes(data))
        self._event.set()

    async def close(self, code: int = 1000, reason: str = "") -> None:
        _ = (code, reason)
        self.closed = True
        self._event.set()

    def is_open(self) -> bool:
        return not self.closed

    async def wait_for(self, predicate: Any, *, timeout: float = 5.0) -> None:
        """等待直到通道满足指定条件，超时则失败。"""
        deadline = time.monotonic() + timeout
        while not predicate():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("等待通道期望响应超时")
            self._event.clear()
            if predicate():
                return
            await asyncio.wait_for(self._event.wait(), timeout=remaining)

    def get_single_response(self, req_id: str) -> dict[str, Any] | None:
        for frame in self.json_frames:
            if frame.get("kind") == "http_response" and frame.get("req_id") == req_id:
                return frame
        return None

    def get_stream_response_start(self, req_id: str) -> dict[str, Any] | None:
        for frame in self.json_frames:
            if frame.get("kind") == "http_response_start" and frame.get("req_id") == req_id:
                return frame
        return None

    def get_response_chunks(self, req_id: str) -> list[tuple[int, bytes]]:
        chunks: list[tuple[int, bytes]] = []
        for raw in self.binary_frames:
            kind, flags, rid, data = decode_tunnel_chunk(raw)
            if kind == STREAM_KIND_RES_CHUNK and rid == req_id:
                chunks.append((flags, data))
        return chunks


def _build_test_app() -> tuple[FastAPI, dict[str, Any]]:
    """构造覆盖各类响应、multipart 大上传、慢流与鉴权头检查的真实 FastAPI 应用。"""
    app = FastAPI()
    state: dict[str, Any] = {
        "gate": asyncio.Event(),
        "slow_cancelled": False,
        "slow_started": asyncio.Event(),
    }

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/api/v1/echo-auth")
    async def echo_auth(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        return {"authorization": authorization}

    @app.post("/api/v1/items")
    async def create_item(request: Request) -> JSONResponse:
        body = await request.json()
        return JSONResponse(
            {"created": True, "echo": body, "query": dict(request.query_params)},
            status_code=201,
        )

    @app.post("/api/v1/upload-multipart")
    async def upload_multipart(file: UploadFile = File(...)) -> dict[str, Any]:
        hasher = hashlib.sha256()
        total = 0
        while True:
            chunk = await file.read(128 * 1024)
            if not chunk:
                break
            hasher.update(chunk)
            total += len(chunk)
        return {
            "filename": file.filename,
            "size": total,
            "sha256": hasher.hexdigest(),
        }

    @app.post("/api/v1/upload-raw")
    async def upload_raw(request: Request) -> dict[str, Any]:
        hasher = hashlib.sha256()
        total = 0
        async for chunk in request.stream():
            hasher.update(chunk)
            total += len(chunk)
        return {"size": total, "sha256": hasher.hexdigest()}

    @app.get("/api/v1/media/png")
    async def download_png() -> Response:
        # 700 KiB 伪造 PNG 二进制内容，跨越 3 个 256 KiB 分块
        payload = b"\x89PNG\r\n\x1a\n" + bytes((i * 31 + 7) & 0xFF for i in range(700 * 1024))
        return Response(content=payload, media_type="image/png")

    @app.get("/api/v1/media/empty-bin")
    async def download_empty_bin() -> Response:
        return Response(content=b"", media_type="application/octet-stream")

    @app.get("/api/v1/large-text")
    async def download_large_text() -> PlainTextResponse:
        return PlainTextResponse("A" * (SINGLE_FRAME_THRESHOLD_BYTES + 1024))

    @app.get("/api/v1/non-utf8-small")
    async def download_non_utf8_small() -> Response:
        return Response(content=b"\xff\xfe\xfd\x80\x81", media_type="application/custom-bin")

    @app.get("/api/v1/slow-stream")
    async def slow_stream() -> StreamingResponse:
        async def _gen():
            state["slow_started"].set()
            try:
                for idx in range(20):
                    yield f"chunk-{idx}-".encode("ascii") + b"X" * (STREAM_CHUNK_SIZE)
                    await asyncio.sleep(0.2)
            except asyncio.CancelledError:
                state["slow_cancelled"] = True
                raise

        return StreamingResponse(_gen(), media_type="application/octet-stream")

    @app.get("/api/v1/gated")
    async def gated() -> dict[str, str]:
        await state["gate"].wait()
        return {"released": "yes"}

    @app.get("/api/v1/delay")
    async def delay() -> dict[str, str]:
        await asyncio.sleep(0.45)
        return {"delayed": "done"}

    return app, state


# =============================================================================
# 1. 分块编解码与路径白名单单测
# =============================================================================


def test_tunnel_chunk_codec_and_path_whitelist() -> None:
    """验证 'TR' 二进制分块帧编解码及路径白名单严格拦截越权路径。"""
    encoded = encode_tunnel_chunk(STREAM_KIND_REQ_CHUNK, CHUNK_FLAG_EOF, "req_01", b"hello-bin")
    assert encoded.startswith(TUNNEL_MAGIC)
    assert decode_tunnel_chunk(encoded) == (STREAM_KIND_REQ_CHUNK, CHUNK_FLAG_EOF, "req_01", b"hello-bin")

    with pytest.raises(ValueError):
        encode_tunnel_chunk(0x99, 0, "req_01", b"")
    with pytest.raises(ValueError):
        encode_tunnel_chunk(STREAM_KIND_REQ_CHUNK, 0x04, "req_01", b"")
    with pytest.raises(ValueError):
        encode_tunnel_chunk(STREAM_KIND_REQ_CHUNK, 0, "x" * 65, b"")
    with pytest.raises(ValueError):
        decode_tunnel_chunk(b"XX\x01\x01\x03abc")

    # 合法路径
    assert validate_tunnel_path("/health") == "/health"
    assert validate_tunnel_path("/api/v1") == "/api/v1"
    assert validate_tunnel_path("/api/v1/cards/Card_1/turns?debug=0") == "/api/v1/cards/Card_1/turns?debug=0"

    # 非法越权路径全部拒绝
    for bad_path in (
        "",
        "api/v1/cards",
        "//evil.com/api/v1/cards",
        "http://127.0.0.1/api/v1/cards",
        "/ws",
        "/ws?token=abc",
        "/api/v1/../ws",
        "/api/v1/%2e%2e/ws",
        "/api/v1/%252e%252e/ws",
        "/api/v1\\cards",
        "/api/v1/cards\x00evil",
        "/metrics",
        "/",
    ):
        with pytest.raises(ValueError):
            validate_tunnel_path(bad_path)


# =============================================================================
# 2. 单帧 JSON、Bearer Token 自动注入、路径拦截与非阻塞并发
# =============================================================================


async def test_single_frame_json_auth_injection_and_non_blocking() -> None:
    """验证单帧 GET/POST、Bearer Token 自动继承与不覆盖、越权拦截以及慢请求不阻塞主循环。"""
    app, _ = _build_test_app()
    ch = RecordingChannel()
    executor = ASGITunnelExecutor(app, auth_token_provider=lambda: "secret-rp-token")
    session = executor.create_session(ch, authenticated=True)

    try:
        # 1. GET /health
        await session.handle_http_request({"type": "http_request", "req_id": "r1", "method": "GET", "path": "/health"})
        await ch.wait_for(lambda: ch.get_single_response("r1") is not None)
        res1 = ch.get_single_response("r1")
        assert res1 is not None and res1["status"] == 200
        assert json.loads(res1["body"]) == {"status": "ok"}

        # 2. POST JSON（utf8 与 base64）
        await session.handle_http_request(
            {
                "type": "http_request",
                "req_id": "r2",
                "method": "POST",
                "path": "/api/v1/items?page=2",
                "headers": {"content-type": "application/json"},
                "body_encoding": "utf8",
                "body": json.dumps({"name": "莱拉"}),
            }
        )
        await ch.wait_for(lambda: ch.get_single_response("r2") is not None)
        res2 = ch.get_single_response("r2")
        assert res2 is not None and res2["status"] == 201
        assert json.loads(res2["body"]) == {"created": True, "echo": {"name": "莱拉"}, "query": {"page": "2"}}

        b64_body = base64.b64encode(json.dumps({"ok": 1}).encode("utf-8")).decode("ascii")
        await session.handle_http_request(
            {
                "type": "http_request",
                "req_id": "r2b",
                "method": "POST",
                "path": "/api/v1/items",
                "headers": {"content-type": "application/json"},
                "body_encoding": "base64",
                "body": b64_body,
            }
        )
        await ch.wait_for(lambda: ch.get_single_response("r2b") is not None)
        assert ch.get_single_response("r2b")["status"] == 201  # type: ignore[index]

        # 3. Bearer Token 自动注入（无头时自动补齐，已有头时保留原值）
        await session.handle_http_request({"type": "http_request", "req_id": "r3", "method": "GET", "path": "/api/v1/echo-auth"})
        await session.handle_http_request(
            {
                "type": "http_request",
                "req_id": "r4",
                "method": "GET",
                "path": "/api/v1/echo-auth",
                "headers": {"Authorization": "Bearer custom-token"},
            }
        )
        await ch.wait_for(lambda: ch.get_single_response("r3") is not None and ch.get_single_response("r4") is not None)
        assert json.loads(ch.get_single_response("r3")["body"])["authorization"] == "Bearer secret-rp-token"  # type: ignore[index]
        assert json.loads(ch.get_single_response("r4")["body"])["authorization"] == "Bearer custom-token"  # type: ignore[index]

        # 4. 越权路径（/ws、..）立即返回 400
        await session.handle_http_request({"type": "http_request", "req_id": "r_ws", "method": "GET", "path": "/ws"})
        await session.handle_http_request({"type": "http_request", "req_id": "r_trav", "method": "GET", "path": "/api/v1/../health"})
        await ch.wait_for(lambda: ch.get_single_response("r_ws") is not None and ch.get_single_response("r_trav") is not None)
        assert ch.get_single_response("r_ws")["status"] == 400  # type: ignore[index]
        assert ch.get_single_response("r_trav")["status"] == 400  # type: ignore[index]

        # 5. 非阻塞并发验证：先发 0.45s 慢请求，再发快速请求，快速请求应在远短于 0.45s 内完成
        started = time.monotonic()
        await session.handle_http_request({"type": "http_request", "req_id": "r_slow", "method": "GET", "path": "/api/v1/delay"})
        await session.handle_http_request({"type": "http_request", "req_id": "r_fast", "method": "GET", "path": "/health"})
        await ch.wait_for(lambda: ch.get_single_response("r_fast") is not None)
        fast_elapsed = time.monotonic() - started
        assert fast_elapsed < 0.25
        await ch.wait_for(lambda: ch.get_single_response("r_slow") is not None)
        assert ch.get_single_response("r_slow")["status"] == 200  # type: ignore[index]
    finally:
        await session.close()


async def test_unauthenticated_session_does_not_inject_token() -> None:
    """验证未认证会话绝不自动注入服务端 Bearer Token。"""
    app, _ = _build_test_app()
    ch = RecordingChannel()
    executor = ASGITunnelExecutor(app, auth_token_provider=lambda: "secret-rp-token")
    session = executor.create_session(ch, authenticated=False)
    try:
        await session.handle_http_request({"type": "http_request", "req_id": "u1", "method": "GET", "path": "/api/v1/echo-auth"})
        await ch.wait_for(lambda: ch.get_single_response("u1") is not None)
        assert json.loads(ch.get_single_response("u1")["body"])["authorization"] is None  # type: ignore[index]
    finally:
        await session.close()


# =============================================================================
# 3. 大文件流式上传（>1 MiB multipart）与多媒体/大响应流式下载
# =============================================================================


async def test_streaming_multipart_upload_over_1mb() -> None:
    """验证模式二超过 1 MiB 的 multipart/form-data 分块上传经由有界队列逐字节无损抵达 FastAPI。"""
    app, _ = _build_test_app()
    ch = RecordingChannel()
    executor = ASGITunnelExecutor(app)
    session = executor.create_session(ch)

    try:
        # 构造 1.25 MiB 的 multipart/form-data 请求体
        file_bytes = bytes((i * 17 + 5) & 0xFF for i in range(1280 * 1024))
        expected_sha256 = hashlib.sha256(file_bytes).hexdigest()
        boundary = "----TravelerBoundaryTest987654"
        multipart_body = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="card.charx"\r\n'
            f"Content-Type: application/octet-stream\r\n\r\n"
        ).encode() + file_bytes + f"\r\n--{boundary}--\r\n".encode()

        await session.handle_http_request_start(
            {
                "type": "http_request_start",
                "req_id": "up_1mb",
                "method": "POST",
                "path": "/api/v1/upload-multipart",
                "headers": {
                    "content-type": f"multipart/form-data; boundary={boundary}",
                    "content-length": str(len(multipart_body)),
                },
                "total_bytes": len(multipart_body),
            }
        )

        # 按 256 KiB 切片发送 REQ_CHUNK，末帧带 EOF
        offset = 0
        total = len(multipart_body)
        while offset < total:
            piece = multipart_body[offset : offset + STREAM_CHUNK_SIZE]
            offset += len(piece)
            flags = CHUNK_FLAG_EOF if offset >= total else 0
            consumed = await session.handle_binary_frame(
                encode_tunnel_chunk(STREAM_KIND_REQ_CHUNK, flags, "up_1mb", piece)
            )
            assert consumed is True

        # 非 'TR' 魔数二进制帧应返回 False
        assert await session.handle_binary_frame(b"NOPE-DATA") is False

        await ch.wait_for(lambda: ch.get_single_response("up_1mb") is not None)
        res = ch.get_single_response("up_1mb")
        assert res is not None and res["status"] == 200
        body = json.loads(res["body"])
        assert body["filename"] == "card.charx"
        assert body["size"] == len(file_bytes)
        assert body["sha256"] == expected_sha256
    finally:
        await session.close()


async def test_streaming_downloads_image_empty_large_text_and_binary() -> None:
    """验证图片、空二进制、超 256 KiB 文本与非 UTF-8 二进制响应均按模式二流式切片下发。"""
    app, _ = _build_test_app()
    ch = RecordingChannel()
    executor = ASGITunnelExecutor(app)
    session = executor.create_session(ch)

    try:
        # 1. 700 KiB image/png
        await session.handle_http_request({"type": "http_request", "req_id": "dl_png", "method": "GET", "path": "/api/v1/media/png"})
        await ch.wait_for(
            lambda: any(flags & CHUNK_FLAG_EOF for flags, _ in ch.get_response_chunks("dl_png"))
        )
        start = ch.get_stream_response_start("dl_png")
        assert start is not None and start["status"] == 200
        chunks = ch.get_response_chunks("dl_png")
        assert len(chunks) == 3
        assert all(len(data) <= STREAM_CHUNK_SIZE for _, data in chunks)
        assert chunks[-1][0] == CHUNK_FLAG_EOF
        assembled_png = b"".join(data for _, data in chunks)
        expected_png = b"\x89PNG\r\n\x1a\n" + bytes((i * 31 + 7) & 0xFF for i in range(700 * 1024))
        assert assembled_png == expected_png

        # 2. 0 字节 application/octet-stream 必须下发 1 帧 0 字节 EOF
        await session.handle_http_request({"type": "http_request", "req_id": "dl_empty", "method": "GET", "path": "/api/v1/media/empty-bin"})
        await ch.wait_for(
            lambda: any(flags & CHUNK_FLAG_EOF for flags, _ in ch.get_response_chunks("dl_empty"))
        )
        empty_chunks = ch.get_response_chunks("dl_empty")
        assert empty_chunks == [(CHUNK_FLAG_EOF, b"")]

        # 3. 超过 256 KiB 的文本响应自动切换模式二
        await session.handle_http_request({"type": "http_request", "req_id": "dl_big_txt", "method": "GET", "path": "/api/v1/large-text"})
        await ch.wait_for(
            lambda: any(flags & CHUNK_FLAG_EOF for flags, _ in ch.get_response_chunks("dl_big_txt"))
        )
        assert ch.get_stream_response_start("dl_big_txt") is not None
        big_txt = b"".join(data for _, data in ch.get_response_chunks("dl_big_txt"))
        assert big_txt == b"A" * (SINGLE_FRAME_THRESHOLD_BYTES + 1024)

        # 4. 无法 UTF-8 解码的小二进制响应走模式二
        await session.handle_http_request({"type": "http_request", "req_id": "dl_raw", "method": "GET", "path": "/api/v1/non-utf8-small"})
        await ch.wait_for(
            lambda: any(flags & CHUNK_FLAG_EOF for flags, _ in ch.get_response_chunks("dl_raw"))
        )
        assert b"".join(data for _, data in ch.get_response_chunks("dl_raw")) == b"\xff\xfe\xfd\x80\x81"
    finally:
        await session.close()


# =============================================================================
# 4. 超限 35 MiB 拒收 (413)、http_abort 取消、并发上限 16 限流 (429)
# =============================================================================


async def test_upload_size_limit_returns_413() -> None:
    """验证声明超 35 MiB 与分块累计超上限时均立即中止并返回 413。"""
    assert MAX_TUNNEL_UPLOAD_BYTES == 35 * 1024 * 1024

    app, _ = _build_test_app()
    ch = RecordingChannel()
    # 默认 35 MiB 实例测试声明超限
    default_session = ASGITunnelExecutor(app).create_session(ch)
    try:
        await default_session.handle_http_request_start(
            {
                "type": "http_request_start",
                "req_id": "too_big_decl",
                "method": "POST",
                "path": "/api/v1/upload-raw",
                "total_bytes": MAX_TUNNEL_UPLOAD_BYTES + 1,
            }
        )
        await ch.wait_for(lambda: ch.get_single_response("too_big_decl") is not None)
        assert ch.get_single_response("too_big_decl")["status"] == 413  # type: ignore[index]
    finally:
        await default_session.close()

    # 配置较小上限测试“未声明 total_bytes，但实际分块累计超限”即时中止并返回 413
    ch2 = RecordingChannel()
    strict_session = ASGITunnelExecutor(app, max_upload_bytes=1024).create_session(ch2)
    try:
        await strict_session.handle_http_request_start(
            {
                "type": "http_request_start",
                "req_id": "too_big_stream",
                "method": "POST",
                "path": "/api/v1/upload-raw",
            }
        )
        await strict_session.handle_binary_frame(
            encode_tunnel_chunk(STREAM_KIND_REQ_CHUNK, 0, "too_big_stream", b"x" * 600)
        )
        await strict_session.handle_binary_frame(
            encode_tunnel_chunk(STREAM_KIND_REQ_CHUNK, CHUNK_FLAG_EOF, "too_big_stream", b"y" * 600)
        )
        await ch2.wait_for(lambda: ch2.get_single_response("too_big_stream") is not None)
        assert ch2.get_single_response("too_big_stream")["status"] == 413  # type: ignore[index]
    finally:
        await strict_session.close()


async def test_http_abort_and_chunk_abort_cancel_inflight_requests() -> None:
    """验证 http_abort 与二进制 CHUNK_FLAG_ABORT 可立即取消在途请求并释放任务。"""
    app, state = _build_test_app()
    ch = RecordingChannel()
    session = ASGITunnelExecutor(app).create_session(ch)

    try:
        await session.handle_http_request({"type": "http_request", "req_id": "abort_dl", "method": "GET", "path": "/api/v1/slow-stream"})
        await asyncio.wait_for(state["slow_started"].wait(), timeout=2.0)
        await session.handle_http_abort({"type": "http_abort", "req_id": "abort_dl"})
        await asyncio.sleep(0.05)
        assert state["slow_cancelled"] is True
        assert "abort_dl" not in session._tasks

        # 上传流收到 CHUNK_FLAG_ABORT 应立即取消
        await session.handle_http_request_start(
            {
                "type": "http_request_start",
                "req_id": "abort_up",
                "method": "POST",
                "path": "/api/v1/upload-raw",
            }
        )
        await session.handle_binary_frame(
            encode_tunnel_chunk(STREAM_KIND_REQ_CHUNK, CHUNK_FLAG_ABORT, "abort_up", b"")
        )
        await asyncio.sleep(0.05)
        assert "abort_up" not in session._uploads
        assert "abort_up" not in session._tasks
    finally:
        await session.close()


async def test_max_concurrent_16_rate_limit_returns_429() -> None:
    """验证单会话并发度达到 16 时第 17 个请求立刻返回 429，释放后恢复正常。"""
    assert MAX_CONCURRENT_REQUESTS == 16
    app, state = _build_test_app()
    ch = RecordingChannel()
    session = ASGITunnelExecutor(app).create_session(ch)

    try:
        for idx in range(MAX_CONCURRENT_REQUESTS):
            await session.handle_http_request(
                {"type": "http_request", "req_id": f"c_{idx}", "method": "GET", "path": "/api/v1/gated"}
            )
        # 第 17 个请求立即触发 429
        await session.handle_http_request(
            {"type": "http_request", "req_id": "c_overflow", "method": "GET", "path": "/health"}
        )
        await ch.wait_for(lambda: ch.get_single_response("c_overflow") is not None)
        overflow_res = ch.get_single_response("c_overflow")
        assert overflow_res is not None and overflow_res["status"] == 429

        # 放行前 16 个请求并等待全部完成
        state["gate"].set()
        await ch.wait_for(
            lambda: all(ch.get_single_response(f"c_{idx}") is not None for idx in range(MAX_CONCURRENT_REQUESTS))
        )
        for idx in range(MAX_CONCURRENT_REQUESTS):
            assert ch.get_single_response(f"c_{idx}")["status"] == 200  # type: ignore[index]

        # 槽位释放后新请求应恢复 200
        await session.handle_http_request(
            {"type": "http_request", "req_id": "c_after", "method": "GET", "path": "/health"}
        )
        await ch.wait_for(lambda: ch.get_single_response("c_after") is not None)
        assert ch.get_single_response("c_after")["status"] == 200  # type: ignore[index]
    finally:
        state["gate"].set()
        await session.close()


async def test_concurrent_multi_media_downloads_backpressure_prevents_1013_disconnect() -> None:
    """回归测试：多图并发流式下载总帧数远超通道队列容量时，水位背压保护绝不误触发 1013 踢线且实时 JSON 不丢帧。"""
    from app.transport.noise_nk import (
        accept_daemon_handshake,
        complete_client_handshake,
        create_client_hello,
        generate_x25519_keypair,
    )
    from app.transport.relay_adapter import EncryptedRelayChannel

    app = FastAPI()
    image_blob = b"\x89PNG\r\n\x1a\n" + bytes((i * 17 + 11) & 0xFF for i in range(2560 * 1024))
    expected_sha256 = hashlib.sha256(image_blob).hexdigest()

    @app.get("/api/v1/media/{media_id}")
    async def get_large_image(media_id: str) -> Response:
        _ = media_id
        return Response(content=image_blob, media_type="image/png")

    class PacedMockWS:
        def __init__(self) -> None:
            self.sent_wires: list[bytes | str] = []
            self.close_calls: list[tuple[int, str]] = []
            self.in_flight: int = 0

        async def send(self, data: bytes | str) -> None:
            # 模拟真实网络/中转套接字写出耗时，使生产速度远快于消费速度
            self.in_flight += 1
            try:
                await asyncio.sleep(0.001)
                self.sent_wires.append(data)
            finally:
                self.in_flight -= 1

        async def close(self, code: int = 1000, reason: str = "") -> None:
            self.close_calls.append((code, reason))

    daemon_sk, daemon_pk = generate_x25519_keypair()
    initiator, hello_text = create_client_hello(daemon_pk)
    hs = accept_daemon_handshake(hello_text, daemon_sk)
    client_codec = complete_client_handshake(initiator, hs.ready_text)

    mock_ws = PacedMockWS()
    # 故意将队列上限设为 24，而 10 张并发大图共计 > 100 个 256KiB 分块（超过队列上限 4 倍以上）
    relay_ch = EncryptedRelayChannel(
        mock_ws,
        hs.codec,
        channel_id="relay:multi_img_test",
        queue_size=24,
    )
    relay_ch.start_writer()
    session = ASGITunnelExecutor(app).create_session(relay_ch)

    try:
        for idx in range(10):
            await session.handle_http_request(
                {
                    "type": "http_request",
                    "req_id": f"img_{idx}",
                    "method": "GET",
                    "path": f"/api/v1/media/m_{idx}",
                }
            )

        # 在多图高并发下载中途穿插发送 12 条实时流式事件（模拟 text_delta 与 pong）
        for seq in range(12):
            await asyncio.sleep(0.004)
            await relay_ch.send_json({"kind": "transient", "event_type": "text_delta", "seq": seq})

        # 等待全部 10 个下载任务执行完毕、出站写队列排空且最后一帧底层 send 完成落盘
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            if not session._tasks and relay_ch._queue.empty() and mock_ws.in_flight == 0:
                break
            await asyncio.sleep(0.01)

        assert not session._tasks, "并发下载任务未在预期时间内完成"
        assert relay_ch.is_open() is True, f"通道不应被误判慢消费者断开: {mock_ws.close_calls}"
        assert mock_ws.close_calls == []

        # 使用客户端 Noise_NK 解密全部线缆帧，验证 10 张图片逐字节完整且 12 条实时事件全部送达
        assembled_by_req: dict[str, bytearray] = {f"img_{i}": bytearray() for i in range(10)}
        eof_reqs: set[str] = set()
        transient_seqs: list[int] = []

        for wire in mock_ws.sent_wires:
            is_bin = isinstance(wire, (bytes, bytearray))
            decrypted = client_codec.decrypt(is_bin, wire)
            if isinstance(decrypted, str):
                obj = json.loads(decrypted)
                if obj.get("kind") == "transient":
                    transient_seqs.append(int(obj["seq"]))
            else:
                kind, flags, rid, chunk = decode_tunnel_chunk(decrypted)
                assert kind == STREAM_KIND_RES_CHUNK
                assembled_by_req[rid].extend(chunk)
                if flags & CHUNK_FLAG_EOF:
                    eof_reqs.add(rid)

        assert transient_seqs == list(range(12))
        assert len(eof_reqs) == 10
        for idx in range(10):
            rid = f"img_{idx}"
            assert hashlib.sha256(assembled_by_req[rid]).hexdigest() == expected_sha256
    finally:
        await session.close()
        await relay_ch.close()
