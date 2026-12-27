"""MCPHub 常驻连接池（真实 stdio 子进程）与 MediaWorker 异步生图回填单元测试。"""

from __future__ import annotations

import asyncio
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


async def test_mcp_hub_server_and_tool_enable_disable(tmp_path: Path) -> None:
    """验证 MCP 服务级启用/停用与单工具级热启用/停用（过滤暴露与拦截调用并持久化）。"""
    server_script = tmp_path / "demo_mcp_toggle.py"
    _write_demo_mcp_server(server_script)
    cfg_path = tmp_path / "mcp_servers.json"

    hub = MCPHub(cfg_path)
    try:
        server = await hub.upsert_server(
            "studio",
            MCPServerConfig(
                transport="stdio",
                command=sys.executable,
                args=[str(server_script)],
                enabled=True,
                expose_to=["main", "back"],
                image_tools=["generate_image"],
            ),
            wait_ready_timeout=15.0,
        )
        assert server["status"] == "connected"
        assert server["enabled"] is True
        assert {t["raw_name"]: t["enabled"] for t in server["tools"]} == {
            "echo_note": True,
            "generate_image": True,
        }

        # 1. 热停用单个工具 echo_note（无需重启 MCP Server）
        toggled_off = await hub.set_tool_enabled("studio", "echo_note", False)
        assert toggled_off["status"] == "connected"
        assert "echo_note" in toggled_off["disabled_tools"]
        tool_flags = {t["raw_name"]: t["enabled"] for t in toggled_off["tools"]}
        assert tool_flags["echo_note"] is False
        assert tool_flags["generate_image"] is True

        # list_tools_for_agent / get_exposed_tool / call_exposed_tool 均立即拦截已停用工具
        exposed_names = {t.exposed_name for t in hub.list_tools_for_agent("main")}
        assert "studio__echo_note" not in exposed_names
        assert "studio__generate_image" in exposed_names
        assert hub.get_exposed_tool("studio__echo_note") is None
        blocked = await hub.call_exposed_tool("studio__echo_note", {"text": "blocked"})
        assert blocked.is_error is True
        assert "已停用" in blocked.text or "已被停用" in blocked.text

        # 持久化到磁盘
        disk_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        assert disk_cfg["mcpServers"]["studio"]["disabled_tools"] == ["echo_note"]

        # 2. 重新热启用 echo_note
        toggled_on = await hub.set_tool_enabled("studio", "echo_note", True)
        assert "echo_note" not in toggled_on["disabled_tools"]
        res = await hub.call_exposed_tool("studio__echo_note", {"text": "back"})
        assert res.is_error is False
        assert "ECHO: back" in res.text

        # 3. 停用整个 MCP Server 并确认立刻断连与持久化
        stopped = await hub.set_server_enabled("studio", False)
        assert stopped["enabled"] is False
        assert stopped["status"] == "stopped"
        assert stopped["auto_disabled"] is False
        assert hub.list_tools_for_agent("main") == []
        blocked_srv = await hub.call_exposed_tool("studio__echo_note", {"text": "off"})
        assert blocked_srv.is_error is True

        # 4. 手动再次启用整个 MCP Server
        restarted = await hub.set_server_enabled("studio", True, wait_ready_timeout=15.0)
        assert restarted["enabled"] is True
        assert restarted["status"] == "connected"
        assert restarted["auto_disabled"] is False
        res2 = await hub.call_exposed_tool("studio__echo_note", {"text": "again"})
        assert res2.is_error is False
        assert "ECHO: again" in res2.text
    finally:
        await hub.stop()


async def test_mcp_hub_auto_disable_after_three_retries_and_manual_reenable(tmp_path: Path) -> None:
    """验证无法连接的 MCP 服务重试 3 次失败后自动禁用且停止重试，修复后可手动再次启用。"""
    import asyncio

    broken_script = tmp_path / "flaky_mcp_server.py"
    # 初始脚本立即以非零状态退出，模拟无法连接的故障 MCP 服务
    broken_script.write_text("import sys\nsys.stderr.write('boom\\n')\nsys.exit(1)\n", encoding="utf-8")
    cfg_path = tmp_path / "mcp_servers.json"

    hub = MCPHub(
        cfg_path,
        max_connect_retries=3,
        connect_backoff_steps=(0.05, 0.05, 0.05),
    )
    try:
        await hub.upsert_server(
            "flaky",
            MCPServerConfig(
                transport="stdio",
                command=sys.executable,
                args=[str(broken_script)],
                enabled=True,
                expose_to=["main"],
            ),
            wait_ready_timeout=5.0,
        )

        # 等待首次失败 + 3 次重试触发自动禁用
        deadline = asyncio.get_running_loop().time() + 15.0
        snapshot: dict[str, Any] = {}
        while asyncio.get_running_loop().time() < deadline:
            snapshot = hub.list_servers()[0]
            if snapshot["auto_disabled"]:
                break
            await asyncio.sleep(0.1)

        assert snapshot["auto_disabled"] is True
        assert snapshot["enabled"] is False
        assert snapshot["status"] == "failed"
        assert snapshot["failed_attempts"] == 4  # 首次失败 + 3 次重试失败
        assert "重试 3 次" in (snapshot["last_error"] or "")
        # 确认后台 Actor 已清理，不再继续重试
        assert "flaky" not in hub._actors

        # 确认已持久化 enabled=False 到磁盘，重启后保持默认禁用
        disk_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        assert disk_cfg["mcpServers"]["flaky"]["enabled"] is False

        # 修复服务端脚本后，手动再次启用应成功建连并清除 auto_disabled
        _write_demo_mcp_server(broken_script)
        reenabled = await hub.set_server_enabled("flaky", True, wait_ready_timeout=15.0)
        assert reenabled["enabled"] is True
        assert reenabled["auto_disabled"] is False
        assert reenabled["status"] == "connected"
        assert reenabled["failed_attempts"] == 0
        res = await hub.call_exposed_tool("flaky__echo_note", {"text": "recovered"})
        assert res.is_error is False
        assert "ECHO: recovered" in res.text
    finally:
        await hub.stop()


