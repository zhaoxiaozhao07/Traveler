"""MCPHub 常驻连接池（真实 stdio 子进程）与 MediaWorker 异步生图回填单元测试。"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.config import Settings
from app.db.database import Database
from app.db.models import CardRecord, TurnRecord, now_ts
from app.db.repositories import Repository
from app.sandbox.mcp_hub import MCPCallResult, MCPHub, MCPServerConfig
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MAX_MEDIA_IMAGE_BYTES, MediaWorker
from tests.factories import make_role_contract

# 1x1 透明合法 PNG 二进制（用于测试真实 ImageContent 落盘）
MINI_PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


class _MemChannel:
    """记录广播消息的内存通道。"""

    def __init__(self) -> None:
        self.channel_id = "test-ch"
        self.transport_kind = "direct_ws"
        self.max_frame_bytes = 1024 * 1024
        self.events: list[dict[str, Any]] = []

    async def send_json(self, payload: dict[str, Any]) -> None:
        self.events.append(payload)

    async def send_bytes(self, data: bytes) -> None:
        _ = data

    async def close(self, code: int = 1000, reason: str = "") -> None:
        _ = (code, reason)

    def is_open(self) -> bool:
        return True


def _write_demo_mcp_server(script_path: Path) -> None:
    """生成一个基于已装 mcp 2.3.0 的最小真实 stdio MCP Server 测试脚本。"""
    code = f"""
from mcp.server.mcpserver import Image, MCPServer

server = MCPServer("demo-media")

@server.tool()
def echo_note(text: str) -> str:
    \"\"\"回显文本用于校验 stdio 工具调用。\"\"\"
    return f"ECHO: {{text}}"

@server.tool()
def generate_image(prompt: str) -> Image:
    \"\"\"返回最小合法 PNG 字节模拟生图 MCP 工具。\"\"\"
    _ = prompt
    return Image(data={MINI_PNG_BYTES!r}, format="png")

if __name__ == "__main__":
    server.run(transport="stdio")
