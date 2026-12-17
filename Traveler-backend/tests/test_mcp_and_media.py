"""MCPHub 常驻连接池（真实 stdio 子进程）与 MediaWorker 异步生图回填单元测试。"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

from app.config import Settings
from app.db.database import Database
from app.db.models import CardRecord, TurnRecord, now_ts
from app.db.repositories import Repository
from app.sandbox.mcp_hub import MCPHub
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MediaWorker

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

    await repo.upsert_card(CardRecord(id="Card_001", name="艾琳"))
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