async def test_mcp_hub_standby_probe_recovers_without_disabling(tmp_path: Path) -> None:
    """验证 standby_probe 策略：服务关闭时转入待机探活不改写 enabled=False，服务恢复后自动上线。"""
    script_path = tmp_path / "intermittent_img_mcp.py"
    script_path.write_text("import sys\nsys.exit(1)\n", encoding="utf-8")

    cfg_path = tmp_path / "mcp_servers.json"
    cfg_path.write_text(
        json.dumps(
            {
                "mcpServers": {
                    "img-standby": {
                        "transport": "stdio",
                        "enabled": True,
                        "command": sys.executable,
                        "args": [str(script_path)],
                        "expose_to": ["main", "media_worker"],
                        "image_tools": ["generate_image"],
                        "reconnect_policy": "standby_probe",
                        "probe_interval_seconds": 0.15,
                    }
                }
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    hub = MCPHub(
        cfg_path,
        max_connect_retries=2,
        connect_backoff_steps=(0.05, 0.05),
    )
    await hub.start(wait_ready_timeout=5.0)
    try:
        # 等待快速重试耗尽进入 standby 待机探活态
        deadline = asyncio.get_running_loop().time() + 10.0
        snapshot: dict[str, Any] = {}
        while asyncio.get_running_loop().time() < deadline:
            servers = hub.list_servers()
            snapshot = next(s for s in servers if s["id"] == "img-standby")
            if snapshot["status"] == "standby":
                break
            await asyncio.sleep(0.05)

        assert snapshot["status"] == "standby"
        assert snapshot["enabled"] is True
        assert snapshot["auto_disabled"] is False
        assert snapshot["reconnect_policy"] == "standby_probe"
        assert hub.list_image_tools_for_agent("main") == []
        runtime_status = hub.get_image_mcp_runtime_status()
        assert runtime_status["state"] == "standby"
        assert "img-standby" in runtime_status["standby_servers"]

        # 磁盘配置必须仍保持 enabled=True（绝不被永久禁用）
        disk_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        assert disk_cfg["mcpServers"]["img-standby"]["enabled"] is True

        # 模拟远程/本地生图服务重新启动：通过短超时即时探活或轮询自动恢复上线
        _write_demo_mcp_server(script_path)
        recovered = await hub.probe_standby_image_servers_if_stale(
            min_gap_seconds=0.0,
            wait_timeout=10.0,
        )
        assert recovered is True
        online_tools = hub.list_image_tools_for_agent("main")
        assert any(t.exposed_name == "img-standby__generate_image" for t in online_tools)
        assert hub.get_image_mcp_runtime_status()["state"] == "online"
    finally:
        await hub.stop()


async def test_media_worker_single_card_cooldown_and_attach_to_turn(tmp_path: Path) -> None:
    """验证单卡生图冷却策略推导（every_turn 跳过冷却/自定义间隔）与后置补图兜底安全附挂。"""
    from app.db.models import CardRecord, ImageGenConfig, TurnRecord
    from app.workers.media_worker import resolve_card_image_cooldown_policy
    from tests.factories import make_role_contract

    # 1. 冷却策略推导纯函数断言
    assert resolve_card_image_cooldown_policy(ImageGenConfig(mode="every_turn")) == (True, 0)
    assert resolve_card_image_cooldown_policy(ImageGenConfig(mode="auto")) == (False, None)
    assert resolve_card_image_cooldown_policy(
        ImageGenConfig(mode="every_turn", cooldown_turns=2)
    ) == (False, 2)
    assert resolve_card_image_cooldown_policy(
        ImageGenConfig(mode="auto", cooldown_turns=0)
    ) == (True, 0)

    # 2. attach_to_turn 附挂既有轮次与自定义轮次冷却验证
    settings = Settings(workspace_dir=tmp_path / "ws")
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        card = await repo.upsert_card(
            CardRecord(
                id="card_img_cd",
                name="苏晴",
                role_contract=make_role_contract("苏晴"),
                image_gen_config=ImageGenConfig(mode="every_turn", style_prompt="半写实风格"),
            )
        )
        turn = await repo.create_turn(
            TurnRecord(
                card_id=card.id,
                turn_index=1,
                origin="user",
                user_content=[{"type": "text", "text": "继续"}],
                assistant_content=[{"type": "text", "text": "窗外暮色沉下来。"}],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
            )
        )

        class _FakeImgHub:
            async def call_exposed_tool(
                self,
                exposed_name: str,
                arguments: dict[str, Any] | None = None,
                *,
                timeout: float | None = None,
            ) -> MCPCallResult:
                _ = (exposed_name, arguments, timeout)
                return MCPCallResult(text="ok", images=[(MINI_PNG_BYTES, "image/png")], is_error=False)

        ws = WSManager()
        worker = MediaWorker(
            settings=settings,
            repo=repo,
            mcp_hub=_FakeImgHub(),  # type: ignore[arg-type]
            ws_manager=ws,
            max_retries=0,
        )

        res = await worker.enqueue_image_generation(
            card_id=card.id,
            turn_id=turn.id,
            exposed_tool_name="img__text_to_image",
            arguments={"prompt": "半写实风格，暮色窗景"},
            prompt_summary="半写实风格，暮色窗景",
            bypass_cooldown=True,
            attach_to_turn=True,
            fallback_trace_entry={
                "agent": "main",
                "tool_name": "img__text_to_image",
                "is_image_tool": True,
                "fallback_generated": True,
            },
        )
        assert res["status"] == "queued"
        media_id = res["media_id"]

        # 等待后台生图任务完成落盘回填
        await worker.wait_all()
        updated_turn = await repo.get_turn(turn.id)
        assert updated_turn is not None
        media_refs = [
            b
            for b in (updated_turn.assistant_content or [])
            if isinstance(b, dict) and b.get("type") == "media_ref"
        ]
        assert len(media_refs) == 1
        assert media_refs[0]["media_id"] == media_id
        assert media_refs[0]["status"] == "ready"
        assert any(t.get("fallback_generated") for t in updated_turn.tool_trace)

        # 验证单卡自定义 2 轮冷却：当前 0 轮间隔应拦截；override_min_turns=0 应放行
        allowed_cd, _ = await worker.check_cooldown(card.id, override_min_turns=2)
        assert allowed_cd is False
        allowed_zero, _ = await worker.check_cooldown(card.id, override_min_turns=0)
        assert allowed_zero is True
    finally:
        await db.close()


async def test_every_turn_image_gen_directive_fallback_and_offline_degradation(tmp_path: Path) -> None:
    """端到端验证 every_turn 模式：在线漏调自动后台补图并保留画风，离线静默纯文本零报错。"""
    from collections.abc import AsyncIterator

    from app.db.models import ImageGenConfig
    from app.engine.orchestrator import TurnOrchestrator
    from app.llm.providers.base import BaseDriver
    from app.llm.registry import LLMRegistry
    from app.llm.types import (
        AssistantMessage,
        LLMContext,
        ModelConfig,
        ModelSlotConfig,
        ProviderConfig,
        StreamDoneEvent,
        StreamEvent,
        StreamOptions,
        TextBlock,
        TextDeltaEvent,
        Usage,
    )
    from app.sandbox.mcp_hub import MCPExposedTool
    from app.sandbox.script_runner import ScriptRunner
    from tests.factories import make_role_contract

    class _RecordingMainAndFallbackDriver(BaseDriver):
        api_type = "openai-completions"

        def __init__(self) -> None:
            self.contexts: list[LLMContext] = []

        async def _stream_impl(
            self,
            provider: ProviderConfig,
            model: ModelConfig,
            context: LLMContext,
            options: StreamOptions,
            client: httpx.AsyncClient,
        ) -> AsyncIterator[StreamEvent]:
            _ = (options, client)
            self.contexts.append(context)
            # 主模型故意不调生图工具，模拟长对话惯性漏调；后台补图提示词提炼模型返回画面描述
            if "场景插画提示词提炼器" in context.system_prompt:
                reply_text = "半写实风格，细雨中的青石街角，女孩撑着透明雨伞回眸微笑，暖黄路灯映照水洼"
            else:
                reply_text = "雨丝顺着伞沿滑落，我停在路灯下回头望向你，微风吹起几缕碎发。"
            yield TextDeltaEvent(content_index=0, delta=reply_text)
            msg = AssistantMessage(
                content=[TextBlock(text=reply_text)],
                provider_id=provider.id,
                api_type=provider.api_type,
                model_name=model.model_name,
                stop_reason="stop",
                usage=Usage(input=60, output=40, total_tokens=100),
            )
            yield StreamDoneEvent(stop_reason="stop", message=msg, usage=msg.usage)

    class _ToggleableImageHub:
        def __init__(self) -> None:
            self.online = True
            self.calls: list[tuple[str, dict[str, Any]]] = []
            self._tool = MCPExposedTool(
                exposed_name="image-mcp__text_to_image",
                server_id="image-mcp",
                raw_name="text_to_image",
                description="文生图",
                input_schema={
                    "type": "object",
                    "properties": {"prompt": {"type": "string"}},
                    "required": ["prompt"],
                },
                expose_to=("main", "media_worker"),
                is_image_tool=True,
            )

        def list_tools_for_agent(self, agent_role: str) -> list[MCPExposedTool]:
            if not self.online:
                return []
            return [self._tool] if agent_role in self._tool.expose_to else []

        def get_exposed_tool(self, exposed_name: str) -> MCPExposedTool | None:
            if self.online and exposed_name == self._tool.exposed_name:
                return self._tool
            return None

        async def call_exposed_tool(
            self,
            exposed_name: str,
            arguments: dict[str, Any] | None = None,
            *,
            timeout: float | None = None,
        ) -> MCPCallResult:
            _ = timeout
            self.calls.append((exposed_name, dict(arguments or {})))
            return MCPCallResult(text="ok", images=[(MINI_PNG_BYTES, "image/png")], is_error=False)

    settings = Settings(workspace_dir=tmp_path / "ws_e2e_img")
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        driver = _RecordingMainAndFallbackDriver()
        registry = LLMRegistry(
            fernet=settings.get_fernet(),
            drivers={"openai-completions": driver},
        )
        registry.reload_from_records(
            providers=[
                ProviderConfig(
                    id="p1",
                    display_name="Mock",
                    api_type="openai-completions",
                    base_url="http://mock.local/v1",
                    api_key_enc="plain:test",
                )
            ],
            models=[
                ModelConfig(
                    id="p1/main-m",
                    provider_id="p1",
                    model_name="main-m",
                    context_window=128000,
                    max_output_tokens=4096,
                )
            ],
            slots=[
                ModelSlotConfig(
                    scope_id="__global__",
                    slot_name="main",
                    model_id="p1/main-m",
                )
            ],
        )

        hub = _ToggleableImageHub()
        ws = WSManager()
        worker = MediaWorker(
            settings=settings,
            repo=repo,
            mcp_hub=hub,  # type: ignore[arg-type]
            ws_manager=ws,
            max_retries=0,
        )
        orchestrator = TurnOrchestrator(
            settings=settings,
            repo=repo,
            llm_registry=registry,
            mcp_hub=hub,  # type: ignore[arg-type]
            media_worker=worker,
            ws_manager=ws,
            script_runner=ScriptRunner(),
        )
        card_id = "card_every_img"
        vfs = orchestrator.get_card_vfs(card_id)
        await vfs.ensure_card_workspace_scaffold("夏晴")
        await orchestrator.get_git_tracker(card_id).ensure_repo()
        await repo.upsert_card(
            CardRecord(
                id=card_id,
                name="夏晴",
                role_contract=make_role_contract("夏晴"),
                image_gen_config=ImageGenConfig(
                    mode="every_turn",
                    style_prompt="半写实风格",
                    enforce_fallback=True,
                ),
            )
        )
        # 关闭该卡 state 以便聚焦生图链路
        await repo.update_card_fields(card_id, state_config={"enabled": False})

        # 场景 1：生图服务在线，主模型漏调 -> 尾部已收到指令 + 后台自动补图挂载 media_ref(ready)
        turn1 = await orchestrator.submit_user_turn(card_id, "我们去雨里走走吧")
        assert turn1.status == "completed", turn1.tool_trace
        main_ctx_1 = driver.contexts[0]
        assert any(t.name == "image-mcp__text_to_image" for t in main_ctx_1.tools)
        assert '<image_gen_directive visibility="internal">' in str(main_ctx_1.messages[-1].content)
        assert "半写实风格" in str(main_ctx_1.messages[-1].content)

        # 等待后台补图兜底任务与 MediaWorker 落盘完成
        pending_fallbacks = list(orchestrator._fallback_media_tasks.get(card_id, ()))
        if pending_fallbacks:
            await asyncio.gather(*pending_fallbacks)
        await worker.wait_all()

        assert len(hub.calls) == 1
        assert hub.calls[0][0] == "image-mcp__text_to_image"
        assert "半写实风格" in str(hub.calls[0][1].get("prompt", ""))
        refreshed_t1 = await repo.get_turn(turn1.id)
        assert refreshed_t1 is not None
        media_refs = [
            b
            for b in (refreshed_t1.assistant_content or [])
            if isinstance(b, dict) and b.get("type") == "media_ref"
        ]
        assert len(media_refs) == 1
        assert media_refs[0]["status"] == "ready"

        # 场景 2：生图服务临时关闭（离线） -> 零报错、无生图工具暴露、无尾部指令、纯文本完成
        hub.online = False
        calls_before = len(driver.contexts)
        turn2 = await orchestrator.submit_user_turn(card_id, "前面有家热饮店，进去避避雨")
        assert turn2.status == "completed"
        main_ctx_2 = driver.contexts[calls_before]
        assert not any(t.name == "image-mcp__text_to_image" for t in main_ctx_2.tools)
        assert "<image_gen_directive" not in str(main_ctx_2.messages[-1].content)
        assert len(hub.calls) == 1
    finally:
        await db.close()


async def test_reference_image_schema_stripping_and_media_worker_injection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证 MainAgent 剥离参考图参数以及 MediaWorker 针对头像/本地图/公网 URL/数组字段与权重的透明注入。"""
    import base64

    from app.db.models import CardRecord, ImageGenConfig
    from app.engine.main_agent import MainAgentExecutor
    from app.llm.registry import LLMRegistry
    from app.sandbox.mcp_hub import MCPCallResult, MCPExposedTool
    from app.sandbox.script_runner import ScriptRunner
    from app.workers import media_worker as mw_mod

    i2i_tool = MCPExposedTool(
        exposed_name="image-mcp__image_to_image",
        server_id="image-mcp",
        raw_name="image_to_image",
        description="图生图编辑",
        input_schema={
            "type": "object",
            "properties": {
                "prompt": {"type": "string"},
                "negative_prompt": {"type": "string"},
                "image_url": {"anyOf": [{"type": "string"}, {"type": "null"}], "default": None},
                "image_base64": {"anyOf": [{"type": "string"}, {"type": "null"}], "default": None},
                "image_urls": {
                    "anyOf": [{"type": "array", "items": {"type": "string"}}, {"type": "null"}],
                    "default": None,
                },
                "image_strength": {"anyOf": [{"type": "number"}, {"type": "null"}], "default": None},
            },
            "required": ["prompt", "negative_prompt"],
        },
        expose_to=("main", "media_worker"),
        is_image_tool=True,
    )
    array_only_tool = MCPExposedTool(
        exposed_name="image-mcp__multi_ref_edit",
        server_id="image-mcp",
        raw_name="multi_ref_edit",
        description="多图编辑",
        input_schema={
            "type": "object",
            "properties": {
                "prompt": {"type": "string"},
                "image_urls": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["prompt", "image_urls"],
        },
        expose_to=("main", "media_worker"),
        is_image_tool=True,
    )

    class _FakeRefMCPHub:
        def __init__(self) -> None:
            self.tools = [i2i_tool, array_only_tool]
            self.calls: list[tuple[str, dict[str, Any]]] = []

        def list_tools_for_agent(self, agent_role: str) -> list[MCPExposedTool]:
            return [t for t in self.tools if agent_role in t.expose_to]

        def get_exposed_tool(self, exposed_name: str) -> MCPExposedTool | None:
            for t in self.tools:
                if t.exposed_name == exposed_name:
                    return t
            return None

        async def call_exposed_tool(
            self,
            exposed_name: str,
            arguments: dict[str, Any] | None = None,
            *,
            timeout: float | None = None,
        ) -> MCPCallResult:
            _ = timeout
            self.calls.append((exposed_name, dict(arguments or {})))
            return MCPCallResult(text="ok", images=[(MINI_PNG_BYTES, "image/png")], is_error=False)

    settings = Settings(workspace_dir=tmp_path / "ws_ref_inject")
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        ws = WSManager()
        hub = _FakeRefMCPHub()
        worker = MediaWorker(
            settings=settings,
            repo=repo,
            mcp_hub=hub,  # type: ignore[arg-type]
            ws_manager=ws,
            max_retries=0,
        )
        registry = LLMRegistry(fernet=settings.get_fernet(), drivers={})
        main_agent = MainAgentExecutor(
            settings=settings,
            llm_registry=registry,
            ws_manager=ws,
            script_runner=ScriptRunner(),
            mcp_hub=hub,  # type: ignore[arg-type]
            media_worker=worker,
        )

        card_id = "card_ref_test"
        await repo.upsert_card(
            CardRecord(
                id=card_id,
                name="苏璃",
                role_contract=make_role_contract("苏璃"),
            )
        )
        uploaded_ref = await worker.save_uploaded_media(
            card_id=card_id,
            data=MINI_PNG_BYTES,
            mime_type="image/png",
        )
        avatar_asset = await worker.save_uploaded_media(
            card_id=card_id,
            data=MINI_PNG_BYTES,
            mime_type="image/png",
        )

        # 1. 本地上传参考图模式：MainAgent ToolDef 剥离互斥参考图参数（含 required 中的 image_urls）
        card_media = await repo.update_card_fields(
            card_id,
            avatar_media_id=avatar_asset.id,
            image_gen_config=ImageGenConfig(
                mode="every_turn",
                reference_image_source="media",
                reference_media_id=uploaded_ref.id,
                reference_strength=1.25,
            ),
        )
        assert card_media is not None
        tool_defs = {t.name: t for t in main_agent.build_tool_defs(card=card_media)}
        i2i_def = tool_defs["image-mcp__image_to_image"]
        assert "image_url" not in i2i_def.parameters["properties"]
        assert "image_base64" not in i2i_def.parameters["properties"]
        assert "image_urls" not in i2i_def.parameters["properties"]
        assert "prompt" in i2i_def.parameters["properties"]
        assert "系统托管说明" in i2i_def.description

        multi_def = tool_defs["image-mcp__multi_ref_edit"]
        assert "image_urls" not in multi_def.parameters["properties"]
        assert "image_urls" not in multi_def.parameters.get("required", [])

        # 2. MediaWorker 后台执行：本地参考图注入 image_base64、清除冲突 image_url、注入 image_strength 与必填 negative_prompt
        res_media = await worker.enqueue_image_generation(
            card_id=card_id,
            turn_id=None,
            exposed_tool_name="image-mcp__image_to_image",
            arguments={"prompt": "夜色海边散步", "image_url": "https://spoofed.invalid/a.png"},
            prompt_summary="夜色海边散步",
            bypass_cooldown=True,
        )
        assert res_media["status"] == "queued"
        await worker.wait_all()
        assert len(hub.calls) == 1
        called_name, called_args = hub.calls[0]
        assert called_name == "image-mcp__image_to_image"
        assert "image_url" not in called_args
        assert called_args["image_base64"] == base64.b64encode(MINI_PNG_BYTES).decode("ascii")
        assert called_args["image_strength"] == 1.25
        assert isinstance(called_args.get("negative_prompt"), str) and called_args["negative_prompt"].strip()

        # 3. 角色头像模式：注入多图 array 字段时自动以 data URI 包装为单元素列表
        await repo.update_card_fields(
            card_id,
            image_gen_config=ImageGenConfig(
                mode="every_turn",
                reference_image_source="avatar",
            ),
        )
        res_avatar = await worker.enqueue_image_generation(
            card_id=card_id,
            turn_id=None,
            exposed_tool_name="image-mcp__multi_ref_edit",
            arguments={"prompt": "雨中执伞"},
            prompt_summary="雨中执伞",
            bypass_cooldown=True,
        )
        assert res_avatar["status"] == "queued"
        await worker.wait_all()
        assert len(hub.calls) == 2
        _, avatar_args = hub.calls[1]
        assert isinstance(avatar_args["image_urls"], list)
        assert len(avatar_args["image_urls"]) == 1
        assert avatar_args["image_urls"][0].startswith("data:image/png;base64,")

        # 4. 外部公网 URL 模式：直传 image_url，清理冲突字段
        async def _fake_validate_public_url(url: str) -> None:
            if "127.0.0.1" in url:
                raise PermissionError("SSRF 拦截")

        monkeypatch.setattr(mw_mod, "_validate_remote_image_url", _fake_validate_public_url)
        await repo.update_card_fields(
            card_id,
            image_gen_config=ImageGenConfig(
                mode="every_turn",
                reference_image_source="url",
                reference_image_url="https://cdn.example.com/char.png",
            ),
        )
        res_url = await worker.enqueue_image_generation(
            card_id=card_id,
            turn_id=None,
            exposed_tool_name="image-mcp__image_to_image",
            arguments={"prompt": "咖啡馆窗边"},
            prompt_summary="咖啡馆窗边",
            bypass_cooldown=True,
        )
        assert res_url["status"] == "queued"
        await worker.wait_all()
        assert len(hub.calls) == 3
        _, url_args = hub.calls[2]
        assert url_args["image_url"] == "https://cdn.example.com/char.png"
        assert "image_base64" not in url_args

        # 5. 内网 SSRF URL 在运行时同样被拦截至 failed 状态，不会发给 MCP
        await repo.update_card_fields(
            card_id,
            image_gen_config=ImageGenConfig(
                mode="every_turn",
                reference_image_source="url",
                reference_image_url="http://127.0.0.1:8080/secret.png",
            ),
        )
        res_ssrf = await worker.enqueue_image_generation(
            card_id=card_id,
            turn_id=None,
            exposed_tool_name="image-mcp__image_to_image",
            arguments={"prompt": "测试拦截"},
            prompt_summary="测试拦截",
            bypass_cooldown=True,
        )
        assert res_ssrf["status"] == "queued"
        await worker.wait_all()
        assert len(hub.calls) == 3
        failed_asset = await repo.get_media_asset(res_ssrf["media_id"])
        assert failed_asset is not None and failed_asset.status == "failed"
    finally:
        await db.close()


async def test_reference_image_rest_security_delete_unbind_and_backup_remap(tmp_path: Path) -> None:
    """验证 REST 跨卡参考图防越权、SSRF 链接拦截、删图自动解绑与单卡备份重命名导入重映射。"""
    import httpx
    import yaml

    from app.backup import export_card_zip, import_card_zip
    from app.db.models import CardRecord
    from app.main import create_app
    from tests.factories import ensure_role_identity, role_yaml

    settings = Settings(
        workspace_dir=tmp_path / "ws_ref_rest",
        auth_token="",
        enable_scheduler=False,
    )
    settings.ensure_workspace_layout()
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        rt = app.state.runtime
        card_a = "card_ref_a"
        card_b = "card_ref_b"
        for cid, cname in ((card_a, "角色甲"), (card_b, "角色乙")):
            vfs = rt.orchestrator.get_card_vfs(cid)
            await vfs.ensure_card_workspace_scaffold(cname)
            (vfs.card_dir / "card.yaml").write_text(
                role_yaml(cname, card_id=cid),
                encoding="utf-8",
            )
            ensure_role_identity(vfs.card_dir, cname)
            await rt.orchestrator.get_git_tracker(cid).ensure_repo()
            await rt.repo.upsert_card(
                CardRecord(id=cid, name=cname, role_contract=make_role_contract(cname))
            )

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            up_a = await client.post(
                "/api/v1/media/upload",
                data={"card_id": card_a},
                files={"file": ("ref_a.png", MINI_PNG_BYTES, "image/png")},
            )
            assert up_a.status_code == 201, up_a.text
            media_a_id = up_a.json()["id"]

            up_b = await client.post(
                "/api/v1/media/upload",
                data={"card_id": card_b},
                files={"file": ("ref_b.png", MINI_PNG_BYTES, "image/png")},
            )
            assert up_b.status_code == 201, up_b.text
            media_b_id = up_b.json()["id"]

            # 1. 禁止跨卡绑定 reference_media_id
            cross_resp = await client.patch(
                f"/api/v1/cards/{card_a}/config",
                json={
                    "image_gen_config": {
                        "reference_image_source": "media",
                        "reference_media_id": media_b_id,
                    }
                },
            )
            assert cross_resp.status_code == 422, cross_resp.text

            # 2. 禁止非法协议与内网 SSRF URL
            for bad_url in (
                "file:///etc/passwd",
                "http://127.0.0.1:8000/a.png",
                "http://169.254.169.254/latest",
            ):
                bad_resp = await client.patch(
                    f"/api/v1/cards/{card_a}/config",
                    json={
                        "image_gen_config": {
                            "reference_image_source": "url",
                            "reference_image_url": bad_url,
                        }
                    },
                )
                assert bad_resp.status_code == 422, f"{bad_url}: {bad_resp.text}"

            # 3. 合法绑定本卡参考图成功，导出整卡 ZIP 并冲突重命名导入时自动重映射 reference_media_id
            ok_resp = await client.patch(
                f"/api/v1/cards/{card_a}/config",
                json={
                    "image_gen_config": {
                        "mode": "every_turn",
                        "reference_image_source": "media",
                        "reference_media_id": media_a_id,
                        "reference_strength": 1.5,
                    }
                },
            )
            assert ok_resp.status_code == 200, ok_resp.text
            zip_path, _zip_name = await export_card_zip(rt, card_a)
            try:
                zip_bytes = zip_path.read_bytes()
            finally:
                zip_path.unlink(missing_ok=True)
            import_res = await import_card_zip(rt, zip_bytes, conflict_strategy="rename")
            cloned_id = import_res["imported_card_id"]
            assert cloned_id != card_a
            cloned_card = await rt.repo.get_card(cloned_id)
            assert cloned_card is not None
            assert cloned_card.image_gen_config.reference_image_source == "media"
            new_ref_mid = cloned_card.image_gen_config.reference_media_id
            assert new_ref_mid is not None and new_ref_mid != media_a_id
            remapped_asset = await rt.repo.get_media_asset(new_ref_mid)
            assert remapped_asset is not None and remapped_asset.card_id == cloned_id
            cloned_yaml = yaml.safe_load(
                (rt.settings.cards_dir / cloned_id / "card.yaml").read_text(encoding="utf-8")
            )
            assert cloned_yaml["image_gen_config"]["reference_media_id"] == new_ref_mid

            # 4. 删除媒体时自动解绑 card_a 的 reference_media_id 并重置为 none
            del_resp = await client.delete(f"/api/v1/media/{media_a_id}")
            assert del_resp.status_code == 200, del_resp.text
            assert card_a in del_resp.json()["affected_card_ids"]
            reloaded_a = await rt.repo.get_card(card_a)
            assert reloaded_a is not None
            assert reloaded_a.image_gen_config.reference_media_id is None
            assert reloaded_a.image_gen_config.reference_image_source == "none"
            reloaded_yaml = yaml.safe_load(
                (rt.settings.cards_dir / card_a / "card.yaml").read_text(encoding="utf-8")
            )
            assert reloaded_yaml["image_gen_config"]["reference_media_id"] is None
            assert reloaded_yaml["image_gen_config"]["reference_image_source"] == "none"


async def test_ssrf_allows_domain_resolved_tun_fake_ip_but_blocks_literals_and_gateways(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证域名解析命中 TUN 透明代理 Fake-IP（198.18.0.0/15, fc00::/18）默认放行，同时拦截字面量、网关与真实私网。"""
    import socket

    from app.workers import media_worker as mw_mod

    dns_table: dict[str, list[tuple[Any, ...]]] = {
        "imgbed.971218.xyz": [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("198.18.21.18", 443)),
        ],
        "dualstack.example.com": [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("198.18.21.19", 443)),
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("fc00::1234", 443, 0, 0)),
        ],
        "gw-probe.example.com": [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("198.18.0.1", 443)),
        ],
        "dns-probe.example.com": [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("198.18.0.2", 443)),
        ],
        "lan-rebind.example.com": [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.10", 443)),
        ],
        "imds6-rebind.example.com": [
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("fd00:ec2::254", 80, 0, 0)),
        ],
    }

    loop = asyncio.get_running_loop()

    async def _fake_getaddrinfo(host: str, port: int, **kwargs: Any) -> list[tuple[Any, ...]]:
        _ = (port, kwargs)
        if host in dns_table:
            return dns_table[host]
        raise OSError(f"unexpected host: {host}")

    monkeypatch.setattr(loop, "getaddrinfo", _fake_getaddrinfo)

    # 1. 公网域名经 TUN 解析为 Fake-IPv4 / Fake-IPv6 时，默认放行并可正常下载图片
    await mw_mod._validate_remote_image_url("https://imgbed.971218.xyz/file/zimage/test.png")
    await mw_mod._validate_remote_image_url("https://dualstack.example.com/pic.png")

    def _ok_png_handler(request: httpx.Request) -> httpx.Response:
        _ = request
        return httpx.Response(200, headers={"content-type": "image/png"}, content=MINI_PNG_BYTES)

    settings_default = Settings(workspace_dir=tmp_path / "ws_fake_ip_ok")
    settings_default.ensure_workspace_layout()
    db = Database(settings_default.db_path)
    await db.connect()
    mock_client = httpx.AsyncClient(transport=httpx.MockTransport(_ok_png_handler))
    try:
        repo = Repository(db)
        ws = WSManager()
        worker = MediaWorker(
            settings=settings_default,
            repo=repo,
            mcp_hub=_FakeMediaMCPHub(lambda n, a: MCPCallResult()),  # type: ignore[arg-type]
            ws_manager=ws,
            http_client=mock_client,
            max_retries=0,
        )
        raw, mime = await worker._download_image_url("https://imgbed.971218.xyz/file/zimage/test.png")
        assert raw == MINI_PNG_BYTES
        assert mime == "image/png"

        # 2. 直接请求字面量 198.18.x.x、TUN 网关 198.18.0.1/0.2、真实私网与 IPv6 云元数据一律拦截
        for blocked_url in (
            "http://198.18.21.18/direct.png",
            "https://gw-probe.example.com/admin.png",
            "https://dns-probe.example.com/dns.png",
            "https://lan-rebind.example.com/lan.png",
            "http://imds6-rebind.example.com/latest",
            "https://router.lan/pic.png",
        ):
            with pytest.raises(PermissionError):
                await worker._download_image_url(blocked_url)

        # 3. 显式关闭 allow_tun_fake_ip 时，域名解析返回 198.18.21.18 也必须被拦截
        worker_strict = MediaWorker(
            settings=Settings(workspace_dir=tmp_path / "ws_fake_ip_strict", allow_tun_fake_ip=False),
            repo=repo,
            mcp_hub=_FakeMediaMCPHub(lambda n, a: MCPCallResult()),  # type: ignore[arg-type]
            ws_manager=ws,
            http_client=mock_client,
            max_retries=0,
        )
        with pytest.raises(PermissionError, match="198.18.21.18"):
            await worker_strict._download_image_url("https://imgbed.971218.xyz/file/zimage/test.png")
    finally:
        await mock_client.aclose()
        await db.close()