"""
    script_path.write_text(code, encoding="utf-8")


async def test_mcp_hub_stdio_reload_and_media_worker_backfill(tmp_path: Path) -> None:
    """端到端验证真实 stdio MCPHub 建连/热重载与 MediaWorker 文本先行+冷却+异步落盘。"""
    server_script = tmp_path / "demo_mcp_server.py"
    _write_demo_mcp_server(server_script)

    settings = Settings(
        workspace_dir=tmp_path / "MainWorkSpace",
        default_image_cooldown_turns=5,
        default_image_cooldown_minutes=15,
    )
    settings.ensure_workspace_layout()

    mcp_cfg = {
        "mcpServers": {
            "studio": {
                "transport": "stdio",
                "command": sys.executable,
                "args": [str(server_script)],
                "mode": "auto",
                "enabled": True,
                "expose_to": ["main", "back", "media_worker"],
                "image_tools": ["generate_image"],
            }
        }
    }
    settings.mcp_config_path.write_text(json.dumps(mcp_cfg), encoding="utf-8")

    db = Database(settings.db_path)
    await db.connect()
    repo = Repository(db)
    ws_manager = WSManager()
    ch = _MemChannel()
    await ws_manager.register(ch)

    await repo.upsert_card(CardRecord(id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳")))
    turn = await repo.create_turn(
        TurnRecord(
            card_id="Card_001",
            turn_index=1,
            user_content=[{"type": "text", "text": "画一下雨夜的银钟塔"}],
            pre_turn_commit="a" * 40,
            post_back_commit="a" * 40,
            post_turn_commit="a" * 40,
            status="completed",
            created_at=now_ts() - 10,
        )
    )

    hub = MCPHub(settings.mcp_config_path)
    worker = MediaWorker(settings=settings, repo=repo, mcp_hub=hub, ws_manager=ws_manager)

    try:
        await hub.start(wait_ready_timeout=15.0)
        servers = hub.list_servers()
        assert len(servers) == 1
        assert servers[0]["status"] == "connected"

        main_tools = hub.list_tools_for_agent("main")
        names = {t.exposed_name for t in main_tools}
        assert "studio__echo_note" in names
        assert "studio__generate_image" in names
        img_tool = hub.get_exposed_tool("studio__generate_image")
        assert img_tool is not None and img_tool.is_image_tool is True

        # 验证普通文本工具调用
        echo_res = await hub.call_exposed_tool("studio__echo_note", {"text": "你好"})
        assert echo_res.is_error is False
        assert "ECHO: 你好" in echo_res.text

        # 验证热重载不会触发跨 Task CancelScope 异常
        reloaded = await hub.reload(wait_ready_timeout=15.0)
        assert reloaded[0]["status"] == "connected"

        # 1) 首次触发异步生图：立即返回 queued 占位
        enqueued = await worker.enqueue_image_generation(
            card_id="Card_001",
            turn_id=turn.id,
            exposed_tool_name="studio__generate_image",
            arguments={"prompt": "雨夜的银钟塔"},
            prompt_summary="雨夜的银钟塔",
        )
        assert enqueued["status"] == "queued"
        media_id = enqueued["media_id"]

        # 等待后台任务完成落盘与回填
        await worker.wait_all(timeout=15.0)

        asset = await repo.get_media_asset(media_id)
        assert asset is not None
        assert asset.status == "ready"
        assert asset.mime_type == "image/png"
        saved_file = settings.media_dir / asset.rel_path
        assert saved_file.is_file()
        assert saved_file.read_bytes() == MINI_PNG_BYTES

        # 验证同步事件按序发出 media_pending -> media_ready
        sync_types = [e["event_type"] for e in ch.events if e["kind"] == "sync"]
        assert sync_types == ["media_pending", "media_ready"]

        # 验证 tool_trace 收到回填记录
        updated_turn = await repo.get_turn(turn.id)
        assert updated_turn is not None
        assert any(item.get("type") == "media_backfill" and item.get("media_id") == media_id for item in updated_turn.tool_trace)

        # 2) 立刻再次请求生图应被软冷却拦截
        blocked = await worker.enqueue_image_generation(
            card_id="Card_001",
            turn_id=turn.id,
            exposed_tool_name="studio__generate_image",
            arguments={"prompt": "再画一张"},
            prompt_summary="再画一张",
        )
        assert blocked["status"] == "cooldown"

        # 3) 模拟推进 5 轮对话后，冷却自动解除
        base_ts = asset.created_at
        for idx in range(2, 7):
            await repo.create_turn(
                TurnRecord(
                    card_id="Card_001",
                    turn_index=idx,
                    user_content=[{"type": "text", "text": f"推进第 {idx} 轮"}],
                    pre_turn_commit="a" * 40,
                    post_back_commit="a" * 40,
                    post_turn_commit="a" * 40,
                    status="completed",
                    created_at=base_ts + idx,
                )
            )
        allowed_again = await worker.enqueue_image_generation(
            card_id="Card_001",
            turn_id=None,
            exposed_tool_name="studio__generate_image",
            arguments={"prompt": "晴天的银钟塔"},
            prompt_summary="晴天的银钟塔",
        )
        assert allowed_again["status"] == "queued"
        await worker.wait_all(timeout=15.0)
    finally:
        await worker.shutdown()
        await hub.stop()
        await db.close()


class _FakeMediaMCPHub:
    """可控返回载荷的假 MCPHub，用于 MediaWorker 安全防护与状态回写测试。"""

    def __init__(self, handler: Any) -> None:
        self._handler = handler

    async def call_exposed_tool(
        self,
        exposed_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
        abort_event: Any = None,
    ) -> MCPCallResult:
        _ = (timeout, abort_event)
        return self._handler(exposed_name, arguments or {})


async def test_media_worker_blocks_lfi_file_path_ssrf_and_oversize(tmp_path: Path) -> None:
    """验证 MediaWorker 彻底拦截 MCP 返回本地 file_path（LFI）、私网/IMDS SSRF 与 >20MB 远程图片。"""
    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace")
    settings.ensure_workspace_layout()
    secret_png = tmp_path / "host_secret.png"
    secret_png.write_bytes(MINI_PNG_BYTES)

    db = Database(settings.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        ws_manager = WSManager()
        await repo.upsert_card(CardRecord(id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳")))

        # 模拟远程返回超过 20MB Content-Length 的响应（使用公网测试 IP 避免真实 DNS）
        def _oversize_handler(request: httpx.Request) -> httpx.Response:
            _ = request
            return httpx.Response(
                200,
                headers={
                    "content-type": "image/png",
                    "content-length": str(MAX_MEDIA_IMAGE_BYTES + 1024),
                },
                content=MINI_PNG_BYTES,
            )

        mock_client = httpx.AsyncClient(transport=httpx.MockTransport(_oversize_handler))
        try:
            fake_hub = _FakeMediaMCPHub(lambda name, args: MCPCallResult())
            worker = MediaWorker(
                settings=settings,
                repo=repo,
                mcp_hub=fake_hub,  # type: ignore[arg-type]
                ws_manager=ws_manager,
                http_client=mock_client,
                max_retries=0,
            )

            # 1. LFI 拦截：structured_content 中包含指向宿主机合法 PNG 的 file_path / path 必须被忽略并报错
            with pytest.raises(RuntimeError, match="未包含有效图片数据"):
                await worker._resolve_image_payload(
                    images=[],
                    structured_content={"file_path": str(secret_png), "path": str(secret_png)},
                    text="",
                )

            # 2. SSRF 拦截：回环地址、云元数据 169.254.169.254、localhost 全部拒绝
            for bad_url in (
                "http://127.0.0.1:8080/internal.png",
                "http://169.254.169.254/latest/meta-data/",
                "http://localhost/secret.png",
                "http://10.0.0.1/private.png",
            ):
                with pytest.raises((PermissionError, RuntimeError)):
                    await worker._download_image_url(bad_url)

            # 3. 20MB 体积上限拦截（93.184.216.34 为 RFC 保留公网示例 IP）
            with pytest.raises(RuntimeError, match="20MB"):
                await worker._download_image_url("https://93.184.216.34/huge.png")
        finally:
            await mock_client.aclose()
    finally:
        await db.close()


async def test_media_worker_syncs_turn_media_ref_status_and_error(tmp_path: Path) -> None:
    """验证 MediaWorker 在生图成功/失败时异步回写 turns.assistant_content 中的 media_ref.status 与 media_error。"""
    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace")
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        ws_manager = WSManager()
        ch = _MemChannel()
        await ws_manager.register(ch)
        await repo.upsert_card(CardRecord(id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳")))

        # 场景 1：成功落盘 -> 回写 media_ref.status == "ready"
        turn_ok = await repo.create_turn(
            TurnRecord(
                card_id="Card_001",
                turn_index=1,
                user_content=[{"type": "text", "text": "画张图"}],
                assistant_content=[{"type": "text", "text": "好的，马上画给你。"}],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
            )
        )
        ok_hub = _FakeMediaMCPHub(
            lambda name, args: MCPCallResult(images=[(MINI_PNG_BYTES, "image/png")])
        )
        worker_ok = MediaWorker(
            settings=settings,
            repo=repo,
            mcp_hub=ok_hub,  # type: ignore[arg-type]
            ws_manager=ws_manager,
            max_retries=0,
            retry_delays=(),
        )
        queued_ok = await worker_ok.enqueue_image_generation(
            card_id="Card_001",
            turn_id=turn_ok.id,
            exposed_tool_name="studio__generate_image",
            arguments={"prompt": "星空"},
            prompt_summary="星空",
            bypass_cooldown=True,
        )
        mid_ok = queued_ok["media_id"]
        # 模拟 MainAgent 把 media_ref(status=pending) 写入 assistant_content
        await repo.update_turn(
            turn_ok.id,
            assistant_content=[
                {"type": "text", "text": "好的，马上画给你。"},
                {"type": "media_ref", "media_id": mid_ok, "status": "pending"},
            ],
        )
        await worker_ok.wait_all(timeout=10.0)

        refreshed_ok = await repo.get_turn(turn_ok.id)
        assert refreshed_ok is not None and refreshed_ok.assistant_content is not None
        ok_refs = [b for b in refreshed_ok.assistant_content if b.get("type") == "media_ref"]
        assert len(ok_refs) == 1 and ok_refs[0]["status"] == "ready"

        # 场景 2：生图失败 -> 回写 media_ref.status == "failed" 且写入 media_error trace
        turn_fail = await repo.create_turn(
            TurnRecord(
                card_id="Card_001",
                turn_index=2,
                user_content=[{"type": "text", "text": "再画一张"}],
                assistant_content=[{"type": "text", "text": "我试试看。"}],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
            )
        )
        fail_hub = _FakeMediaMCPHub(
            lambda name, args: MCPCallResult(text="后端算力不足", is_error=True)
        )
        worker_fail = MediaWorker(
            settings=settings,
            repo=repo,
            mcp_hub=fail_hub,  # type: ignore[arg-type]
            ws_manager=ws_manager,
            max_retries=0,
            retry_delays=(),
        )
        queued_fail = await worker_fail.enqueue_image_generation(
            card_id="Card_001",
            turn_id=turn_fail.id,
            exposed_tool_name="studio__generate_image",
            arguments={"prompt": "失败测试"},
            prompt_summary="失败测试",
            bypass_cooldown=True,
        )
        mid_fail = queued_fail["media_id"]
        await repo.update_turn(
            turn_fail.id,
            assistant_content=[
                {"type": "text", "text": "我试试看。"},
                {"type": "media_ref", "media_id": mid_fail, "status": "pending"},
            ],
        )
        await worker_fail.wait_all(timeout=10.0)

        refreshed_fail = await repo.get_turn(turn_fail.id)
        assert refreshed_fail is not None and refreshed_fail.assistant_content is not None
        fail_refs = [b for b in refreshed_fail.assistant_content if b.get("type") == "media_ref"]
        assert len(fail_refs) == 1 and fail_refs[0]["status"] == "failed"
        assert any(t.get("type") == "media_error" and t.get("media_id") == mid_fail for t in refreshed_fail.tool_trace)
    finally:
        await db.close()


async def test_mcp_hub_secret_redaction_and_preserve_on_save(tmp_path: Path) -> None:
    """验证 MCPHub 序列化输出对敏感 env/headers 做 *** 脱敏，回传 *** 时保留原密钥不覆写。"""
    cfg_path = tmp_path / "mcp_servers.json"
    hub = MCPHub(cfg_path)
    try:
        # 1. 写入含敏感密钥的禁用配置（无需真正拉起子进程）
        initial = MCPServerConfig(
            transport="streamable_http",
            enabled=False,
            url="https://mcp.example.com/sse",
            headers={
                "Authorization": "Bearer super-secret-token-123",
                "X-Custom-Mode": "normal-value",
            },
            env={
                "OPENAI_API_KEY": "sk-secret-abc",
                "LOG_LEVEL": "info",
            },
        )
        serialized = await hub.upsert_server("remote_demo", initial)
        assert serialized["has_secret"] is True
        assert serialized["config"]["headers"]["Authorization"] == "***"
        assert serialized["config"]["headers"]["X-Custom-Mode"] == "normal-value"
        assert serialized["config"]["env"]["OPENAI_API_KEY"] == "***"
        assert serialized["config"]["env"]["LOG_LEVEL"] == "info"

        # 2. 客户端提交表单时原样回传 "***"，必须保留磁盘中原明文密钥不被覆写
        updated = MCPServerConfig(
            transport="streamable_http",
            enabled=False,
            url="https://mcp.example.com/sse",
            headers={
                "Authorization": "***",
                "X-Custom-Mode": "updated-mode",
            },
            env={
                "OPENAI_API_KEY": "***",
                "LOG_LEVEL": "debug",
            },
        )
        await hub.upsert_server("remote_demo", updated)
        saved_disk = json.loads(cfg_path.read_text(encoding="utf-8"))
        srv_disk = saved_disk["mcpServers"]["remote_demo"]
        assert srv_disk["headers"]["Authorization"] == "Bearer super-secret-token-123"
        assert srv_disk["headers"]["X-Custom-Mode"] == "updated-mode"
        assert srv_disk["env"]["OPENAI_API_KEY"] == "sk-secret-abc"
        assert srv_disk["env"]["LOG_LEVEL"] == "debug"
    finally:
        await hub.stop()