async def test_regenerate_turn_media_preserves_ready_variants_and_replaces_failed_attempts(
    tmp_path: Path,
) -> None:
    """验证同提示词重试/再画一张：保留全部历史成功版本、替换失败废帧、自动去 seed 与防并发重入。"""
    import httpx

    from app.db.models import CardRecord, MediaAssetRecord, TurnRecord
    from app.main import create_app
    from app.sandbox.mcp_hub import MCPCallResult, MCPExposedTool
    from tests.factories import ensure_role_identity, role_yaml

    settings = Settings(
        workspace_dir=tmp_path / "ws_regen_media",
        auth_token="",
        enable_scheduler=False,
    )
    settings.ensure_workspace_layout()
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        rt = app.state.runtime
        card_id = "card_regen_media"
        vfs = rt.orchestrator.get_card_vfs(card_id)
        await vfs.ensure_card_workspace_scaffold("林清浅")
        (vfs.card_dir / "card.yaml").write_text(
            role_yaml("林清浅", card_id=card_id),
            encoding="utf-8",
        )
        ensure_role_identity(vfs.card_dir, "林清浅")
        await rt.orchestrator.get_git_tracker(card_id).ensure_repo()
        await rt.repo.upsert_card(
            CardRecord(
                id=card_id,
                name="林清浅",
                role_contract=make_role_contract("林清浅"),
            )
        )

        t2i_tool = MCPExposedTool(
            exposed_name="image-mcp__text_to_image",
            server_id="image-mcp",
            raw_name="text_to_image",
            description="文生图",
            input_schema={
                "type": "object",
                "properties": {
                    "prompt": {"type": "string"},
                    "negative_prompt": {"type": "string"},
                    "seed": {"type": "integer"},
                },
                "required": ["prompt", "negative_prompt"],
            },
            expose_to=("main", "media_worker"),
            is_image_tool=True,
        )

        # 构造可控返回结果与门闩的假 MCPHub
        outcomes: list[str] = ["ok", "ok", "fail", "ok"]
        recorded_calls: list[tuple[str, dict[str, Any]]] = []
        hold_event: asyncio.Event | None = None

        class _ScriptedRegenMCPHub:
            def list_tools_for_agent(self, agent_role: str) -> list[MCPExposedTool]:
                return [t2i_tool] if agent_role in t2i_tool.expose_to else []

            def get_exposed_tool(self, exposed_name: str) -> MCPExposedTool | None:
                return t2i_tool if exposed_name == t2i_tool.exposed_name else None

            async def call_exposed_tool(
                self,
                exposed_name: str,
                arguments: dict[str, Any] | None = None,
                *,
                timeout: float | None = None,
            ) -> MCPCallResult:
                _ = timeout
                recorded_calls.append((exposed_name, dict(arguments or {})))
                if hold_event is not None:
                    await hold_event.wait()
                outcome = outcomes.pop(0) if outcomes else "ok"
                if outcome == "fail":
                    return MCPCallResult(text="模拟远端生图超时", is_error=True)
                return MCPCallResult(
                    text="ok",
                    images=[(MINI_PNG_BYTES, "image/png")],
                    is_error=False,
                )

        rt.media_worker.mcp_hub = _ScriptedRegenMCPHub()  # type: ignore[assignment]
        rt.media_worker._max_retries = 0

        # 预置一轮首图已失败的历史对话（带有固定 seed=42，验证重绘时会移除固定 seed；先建 turn 满足外键约束）
        await rt.repo.create_turn(
            TurnRecord(
                id="turn_regen_1",
                card_id=card_id,
                turn_index=1,
                origin="user",
                user_content=[{"type": "text", "text": "看看巷口"}],
                assistant_content=[
                    {"type": "text", "text": "细雨落在青石板上。"},
                    {"type": "media_ref", "media_id": "m_init_failed", "status": "failed"},
                ],
                tool_trace=[
                    {
                        "agent": "main",
                        "tool_call_id": "call_init_img",
                        "tool_name": "image-mcp__text_to_image",
                        "arguments": {
                            "prompt": "雨夜古巷油纸伞少女，半写实风格",
                            "negative_prompt": "blurry",
                            "seed": 42,
                        },
                        "is_error": False,
                        "is_image_tool": True,
                        "media_status": "failed",
                        "media_id": "m_init_failed",
                    }
                ],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
            )
        )
        failed_initial = MediaAssetRecord(
            id="m_init_failed",
            card_id=card_id,
            turn_id="turn_regen_1",
            mime_type="image/png",
            rel_path=f"{card_id}/202612/m_init_failed.png",
            prompt_used="雨夜古巷油纸伞少女，半写实风格",
            status="failed",
        )
        await rt.repo.create_media_asset(failed_initial)

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # 1. 首图失败后点重试：替换失败废帧，不保留失败占位，生成第 1 张好图 m1，且自动去掉固定 seed
            r1 = await client.post(
                f"/api/v1/cards/{card_id}/turns/turn_regen_1/media/m_init_failed/regenerate"
            )
            assert r1.status_code == 202, r1.text
            m1_id = r1.json()["media_id"]
            assert [v["media_id"] for v in r1.json()["variants"]] == [m1_id]
            await rt.media_worker.wait_all()
            assert "seed" not in recorded_calls[0][1]
            assert recorded_calls[0][1]["prompt"] == "雨夜古巷油纸伞少女，半写实风格"

            turn_after_1 = await rt.repo.get_turn("turn_regen_1")
            assert turn_after_1 is not None
            mref_1 = next(
                b for b in (turn_after_1.assistant_content or []) if b.get("type") == "media_ref"
            )
            assert mref_1["media_id"] == m1_id
            assert mref_1["status"] == "ready"
            assert mref_1["variants"] == [{"media_id": m1_id, "status": "ready"}]

            # 2. 对已成功图 m1 点击“再画一张”：验证绘制期间并发点击返回 409，完成后保留 m1 并追加 m2
            hold_event = asyncio.Event()
            r2 = await client.post(
                f"/api/v1/cards/{card_id}/turns/turn_regen_1/media/{m1_id}/regenerate"
            )
            assert r2.status_code == 202, r2.text
            m2_id = r2.json()["media_id"]
            assert [v["media_id"] for v in r2.json()["variants"]] == [m1_id, m2_id]

            # 绘制未完成时并发点击返回 409
            r_dup = await client.post(
                f"/api/v1/cards/{card_id}/turns/turn_regen_1/media/{m1_id}/regenerate"
            )
            assert r_dup.status_code == 409, r_dup.text

            hold_event.set()
            hold_event = None
            await rt.media_worker.wait_all()

            turn_after_2 = await rt.repo.get_turn("turn_regen_1")
            assert turn_after_2 is not None
            mref_2 = next(
                b for b in (turn_after_2.assistant_content or []) if b.get("type") == "media_ref"
            )
            assert mref_2["media_id"] == m2_id
            assert mref_2["status"] == "ready"
            assert mref_2["variants"] == [
                {"media_id": m1_id, "status": "ready"},
                {"media_id": m2_id, "status": "ready"},
            ]

            # 3. 第 3 次生成失败（m3）：旧图 m1/m2 完好保留且顶层 media_ref 仍为 ready(m2)
            r3 = await client.post(
                f"/api/v1/cards/{card_id}/turns/turn_regen_1/media/{m2_id}/regenerate"
            )
            assert r3.status_code == 202, r3.text
            m3_id = r3.json()["media_id"]
            await rt.media_worker.wait_all()

            turn_after_3 = await rt.repo.get_turn("turn_regen_1")
            assert turn_after_3 is not None
            mref_3 = next(
                b for b in (turn_after_3.assistant_content or []) if b.get("type") == "media_ref"
            )
            assert mref_3["media_id"] == m2_id
            assert mref_3["status"] == "ready"
            assert mref_3["variants"] == [
                {"media_id": m1_id, "status": "ready"},
                {"media_id": m2_id, "status": "ready"},
                {"media_id": m3_id, "status": "failed"},
            ]

            # 4. 失败后再次点击重试：自动替换失败废帧 m3 为 m4，成功后保留干净的 [m1, m2, m4] 三张好图
            r4 = await client.post(
                f"/api/v1/cards/{card_id}/turns/turn_regen_1/media/{m2_id}/regenerate"
            )
            assert r4.status_code == 202, r4.text
            m4_id = r4.json()["media_id"]
            await rt.media_worker.wait_all()

            turn_after_4 = await rt.repo.get_turn("turn_regen_1")
            assert turn_after_4 is not None
            mref_4 = next(
                b for b in (turn_after_4.assistant_content or []) if b.get("type") == "media_ref"
            )
            assert mref_4["media_id"] == m4_id
            assert mref_4["status"] == "ready"
            assert mref_4["variants"] == [
                {"media_id": m1_id, "status": "ready"},
                {"media_id": m2_id, "status": "ready"},
                {"media_id": m4_id, "status": "ready"},
            ]


async def test_fallback_image_uses_full_context_reasoning_budget_and_never_sends_raw_prose(
    tmp_path: Path,
) -> None:
    """验证 auto 显式求图漏调兜底：补图模型获得充裕推理预算与完整上下文，且模型故障时绝不直发小说原文。"""
    from collections.abc import AsyncIterator

    from app.db.models import CardRecord, ImageGenConfig
    from app.engine.orchestrator import TurnOrchestrator
    from app.llm.providers.base import BaseDriver
    from app.llm.registry import LLMRegistry
    from app.llm.types import (
        AssistantMessage,
        LLMContext,
        ModelConfig,
        ModelSlotConfig,
        ProviderConfig,
        StreamDoneEvent,
        StreamEvent,
        StreamOptions,
        TextBlock,
        TextDeltaEvent,
        ThinkingBlock,
        Usage,
    )
    from app.sandbox.mcp_hub import MCPCallResult, MCPExposedTool
    from app.sandbox.script_runner import ScriptRunner
    from app.state.schema import (
        StateCurrent,
        StateField,
        StateGroup,
        StateSchema,
        save_card_state_current,
        save_card_state_schema,
    )
    from tests.factories import ensure_role_identity, role_yaml

    class _ReasoningAwareFallbackDriver(BaseDriver):
        api_type = "openai-completions"

        def __init__(self) -> None:
            self.fallback_calls: list[tuple[LLMContext, StreamOptions]] = []
            self.fail_fallback = False

        async def _stream_impl(
            self,
            provider: ProviderConfig,
            model: ModelConfig,
            context: LLMContext,
            options: StreamOptions,
            client: httpx.AsyncClient,
        ) -> AsyncIterator[StreamEvent]:
            _ = client
            if "场景插画提示词提炼器" in context.system_prompt:
                self.fallback_calls.append((context, options))
                if self.fail_fallback:
                    err_msg = AssistantMessage(
                        content=[],
                        provider_id=provider.id,
                        api_type=provider.api_type,
                        model_name=model.model_name,
                        stop_reason="error",
                        error_message="上游模型临时过载",
                    )
                    yield StreamDoneEvent(stop_reason="error", message=err_msg)
                    return

                # 模拟推理模型先吐大段思考链，再输出画面描述词（未包 JSON 大括号测试容错）
                visual_prompt = (
                    "温暖胶片画风，傍晚旧出租屋厨房中景，黑发及肩的夏晴身穿米色针织毛衣与棉布围裙，"
                    "在暖黄灶台灯光下端着冒热气的汤碗微微回头浅笑，流理台摆着青菜与瓷盘，生活感细腻光影"
                )
                yield TextDeltaEvent(content_index=0, delta=visual_prompt)
                msg = AssistantMessage(
                    content=[
                        ThinkingBlock(thinking="正在分析角色外貌、当前厨房衣着状态与玩家求图意图..." * 30),
                        TextBlock(text=visual_prompt),
                    ],
                    provider_id=provider.id,
                    api_type=provider.api_type,
                    model_name=model.model_name,
                    stop_reason="stop",
                    usage=Usage(input=120, output=180, reasoning=520, total_tokens=820),
                )
                yield StreamDoneEvent(stop_reason="stop", message=msg, usage=msg.usage)
                return

            # 主模型故意不调生图工具，仅输出包含日常算账台词的正文
            prose = "“房租交了300，水电50，剩下的钱你收好，别担心啦。”她笑着端起锅盖，厨房里飘出热气。"
            yield TextDeltaEvent(content_index=0, delta=prose)
            msg = AssistantMessage(
                content=[TextBlock(text=prose)],
                provider_id=provider.id,
                api_type=provider.api_type,
                model_name=model.model_name,
                stop_reason="stop",
                usage=Usage(input=80, output=50, total_tokens=130),
            )
            yield StreamDoneEvent(stop_reason="stop", message=msg, usage=msg.usage)

    class _RequiredNegPromptHub:
        def __init__(self) -> None:
            self.calls: list[tuple[str, dict[str, Any]]] = []
            self._tool = MCPExposedTool(
                exposed_name="image-mcp__text_to_image",
                server_id="image-mcp",
                raw_name="text_to_image",
                description="文生图",
                input_schema={
                    "type": "object",
                    "properties": {
                        "prompt": {"type": "string"},
                        "negative_prompt": {"type": "string"},
                    },
                    "required": ["prompt", "negative_prompt"],
                },
                expose_to=("main", "media_worker"),
                is_image_tool=True,
            )

        def list_tools_for_agent(self, agent_role: str) -> list[MCPExposedTool]:
            return [self._tool] if agent_role in self._tool.expose_to else []

        def get_exposed_tool(self, exposed_name: str) -> MCPExposedTool | None:
            return self._tool if exposed_name == self._tool.exposed_name else None

        async def call_exposed_tool(
            self,
            exposed_name: str,
            arguments: dict[str, Any] | None = None,
            *,
            timeout: float | None = None,
        ) -> MCPCallResult:
            _ = timeout
            self.calls.append((exposed_name, dict(arguments or {})))
            return MCPCallResult(text="ok", images=[(MINI_PNG_BYTES, "image/png")], is_error=False)

    settings = Settings(workspace_dir=tmp_path / "ws_full_ctx_fallback")
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        driver = _ReasoningAwareFallbackDriver()
        registry = LLMRegistry(
            fernet=settings.get_fernet(),
            drivers={"openai-completions": driver},
        )
        registry.reload_from_records(
            providers=[
                ProviderConfig(
                    id="p1",
                    display_name="ReasoningMock",
                    api_type="openai-completions",
                    base_url="http://mock.local/v1",
                    api_key_enc="plain:test",
                )
            ],
            models=[
                ModelConfig(
                    id="p1/deepseek-flash",
                    provider_id="p1",
                    model_name="deepseek-flash",
                    context_window=128000,
                    max_output_tokens=128000,
                    supports_reasoning=True,
                    default_thinking_level="max",
                )
            ],
            slots=[
                ModelSlotConfig(
                    scope_id="__global__",
                    slot_name="main",
                    model_id="p1/deepseek-flash",
                )
            ],
        )

        hub = _RequiredNegPromptHub()
        ws = WSManager()
        worker = MediaWorker(
            settings=settings,
            repo=repo,
            mcp_hub=hub,  # type: ignore[arg-type]
            ws_manager=ws,
            max_retries=0,
        )
        orchestrator = TurnOrchestrator(
            settings=settings,
            repo=repo,
            llm_registry=registry,
            mcp_hub=hub,  # type: ignore[arg-type]
            media_worker=worker,
            ws_manager=ws,
            script_runner=ScriptRunner(),
        )

        card_id = "card_auto_ctx_fallback"
        vfs = orchestrator.get_card_vfs(card_id)
        await vfs.ensure_card_workspace_scaffold("夏晴")
        (vfs.card_dir / "card.yaml").write_text(
            role_yaml("夏晴", card_id=card_id),
            encoding="utf-8",
        )
        ensure_role_identity(vfs.card_dir, "夏晴")
        (vfs.card_dir / "MainAgentWorkSpace" / "IDENTITY.md").write_text(
            "# 夏晴\n外貌特征：黑发及肩，琥珀色眼眸，气质温和。\n",
            encoding="utf-8",
        )
        schema = StateSchema(
            version=1,
            groups=[StateGroup(id="scene", label="场景与状态")],
            fields=[
                StateField(
                    key="location",
                    label="当前地点",
                    type="text",
                    group="scene",
                    default="旧出租屋厨房",
                ),
                StateField(
                    key="outfit",
                    label="当前穿着",
                    type="text",
                    group="scene",
                    default="米色针织毛衣与棉布围裙",
                ),
            ],
        )
        save_card_state_schema(vfs.card_dir, schema)
        save_card_state_current(
            vfs.card_dir,
            StateCurrent(
                values={"location": "旧出租屋厨房", "outfit": "米色针织毛衣与棉布围裙"},
                last_turn_index=0,
                last_patches=[],
            ),
        )
        await orchestrator.get_git_tracker(card_id).ensure_repo()
        await repo.upsert_card(
            CardRecord(
                id=card_id,
                name="夏晴",
                role_contract=make_role_contract("夏晴"),
                image_gen_config=ImageGenConfig(
                    mode="auto",
                    style_prompt="温暖胶片画风",
                    enforce_fallback=True,
                ),
            )
        )
        await repo.update_card_fields(card_id, state_config={"enabled": False})

        # 场景 1：auto 模式下玩家明确求图但主模型漏调 -> 触发全上下文模型补图，绝不发小说算账原文
        t1 = await orchestrator.submit_user_turn(card_id, "给我画一张你现在在厨房做饭的插画")
        assert t1.status == "completed"
        pending_1 = list(orchestrator._fallback_media_tasks.get(card_id, ()))
        if pending_1:
            await asyncio.gather(*pending_1)
        await worker.wait_all()

        assert len(driver.fallback_calls) == 1
        fb_ctx, fb_opts = driver.fallback_calls[0]
        assert fb_opts.max_tokens is not None and fb_opts.max_tokens >= 4096
        fb_user_msg = str(fb_ctx.messages[0].content)
        assert "黑发及肩" in fb_user_msg
        assert "米色针织毛衣与棉布围裙" in fb_user_msg
        assert "旧出租屋厨房" in fb_user_msg
        assert "给我画一张你现在在厨房做饭的插画" in fb_user_msg

        assert len(hub.calls) == 1
        sent_args = hub.calls[0][1]
        assert "米色针织毛衣与棉布围裙" in sent_args["prompt"]
        assert "房租交了300" not in sent_args["prompt"]
        assert isinstance(sent_args.get("negative_prompt"), str) and sent_args["negative_prompt"].strip()

        # 场景 2：当补图模型槽位故障时，严禁把未提炼的小说台词原文裸发给生图 MCP
        driver.fail_fallback = True
        t2 = await orchestrator.submit_user_turn(card_id, "再给我发张你端菜的照片")
        assert t2.status == "completed"
        pending_2 = list(orchestrator._fallback_media_tasks.get(card_id, ()))
        if pending_2:
            await asyncio.gather(*pending_2)
        await worker.wait_all()

        assert len(driver.fallback_calls) == 2
        assert len(hub.calls) == 1
    finally:
        await db.close()








