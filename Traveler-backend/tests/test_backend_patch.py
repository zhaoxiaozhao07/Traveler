"""后端增量补丁、前端支撑接口与静态产物 SPA 托管测试套件。"""

from __future__ import annotations

import base64
import json
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import aiosqlite
import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.db.database import Database
from app.db.models import (
    CardRecord,
    DreamConfig,
    MediaAssetRecord,
    ModelRecord,
    ModelSlotRecord,
    ProviderRecord,
    ScheduledJobRecord,
    TurnRecord,
)
from app.db.repositories import Repository
from app.engine.context_assembler import assemble_main_context, build_user_message_from_blocks
from app.engine.orchestrator import TurnOrchestrator
from app.llm.providers.base import BaseDriver
from app.llm.registry import LLMRegistry
from app.llm.types import (
    AssistantMessage,
    ImageBlock,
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
    ToolCallBlock,
    ToolCallEndEvent,
    ToolCallStartEvent,
    Usage,
)
from app.main import create_app
from app.narrative import RoleSnapshot
from app.sandbox.mcp_hub import MCPCallResult, MCPExposedTool
from app.sandbox.script_runner import ScriptRunner
from app.sandbox.vfs import AgentRole, CardVFS
from app.transport.relay_adapter import TransportKind
from app.transport.ws_manager import WSManager
from app.workers.compactor import ContextCompactor
from app.workers.dreamer import MemoryDreamer
from app.workers.facts import MemoryFact
from app.workers.media_worker import MediaWorker
from app.workers.memory_extractor import MemoryExtractor
from app.workers.scheduler import IdleScheduler
from tests.factories import ensure_role_identity, make_role_contract, role_yaml

_TINY_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


class _PatchFakeDriver(BaseDriver):
    """覆盖做梦、Heartbeat、普通对话与工具调用的脚本化测试驱动。"""

    api_type = "openai-completions"

    def __init__(self, *, heartbeat_action: str = "SEND") -> None:
        self.heartbeat_action = heartbeat_action
        self.calls: list[dict[str, Any]] = []

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        _ = client
        self.calls.append(
            {
                "system_prompt": context.system_prompt,
                "messages": list(context.messages),
                "session_id": options.session_id,
            }
        )
        sys_prompt = context.system_prompt
        if "主动消息（Heartbeat）" in sys_prompt:
            reply_text = json.dumps(
                {
                    "action": self.heartbeat_action,
                    "note": "窗外起风了，问候一下用户今晚过得怎么样。" if self.heartbeat_action == "SEND" else "",
                    "request_image": False,
                    "image_prompt": "",
                },
                ensure_ascii=False,
            )
        elif "离线记忆整理" in sys_prompt or "离线整理器" in sys_prompt or "memory_md" in sys_prompt:
            reply_text = json.dumps(
                {
                    "memory_md": "# 核心长期记忆\n- 完成了单卡手动做梦整理。",
                    "user_md": "# 用户画像\n- 喜欢在夜间安静交流。",
                    "summary": "整理今日记忆。",
                },
                ensure_ascii=False,
            )
        elif "幕后全局导演" in sys_prompt:
            reply_text = json.dumps({"tier": "PASS", "note": "", "state_changed": False}, ensure_ascii=False)
        else:
            reply_text = "夜风很轻，我一直在银钟塔这边等你。"

        usage = Usage(input=32, output=16, total_tokens=48, cost=0.0005)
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
        yield TextDeltaEvent(content_index=0, delta=reply_text)
        yield TextEndEvent(content_index=0)
        yield StreamDoneEvent(stop_reason="stop", message=msg, usage=usage)


class _MemWSChannel:
    """捕获 WSManager 瞬态事件与同步事件的内存通道。"""

    def __init__(self) -> None:
        self.channel_id = "patch-test-ws"
        self.transport_kind: TransportKind = "direct_ws"
        self.max_frame_bytes = 1024 * 1024
        self.messages: list[dict[str, Any]] = []

    async def send_json(self, payload: dict[str, Any]) -> None:
        self.messages.append(payload)

    async def send_bytes(self, data: bytes) -> None:
        _ = data

    async def close(self, code: int = 1000, reason: str = "") -> None:
        _ = (code, reason)

    def is_open(self) -> bool:
        return True


# =============================================================================
# 1. 数据库幂等迁移、app_settings 与 list_media_assets 测试
# =============================================================================


async def test_db_idempotent_migration_app_settings_and_list_media(tmp_path: Path) -> None:
    """验证旧库自动迁移 dream_config_json、app_settings 读写以及媒体列表倒序过滤。"""
    db_path = tmp_path / "legacy.db"
    # 模拟不含 dream_config_json 列且不含 app_settings 表的旧版 SQLite 数据库
    async with aiosqlite.connect(str(db_path)) as raw_conn:
        await raw_conn.execute(
            """
            CREATE TABLE cards (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                avatar_media_id TEXT,
                trigger_config_json TEXT NOT NULL,
                heartbeat_config_json TEXT NOT NULL,
                compact_ratio REAL DEFAULT 0.90,
                compact_max_tokens INTEGER,
                retain_director_notes INTEGER DEFAULT 1,
                turns_since_back INTEGER DEFAULT 0,
                next_back_threshold INTEGER DEFAULT 3,
                unread_proactive_count INTEGER DEFAULT 0,
                last_user_activity_at INTEGER DEFAULT 0,
                frozen_system_prompt TEXT,
                frozen_prompt_version INTEGER DEFAULT 0,
                prefix_dirty INTEGER DEFAULT 1,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """
        )
        await raw_conn.execute(
            """
            INSERT INTO cards (
                id, name, trigger_config_json, heartbeat_config_json, created_at, updated_at
            ) VALUES ('LegacyCard', '旧角色', '{}', '{}', 1000, 1000)
            """
        )
        await raw_conn.commit()

    # 首次连接触发幂等迁移
    db = Database(db_path)
    await db.connect()
    try:
        repo = Repository(db)
        # 缺契约的旧行不会被推断为有效角色卡；迁移列仍可从原始数据读取。
        assert await repo.get_card("LegacyCard") is None
        row = await db.fetchone("SELECT dream_config_json FROM cards WHERE id = ?", ("LegacyCard",))
        assert row is not None and row["dream_config_json"] is not None

        # app_settings 读写（含布尔 False 与数值 0 等边界值）
        assert await repo.get_app_setting("missing_key", "fallback") == "fallback"
        await repo.set_app_setting("default_dream_cron", "30 3 * * *")
        await repo.set_app_setting("flag_false", False)
        await repo.set_app_setting("zero_val", 0)
        assert await repo.get_app_setting("default_dream_cron") == "30 3 * * *"
        assert await repo.get_app_setting("flag_false") is False
        assert await repo.get_app_setting("zero_val") == 0

        # list_media_assets 倒序与多条件过滤
        await repo.upsert_card(CardRecord(id="Card_B", name="角色B", role_contract=make_role_contract("角色B")))
        m1 = await repo.create_media_asset(
            MediaAssetRecord(
                id="m_1",
                card_id="LegacyCard",
                mime_type="image/png",
                rel_path="LegacyCard/202612/m_1.png",
                status="pending",
                created_at=100,
            )
        )
        m2 = await repo.create_media_asset(
            MediaAssetRecord(
                id="m_2",
                card_id="LegacyCard",
                mime_type="image/png",
                rel_path="LegacyCard/202612/m_2.png",
                status="ready",
                created_at=300,
            )
        )
        m3 = await repo.create_media_asset(
            MediaAssetRecord(
                id="m_3",
                card_id="Card_B",
                mime_type="image/jpeg",
                rel_path="Card_B/202612/m_3.jpg",
                status="ready",
                created_at=200,
            )
        )
        _ = (m1, m2, m3)

        all_media = await repo.list_media_assets()
        assert [m.id for m in all_media] == ["m_2", "m_3", "m_1"]
        card_ready = await repo.list_media_assets(card_id="LegacyCard", status="ready")
        assert [m.id for m in card_ready] == ["m_2"]
        limited = await repo.list_media_assets(limit=2)
        assert [m.id for m in limited] == ["m_2", "m_3"]
    finally:
        await db.close()

    # 再次连接确保迁移完全幂等
    db2 = Database(db_path)
    await db2.connect()
    await db2.close()


# =============================================================================
# 2. 单卡做梦开关、单卡 cron 覆写与调度联动测试
# =============================================================================


async def test_dream_config_disable_override_and_manual_execution(tmp_path: Path) -> None:
    """验证 dream_config.enabled=False 取消/跳过自动做梦、手动仍可执行，以及单卡 cron_expr 覆写生效。"""
    settings = Settings(
        workspace_dir=tmp_path / "MainWorkSpace",
        enable_scheduler=False,
        default_dream_cron="0 2 * * *",
    )
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    repo = Repository(db)

    try:
        await repo.upsert_provider(
            ProviderRecord(
                id="mock",
                display_name="Mock",
                api_type="openai-completions",
                base_url="https://mock.local/v1",
                api_key_enc="plain:key",
            )
        )
        await repo.upsert_model(
            ModelRecord(
                id="mock/rp",
                provider_id="mock",
                model_name="rp",
                context_window=8192,
            )
        )
        for slot_name in ("main", "back", "memory", "compact", "heartbeat"):
            await repo.upsert_model_slot(
                ModelSlotRecord(scope_id="__global__", slot_name=slot_name, model_id="mock/rp")  # type: ignore[arg-type]
            )

        driver = _PatchFakeDriver()
        registry = LLMRegistry(drivers={"openai-completions": driver})
        await registry.reload_from_db(db)
        ws_manager = WSManager()
        media_worker = MediaWorker(settings=settings, repo=repo, mcp_hub=None, ws_manager=ws_manager)  # type: ignore[arg-type]
        orchestrator = TurnOrchestrator(
            settings=settings,
            repo=repo,
            llm_registry=registry,
            mcp_hub=None,
            media_worker=media_worker,
            ws_manager=ws_manager,
            script_runner=ScriptRunner(),
        )

        # 准备带 dream_config 的 card.yaml，验证 rescan_cards 解析
        card_dir = settings.cards_dir / "Card_Dream"
        (card_dir / "MainAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
        (card_dir / "BackAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
        (card_dir / "card.yaml").write_text(
            role_yaml("织梦者", card_id="Card_Dream", extra={"dream_config": {"enabled": False, "cron_expr": "30 4 * * *"}}),
            encoding="utf-8",
        )
        ensure_role_identity(card_dir, "织梦者")
        (card_dir / "MainAgentWorkSpace" / "Memories" / "daily" / "2026-05-01.md").write_text(
            "- 今日新增角色记忆。\n",
            encoding="utf-8",
        )

        cards = await orchestrator.rescan_cards()
        assert len(cards) == 1
        assert cards[0].dream_config.enabled is False
        assert cards[0].dream_config.cron_expr == "30 4 * * *"

        dreamer = MemoryDreamer(settings, repo, registry, orchestrator, ws_manager)
        scheduler = IdleScheduler(
            settings=settings,
            repo=repo,
            runtime=orchestrator,
            memory_extractor=MemoryExtractor(settings, repo, registry, orchestrator),
            compactor=ContextCompactor(settings, repo, registry, orchestrator, ws_manager),
            dreamer=dreamer,
            media_worker=media_worker,
            ws_manager=ws_manager,
            heartbeat_decider=orchestrator.back_agent,
            proactive_runner=orchestrator,
            tz=UTC,
        )

        base_ts = int(datetime(2026, 5, 1, 1, 0, 0, tzinfo=UTC).timestamp())

        # 1) dream_config.enabled=False：自动运行跳过，ensure_dream_job 返回 None
        skipped = await dreamer.run_dream("Card_Dream", manual=False, now_epoch=base_ts)
        assert skipped == {"status": "skipped", "card_id": "Card_Dream", "reason": "dream_disabled"}
        assert await scheduler.ensure_dream_job("Card_Dream", now_epoch=base_ts) is None

        # 即使手工插入一条到期 dream 任务，tick_once 执行前检查也会置为 cancelled 且不重排
        stale_dream = await repo.create_job(
            ScheduledJobRecord(
                card_id="Card_Dream",
                job_type="dream",
                run_at=base_ts,
                cron_expr="0 2 * * *",
                status="pending",
            )
        )
        assert await scheduler.tick_once(now_epoch=base_ts) == 1
        cancelled_job = await repo.get_job(stale_dream.id)
        assert cancelled_job is not None and cancelled_job.status == "cancelled"
        assert len(driver.calls) == 0

        # 2) manual=True 绕过开关但严格溯源：无可验证事实时不调用模型、不写入长期记忆。
        manual_res = await dreamer.run_dream("Card_Dream", manual=True, now_epoch=base_ts)
        assert manual_res["status"] == "completed" and manual_res["rejected"]
        assert len(driver.calls) == 0

        # 3) 开启单卡做梦并校验单卡 cron_expr ('30 4 * * *') 生效
        await repo.update_card_fields(
            "Card_Dream",
            dream_config=DreamConfig(enabled=True, cron_expr="30 4 * * *"),
        )
        job1 = await scheduler.ensure_dream_job("Card_Dream", now_epoch=base_ts)
        assert job1 is not None
        assert job1.cron_expr == "30 4 * * *"
        assert job1.run_at == int(datetime(2026, 5, 1, 4, 30, 0, tzinfo=UTC).timestamp())

        # 变更单卡 cron_expr -> 取消旧任务并按新 cron 重建
        await repo.update_card_fields(
            "Card_Dream",
            dream_config=DreamConfig(enabled=True, cron_expr="15 6 * * *"),
        )
        job2 = await scheduler.ensure_dream_job("Card_Dream", now_epoch=base_ts)
        assert job2 is not None
        assert job2.id != job1.id
        assert job2.cron_expr == "15 6 * * *"
        assert job2.run_at == int(datetime(2026, 5, 1, 6, 15, 0, tzinfo=UTC).timestamp())
        old_job1 = await repo.get_job(job1.id)
        assert old_job1 is not None and old_job1.status == "cancelled"

        # 再次关闭开关 -> 自动取消 pending dream 任务
        await repo.update_card_fields(
            "Card_Dream",
            dream_config=DreamConfig(enabled=False, cron_expr="15 6 * * *"),
        )
        assert await scheduler.ensure_dream_job("Card_Dream", now_epoch=base_ts) is None
        old_job2 = await repo.get_job(job2.id)
        assert old_job2 is not None and old_job2.status == "cancelled"
    finally:
        await db.close()


# =============================================================================
# 3. 多模态 media_ref 解析与 MainAgent tool_start / tool_end 瞬态事件测试
# =============================================================================


async def test_context_assembler_media_ref_and_base64_image_compat(tmp_path: Path) -> None:
    """验证 build_user_message_from_blocks 与 assemble_main_context 解析 media_ref 并兼容既有 image 块。"""
    db = Database(tmp_path / "app.db")
    await db.connect()
    repo = Repository(db)
    media_dir = tmp_path / "media"
    media_dir.mkdir(parents=True)

    try:
        # 1) 直接调用 build_user_message_from_blocks（兼测既有 image 与经 card_id+media_assets_map 校验的 media_ref）
        direct_file = media_dir / "direct_m1.png"
        direct_file.write_bytes(_TINY_PNG)
        inline_b64 = base64.b64encode(b"inline-img").decode("ascii")
        direct_asset = MediaAssetRecord(
            id="direct_m1",
            card_id="Card_Direct",
            mime_type="image/png",
            rel_path="direct_m1.png",
            status="ready",
        )

        msg = await build_user_message_from_blocks(
            [
                {"type": "text", "text": "看看这两张图"},
                {"type": "image", "data": inline_b64, "mime_type": "image/jpeg"},
                {"type": "media_ref", "media_id": "direct_m1"},
            ],
            media_dir=media_dir,
            card_id="Card_Direct",
            media_assets_map={"direct_m1": direct_asset},
        )
        assert msg is not None
        assert isinstance(msg.content, list)
        img_blocks = [b for b in msg.content if isinstance(b, ImageBlock)]
        assert len(img_blocks) == 2
        assert img_blocks[0].mime_type == "image/jpeg"
        assert img_blocks[0].data == inline_b64
        assert img_blocks[1].mime_type == "image/png"
        assert base64.b64decode(img_blocks[1].data) == _TINY_PNG

        # 2) 通过 assemble_main_context 从 media_assets 表 rel_path 解析用户上传图
        global_skills = tmp_path / "Skills"
        global_skills.mkdir()
        card_dir = tmp_path / "CharacterCards" / "Card_Vision"
        vfs = CardVFS(card_dir=card_dir, global_skills_dir=global_skills, card_id="Card_Vision", repo=repo)
        await vfs.ensure_card_workspace_scaffold("视觉测试角色")
        card = await repo.upsert_card(CardRecord(id="Card_Vision", name="视觉测试角色", role_contract=make_role_contract("视觉测试角色")))

        rel = "Card_Vision/202612/uploaded_001.png"
        abs_img = media_dir / rel
        abs_img.parent.mkdir(parents=True, exist_ok=True)
        abs_img.write_bytes(_TINY_PNG)
        await repo.create_media_asset(
            MediaAssetRecord(
                id="uploaded_001",
                card_id="Card_Vision",
                mime_type="image/png",
                rel_path=rel,
                status="ready",
            )
        )

        assembled = await assemble_main_context(
            repo=repo,
            card=card,
            vfs=vfs,
            card_dir=card_dir,
            global_skills_dir=global_skills,
            current_user_blocks=[
                {"type": "text", "text": "这是我拍的照片"},
                {"type": "media_ref", "media_id": "uploaded_001", "mime_type": "image/png"},
            ],
            media_dir=media_dir,
        )
        last_msg = assembled.llm_context.messages[-1]
        assert isinstance(last_msg.content, list)
        assembled_imgs = [b for b in last_msg.content if isinstance(b, ImageBlock)]
        assert len(assembled_imgs) == 1
        assert assembled_imgs[0].mime_type == "image/png"
        assert base64.b64decode(assembled_imgs[0].data) == _TINY_PNG
    finally:
        await db.close()


async def test_main_agent_broadcasts_tool_start_and_tool_end_events(tmp_path: Path) -> None:
    """验证 MainAgent 执行内置工具和生图 MCP 工具前后分别广播 tool_start / tool_end 瞬态事件。"""
    step = 0

    class _ToolDriver(BaseDriver):
        api_type = "openai-completions"

        async def _stream_impl(
            self,
            provider: ProviderConfig,
            model: ModelConfig,
            context: LLMContext,
            options: StreamOptions,
            client: httpx.AsyncClient,
        ) -> AsyncIterator[StreamEvent]:
            nonlocal step
            _ = (context, options, client)
            step += 1
            yield StreamStartEvent()
            if step == 1:
                tc1 = ToolCallBlock(id="call_read_1", name="read_file", arguments={"path": "SOUL.md"})
                tc2 = ToolCallBlock(
                    id="call_img_1",
                    name="studio__draw",
                    arguments={"prompt": "月光下的钟楼"},
                )
                yield ToolCallStartEvent(content_index=0, id=tc1.id, name=tc1.name)
                yield ToolCallEndEvent(content_index=0, tool_call=tc1)
                yield ToolCallStartEvent(content_index=1, id=tc2.id, name=tc2.name)
                yield ToolCallEndEvent(content_index=1, tool_call=tc2)
                msg = AssistantMessage(
                    content=[tc1, tc2],
                    provider_id=provider.id,
                    api_type=provider.api_type,
                    model_name=model.model_name,
                    stop_reason="tool_use",
                )
                yield StreamDoneEvent(stop_reason="tool_use", message=msg, usage=Usage())
                return

            text = "工具调用完毕，画作已在绘制中。"
            yield TextStartEvent(content_index=0)
            yield TextDeltaEvent(content_index=0, delta=text)
            yield TextEndEvent(content_index=0)
            msg = AssistantMessage(
                content=[TextBlock(text=text)],
                provider_id=provider.id,
                api_type=provider.api_type,
                model_name=model.model_name,
                stop_reason="stop",
            )
            yield StreamDoneEvent(stop_reason="stop", message=msg, usage=Usage())

    class _FakeImgHub:
        def __init__(self) -> None:
            self._tool = MCPExposedTool(
                exposed_name="studio__draw",
                server_id="studio",
                raw_name="draw",
                description="生图",
                input_schema={"type": "object", "properties": {"prompt": {"type": "string"}}},
                expose_to=("main",),
                is_image_tool=True,
            )

        def list_tools_for_agent(self, role: str) -> list[MCPExposedTool]:
            return [self._tool] if role == "main" else []

        async def call_exposed_tool(
            self,
            exposed_name: str,
            arguments: dict[str, Any] | None = None,
            *,
            timeout: float | None = None,
        ) -> MCPCallResult:
            _ = (exposed_name, arguments, timeout)
            return MCPCallResult(text="ok", images=[(_TINY_PNG, "image/png")], is_error=False)

    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace")
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    repo = Repository(db)
    try:
        await repo.upsert_provider(
            ProviderRecord(
                id="mock",
                display_name="Mock",
                api_type="openai-completions",
                base_url="https://mock.local/v1",
                api_key_enc="plain:key",
            )
        )
        await repo.upsert_model(
            ModelRecord(id="mock/m1", provider_id="mock", model_name="m1", context_window=8192)
        )
        await repo.upsert_model_slot(
            ModelSlotRecord(scope_id="__global__", slot_name="main", model_id="mock/m1")
        )
        registry = LLMRegistry(drivers={"openai-completions": _ToolDriver()})
        await registry.reload_from_db(db)

        ws_manager = WSManager()
        channel = _MemWSChannel()
        await ws_manager.register(channel)
        fake_hub = _FakeImgHub()
        media_worker = MediaWorker(
            settings=settings,
            repo=repo,
            mcp_hub=fake_hub,  # type: ignore[arg-type]
            ws_manager=ws_manager,
        )
        orchestrator = TurnOrchestrator(
            settings=settings,
            repo=repo,
            llm_registry=registry,
            mcp_hub=fake_hub,  # type: ignore[arg-type]
            media_worker=media_worker,
            ws_manager=ws_manager,
            script_runner=ScriptRunner(),
        )

        card_dir = settings.cards_dir / "Card_Tool"
        (card_dir / "MainAgentWorkSpace").mkdir(parents=True)
        (card_dir / "card.yaml").write_text(role_yaml("工具测试", card_id="Card_Tool"), encoding="utf-8")
        ensure_role_identity(card_dir, "工具测试")
        await orchestrator.rescan_cards()
        await orchestrator.get_card_vfs("Card_Tool").write_file(AgentRole.ADMIN, "MainAgentWorkSpace/SOUL.md", "角色灵魂设定。")
        await repo.update_card_fields("Card_Tool", next_back_threshold=99)

        turn = await orchestrator.submit_user_turn("Card_Tool", "帮我读一下设定并画张图")
        await media_worker.wait_all(timeout=5.0)
        assert turn.status == "completed"

        transient = [m for m in channel.messages if m["kind"] == "transient"]
        starts = [m for m in transient if m["event_type"] == "tool_start"]
        ends = [m for m in transient if m["event_type"] == "tool_end"]

        assert [s["payload"]["tool_name"] for s in starts] == ["read_file", "studio__draw"]
        assert [e["payload"]["tool_name"] for e in ends] == ["read_file", "studio__draw"]

        # 检查字段完整对齐
        read_end = ends[0]["payload"]
        assert read_end["turn_id"] == turn.id
        assert read_end["tool_call_id"] == "call_read_1"
        assert read_end["is_error"] is False
        assert "角色灵魂设定" in read_end["result_preview"]
        assert read_end["is_image_tool"] is False

        img_end = ends[1]["payload"]
        assert img_end["turn_id"] == turn.id
        assert img_end["tool_call_id"] == "call_img_1"
        assert img_end["is_image_tool"] is True
        assert img_end["media_status"] == "queued"
        assert img_end["media_id"] is not None
    finally:
        await db.close()


# =============================================================================
# 4. REST API 完整对齐测试（abort / dream_config / media / jobs / heartbeat / runtime settings）
# =============================================================================


def test_rest_api_patch_endpoints_and_runtime_settings_persistence(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证 abort 修复、dream_config 开关、media/jobs 列表、heartbeat 手动触发与 runtime 设置持久化。"""
    workspace = tmp_path / "MainWorkSpace"
    dist_dir = tmp_path / "no_dist"
    monkeypatch.setenv("WEB_DIST_DIR", str(dist_dir))

    settings = Settings(
        workspace_dir=workspace,
        auth_token="patch-token",
        enable_scheduler=False,
        default_dream_cron="0 2 * * *",
    )
    settings.ensure_workspace_layout()

    # 预置两张角色卡：Card_A 沿用全局做梦 Cron，Card_B 自定义单卡 Cron
    for cid, card_name, extra in (
        ("Card_A", "艾琳", None),
        ("Card_B", "塞琳", {"dream_config": {"enabled": True, "cron_expr": "45 5 * * *"}}),
    ):
        cdir = settings.cards_dir / cid
        (cdir / "MainAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
        (cdir / "BackAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
        (cdir / "card.yaml").write_text(role_yaml(card_name, card_id=cid, extra=extra), encoding="utf-8")
        ensure_role_identity(cdir, card_name)
        (cdir / "MainAgentWorkSpace" / "Memories" / "daily" / "2026-05-01.md").write_text(
            "- 每日测试记忆。\n",
            encoding="utf-8",
        )

    fake_driver = _PatchFakeDriver(heartbeat_action="SEND")
    registry = LLMRegistry(
        fernet=settings.get_fernet(),
        drivers={"openai-completions": fake_driver},
    )
    app = create_app(settings=settings, llm_registry=registry)
    headers = {"Authorization": "Bearer patch-token"}

    with TestClient(app) as client:
        # 1. Rescan 生成两张卡片与对应 dream 任务
        rescan = client.post("/api/v1/cards/rescan", headers=headers)
        assert rescan.status_code == 200
        assert rescan.json()["count"] == 2

        # 2. 修复后的 POST /turns/abort 正常返回 200（无运行中回合时 aborted=False，不报 TypeError）
        abort_resp = client.post("/api/v1/cards/Card_A/turns/abort", headers=headers)
        assert abort_resp.status_code == 200
        assert abort_resp.json() == {"card_id": "Card_A", "aborted": False}

        # 3. 缺失模型槽位时触发 heartbeat/trigger 返回清晰 400 错误
        hb_missing_slot = client.post("/api/v1/cards/Card_A/heartbeat/trigger", headers=headers)
        assert hb_missing_slot.status_code == 400

        # 注册 Provider / Model / Slots
        assert (
            client.post(
                "/api/v1/providers",
                headers=headers,
                json={
                    "id": "demo",
                    "display_name": "Demo",
                    "api_type": "openai-completions",
                    "base_url": "https://api.example.com/v1",
                    "api_key": "sk-patch-demo-key",
                },
            ).status_code
            == 201
        )
        assert (
            client.post(
                "/api/v1/models",
                headers=headers,
                json={
                    "provider_id": "demo",
                    "model_name": "rp-1",
                    "context_window": 32000,
                },
            ).status_code
            == 201
        )
        assert (
            client.put(
                "/api/v1/model-slots/__global__",
                headers=headers,
                json={
                    "slots": [
                        {"slot_name": "main", "model_id": "demo/rp-1"},
                        {"slot_name": "back", "model_id": "demo/rp-1"},
                        {"slot_name": "memory", "model_id": "demo/rp-1"},
                        {"slot_name": "heartbeat", "model_id": "demo/rp-1"},
                    ]
                },
            ).status_code
            == 200
        )

        # 4. 手动触发 heartbeat/trigger 正常执行并返回 SEND 结果与新 proactive turn
        hb_ok = client.post("/api/v1/cards/Card_A/heartbeat/trigger", headers=headers)
        assert hb_ok.status_code == 200
        hb_data = hb_ok.json()
        assert hb_data["card_id"] == "Card_A"
        assert hb_data["action"] == "SEND"
        assert hb_data["turn_id"] is not None
        assert hb_data["turn_index"] == 1

        # 5. GET /api/v1/jobs 查询与过滤
        jobs_a = client.get("/api/v1/jobs?card_id=Card_A&job_type=dream&status=pending", headers=headers)
        assert jobs_a.status_code == 200
        assert len(jobs_a.json()) == 1
        assert jobs_a.json()[0]["cron_expr"] == "0 2 * * *"

        # 6. PATCH /api/v1/cards/{id}/config 更新 dream_config 关闭自动做梦，手动 /dream 仍放行
        patch_disable = client.patch(
            "/api/v1/cards/Card_A/config",
            headers=headers,
            json={"dream_config": {"enabled": False, "cron_expr": None}},
        )
        assert patch_disable.status_code == 200
        assert patch_disable.json()["dream_config"] == {"enabled": False, "cron_expr": None}

        jobs_a_after_disable = client.get(
            "/api/v1/jobs?card_id=Card_A&job_type=dream&status=pending",
            headers=headers,
        )
        assert jobs_a_after_disable.status_code == 200
        assert jobs_a_after_disable.json() == []

        manual_dream = client.post("/api/v1/cards/Card_A/dream", headers=headers)
        assert manual_dream.status_code == 200
        assert manual_dream.json()["status"] == "completed"

        # 重新启用 Card_A 自动做梦（保持 cron_expr=None 沿用全局）
        assert (
            client.patch(
                "/api/v1/cards/Card_A/config",
                headers=headers,
                json={"dream_config": {"enabled": True, "cron_expr": None}},
            ).status_code
            == 200
        )

        # 7. GET/PATCH /api/v1/settings/runtime 读写与全局 Cron 刷新联动
        rt_get = client.get("/api/v1/settings/runtime", headers=headers)
        assert rt_get.status_code == 200
        assert rt_get.json() == {
            "default_dream_cron": "0 2 * * *",
            "default_compact_ratio": 0.90,
            "fts_recall_max_tokens": 3600,
            "llm_timeout_seconds": 300,
            "state_agent_timeout_seconds": 120,
            "default_style_preset_id": None,
        }

        # 非法 Cron 应返回 400
        bad_cron = client.patch(
            "/api/v1/settings/runtime",
            headers=headers,
            json={"default_dream_cron": "not a cron"},
        )
        assert bad_cron.status_code == 400

        # 非法比例应返回 422
        bad_ratio = client.patch(
            "/api/v1/settings/runtime",
            headers=headers,
            json={"default_compact_ratio": 1.5},
        )
        assert bad_ratio.status_code == 422

        # 合法修改全局 Cron、压缩比例与世界书召回 Token 上限
        rt_patch = client.patch(
            "/api/v1/settings/runtime",
            headers=headers,
            json={
                "default_dream_cron": "15 3 * * *",
                "default_compact_ratio": 0.82,
                "fts_recall_max_tokens": 4800,
            },
        )
        assert rt_patch.status_code == 200
        assert rt_patch.json() == {
            "default_dream_cron": "15 3 * * *",
            "default_compact_ratio": 0.82,
            "fts_recall_max_tokens": 4800,
            "llm_timeout_seconds": 300,
            "state_agent_timeout_seconds": 120,
            "default_style_preset_id": None,
        }

        # Card_A 未覆写单卡 cron -> 已刷新为 15 3 * * *；Card_B 单卡覆写 45 5 * * * -> 保持不变
        jobs_a_refreshed = client.get(
            "/api/v1/jobs?card_id=Card_A&job_type=dream&status=pending",
            headers=headers,
        ).json()
        assert len(jobs_a_refreshed) == 1
        assert jobs_a_refreshed[0]["cron_expr"] == "15 3 * * *"

        jobs_b_preserved = client.get(
            "/api/v1/jobs?card_id=Card_B&job_type=dream&status=pending",
            headers=headers,
        ).json()
        assert len(jobs_b_preserved) == 1
        assert jobs_b_preserved[0]["cron_expr"] == "45 5 * * *"

        # 8. 上传媒体并验证 GET /api/v1/media 列表与 GET /api/v1/media/{id} 互不冲突
        up1 = client.post(
            "/api/v1/media/upload",
            headers=headers,
            data={"card_id": "Card_A"},
            files={"file": ("a.png", _TINY_PNG, "image/png")},
        )
        assert up1.status_code == 201
        mid1 = up1.json()["id"]

        media_list = client.get("/api/v1/media?card_id=Card_A&status=ready&limit=10", headers=headers)
        assert media_list.status_code == 200
        media_page = media_list.json()
        assert media_page["total"] == 1
        assert media_page["has_more"] is False
        items = media_page["items"]
        assert len(items) == 1
        assert items[0]["id"] == mid1
        assert items[0]["url"] == f"/api/v1/media/{mid1}"

        media_file = client.get(f"/api/v1/media/{mid1}", headers=headers)
        assert media_file.status_code == 200
        assert media_file.content == _TINY_PNG

    # 9. 模拟服务重启：新实例化 Settings(default_dream_cron="0 2 * * *")，lifespan 自动从 app_settings 恢复 15 3 * * *
    settings_restarted = Settings(
        workspace_dir=workspace,
        auth_token="patch-token",
        enable_scheduler=False,
        default_dream_cron="0 2 * * *",
    )
    app2 = create_app(settings=settings_restarted)
    with TestClient(app2) as client2:
        assert app2.state.runtime.settings.default_dream_cron == "15 3 * * *"
        rt_after_restart = client2.get("/api/v1/settings/runtime", headers=headers)
        assert rt_after_restart.status_code == 200
        assert rt_after_restart.json()["default_dream_cron"] == "15 3 * * *"
        assert rt_after_restart.json()["default_compact_ratio"] == 0.82


# =============================================================================
# 5. 同机静态产物托管、SPA 回退与路径穿越拦截测试
# =============================================================================


def test_spa_static_hosting_fallback_and_traversal_guard(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证 WEB_DIST_DIR 静态资源直出、SPA 路由回退、/api 与 /ws 保持 404 JSON 及路径穿越拦截。"""
    dist_dir = tmp_path / "web_dist"
    (dist_dir / "assets").mkdir(parents=True)
    (dist_dir / "index.html").write_text("<!doctype html><html><body>TRAVELER_SPA_ROOT</body></html>", encoding="utf-8")
    (dist_dir / "assets" / "app.12345.js").write_text("console.log('traveler');", encoding="utf-8")
    (dist_dir / "robots.txt").write_text("User-agent: *\nAllow: /\n", encoding="utf-8")

    # 在 dist_dir 外部放一个敏感文件用于路径穿越测试
    (tmp_path / "secret.txt").write_text("TOP_SECRET_HOST_FILE", encoding="utf-8")

    monkeypatch.setenv("WEB_DIST_DIR", str(dist_dir))
    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace", enable_scheduler=False)
    app = create_app(settings=settings)

    with TestClient(app) as client:
        # 根路径回退 index.html
        root_resp = client.get("/")
        assert root_resp.status_code == 200
        assert "TRAVELER_SPA_ROOT" in root_resp.text
        assert "text/html" in root_resp.headers.get("content-type", "")

        # 任意客户端 SPA 路由回退 index.html
        spa_resp = client.get("/some/spa/route/chat/Card_001")
        assert spa_resp.status_code == 200
        assert "TRAVELER_SPA_ROOT" in spa_resp.text

        # 静态资源直接返回原文件，/assets/* 带缓存头，且支持 HEAD 请求
        asset_resp = client.get("/assets/app.12345.js")
        assert asset_resp.status_code == 200
        assert asset_resp.text == "console.log('traveler');"
        assert "max-age=31536000" in asset_resp.headers.get("cache-control", "")

        head_root = client.head("/")
        assert head_root.status_code == 200
        head_asset = client.head("/assets/app.12345.js")
        assert head_asset.status_code == 200

        # 缺失的 /assets/* 必须返回 404，绝不回退 200 index.html
        missing_asset = client.get("/assets/nonexistent.99999.js")
        assert missing_asset.status_code == 404
        assert "TRAVELER_SPA_ROOT" not in missing_asset.text

        robots_resp = client.get("/robots.txt")
        assert robots_resp.status_code == 200
        assert "User-agent:" in robots_resp.text

        # /api 与 /ws 命名空间绝不回退 index.html，保持 404 JSON
        for api_path in ("/api", "/api/v1/nonexistent", "/ws", "/ws/unknown"):
            resp = client.get(api_path)
            assert resp.status_code == 404
            assert resp.headers.get("content-type", "").startswith("application/json")
            assert "TRAVELER_SPA_ROOT" not in resp.text

        # 路径穿越拦截（编码后的 .. 与反斜杠均拦截且绝不泄露 secret.txt）
        for bad_path in ("/%2e%2e/secret.txt", "/assets/%2e%2e/%2e%2e/secret.txt", "/assets/..\\..\\secret.txt"):
            bad_resp = client.get(bad_path)
            assert bad_resp.status_code == 403
            assert "TOP_SECRET_HOST_FILE" not in bad_resp.text

    # 当 WEB_DIST_DIR 不存在时，访问 SPA 返回 404 JSON 提示未构建，/health 仍正常
    monkeypatch.setenv("WEB_DIST_DIR", str(tmp_path / "missing_dist"))
    app_missing = create_app(settings=Settings(workspace_dir=tmp_path / "MainWorkSpace2", enable_scheduler=False))
    with TestClient(app_missing) as client_missing:
        assert client_missing.get("/health").status_code == 200
        missing_resp = client_missing.get("/")
        assert missing_resp.status_code == 404
        assert missing_resp.headers.get("content-type", "").startswith("application/json")


# =============================================================================
# 6. 上游模型拉取、批量导入、Skills 刷新与 MCP Web 配置管理测试
# =============================================================================


def test_fetch_models_batch_create_refresh_skills_and_mcp_crud(tmp_path: Path) -> None:
    """验证 /providers/{id}/fetch-models、/models/batch、/skills/refresh 与 MCP Server CRUD。"""
    workspace = tmp_path / "MainWorkSpace"
    settings = Settings(workspace_dir=workspace, enable_scheduler=False)
    settings.ensure_workspace_layout()

    # 预置一张角色卡
    cdir = settings.cards_dir / "Card_One"
    (cdir / "MainAgentWorkSpace").mkdir(parents=True)
    (cdir / "card.yaml").write_text(role_yaml("测试角色", card_id="Card_One"), encoding="utf-8")
    ensure_role_identity(cdir, "测试角色")

    def _mock_handler(request: httpx.Request) -> httpx.Response:
        if request.url == httpx.URL("https://mock.vendor.local/v1/models"):
            assert request.headers.get("authorization") == "Bearer sk-test-fetch"
            return httpx.Response(
                200,
                json={
                    "object": "list",
                    "data": [
                        {"id": "gpt-4o", "owned_by": "openai", "context_length": 128000},
                        {"id": "deepseek-reasoner", "owned_by": "deepseek"},
                        {"id": "claude-sonnet-4-5", "owned_by": "anthropic"},
                    ],
                },
            )
        return httpx.Response(404, json={"error": "not found"})

    mock_http_client = httpx.AsyncClient(transport=httpx.MockTransport(_mock_handler))
    registry = LLMRegistry(fernet=settings.get_fernet(), http_client=mock_http_client)
    app = create_app(settings=settings, llm_registry=registry)

    with TestClient(app) as client:
        # 1. 创建供应商并测试拉取模型（base_url 不带 /v1，应自动 404 回退 /v1/models）
        p_resp = client.post(
            "/api/v1/providers",
            json={
                "id": "vendor",
                "display_name": "测试转发站",
                "api_type": "openai-completions",
                "base_url": "https://mock.vendor.local",
                "api_key": "sk-test-fetch",
            },
        )
        assert p_resp.status_code == 201

        fetch_resp = client.post("/api/v1/providers/vendor/fetch-models")
        assert fetch_resp.status_code == 200
        fetched = fetch_resp.json()
        assert fetched["endpoint"] == "https://mock.vendor.local/v1/models"
        assert fetched["count"] == 3
        by_name = {m["model_name"]: m for m in fetched["models"]}
        assert by_name["gpt-4o"]["supports_vision"] is True
        assert by_name["deepseek-reasoner"]["supports_reasoning"] is True
        assert by_name["claude-sonnet-4-5"]["suggested_context_window"] == 200000
        assert by_name["gpt-4o"]["already_added"] is False

        # 2. 批量注册模型并复核 already_added 标记更新
        batch_resp = client.post(
            "/api/v1/models/batch",
            json={
                "models": [
                    {
                        "provider_id": "vendor",
                        "model_name": "gpt-4o",
                        "context_window": 128000,
                        "supports_vision": True,
                    },
                    {
                        "provider_id": "vendor",
                        "model_name": "deepseek-reasoner",
                        "context_window": 128000,
                        "supports_reasoning": True,
                        "default_thinking_level": "medium",
                    },
                ]
            },
        )
        assert batch_resp.status_code == 201
        assert batch_resp.json()["count"] == 2

        fetch_again = client.post("/api/v1/providers/vendor/fetch-models").json()
        again_map = {m["model_name"]: m for m in fetch_again["models"]}
        assert again_map["gpt-4o"]["already_added"] is True
        assert again_map["deepseek-reasoner"]["already_added"] is True
        assert again_map["claude-sonnet-4-5"]["already_added"] is False

        # 3. 运行时新增共享 Skill 并调用 POST /api/v1/skills/refresh 同步至角色卡
        skill_dir = settings.global_skills_dir / "dice-roller"
        skill_dir.mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text(
            "---\nname: dice-roller\ndescription: 掷骰子检定工具\n---\n\n# 掷骰技能\n",
            encoding="utf-8",
        )
        refresh_resp = client.post("/api/v1/skills/refresh")
        assert refresh_resp.status_code == 200
        refresh_data = refresh_resp.json()
        assert refresh_data["synced_cards"] == 1
        assert any(s["name"] == "dice-roller" for s in refresh_data["skills"])

        card_skills = client.get("/api/v1/skills?card_id=Card_One&agent=main").json()
        assert any(s["name"] == "dice-roller" for s in card_skills)

        # 4. 通过 REST 直接配置、重连、停用并删除 MCP Server（持久化至 mcp_servers.json）
        put_mcp = client.put(
            "/api/v1/mcp/servers/demo-http",
            json={
                "transport": "streamable_http",
                "url": "http://127.0.0.1:19999/mcp",
                "enabled": False,
                "expose_to": ["main", "back"],
                "headers": {"Authorization": "Bearer test"},
            },
        )
        assert put_mcp.status_code == 200
        mcp_data = put_mcp.json()
        assert mcp_data["server"]["id"] == "demo-http"
        assert mcp_data["server"]["enabled"] is False
        assert mcp_data["server"]["status"] == "stopped"
        assert mcp_data["server"]["config"]["url"] == "http://127.0.0.1:19999/mcp"

        # 验证已落盘 mcp_servers.json
        saved_json = json.loads(settings.mcp_config_path.read_text(encoding="utf-8"))
        assert "demo-http" in saved_json["mcpServers"]

        # 单台重连端点可用
        reconn = client.post("/api/v1/mcp/servers/demo-http/reconnect")
        assert reconn.status_code == 200
        assert reconn.json()["server"]["id"] == "demo-http"

        # 列表包含该服务
        listed = client.get("/api/v1/mcp/servers").json()
        assert any(s["id"] == "demo-http" for s in listed)

        # 删除并确认落盘清理
        del_mcp = client.delete("/api/v1/mcp/servers/demo-http")
        assert del_mcp.status_code == 200
        assert del_mcp.json()["deleted"] is True
        saved_after_del = json.loads(settings.mcp_config_path.read_text(encoding="utf-8"))
        assert "demo-http" not in saved_after_del["mcpServers"]


# =============================================================================
# 7. 关键任务（做梦 / 上下文压缩）失败审计记录、自动补偿续跑与一键重试测试
# =============================================================================


def test_critical_job_failure_audit_recovery_and_retry_endpoints(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证手动做梦/压缩失败自动落库补偿、error_history 审计、一键重试与启动缺口自愈。"""
    workspace = tmp_path / "MainWorkSpace"
    monkeypatch.setenv("WEB_DIST_DIR", str(tmp_path / "no_dist"))

    settings = Settings(
        workspace_dir=workspace,
        enable_scheduler=False,
        default_dream_cron="0 2 * * *",
    )
    settings.ensure_workspace_layout()

    cdir = settings.cards_dir / "Card_Rel"
    (cdir / "MainAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
    (cdir / "BackAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
    (cdir / "card.yaml").write_text(role_yaml("韧性测试", card_id="Card_Rel"), encoding="utf-8")
    ensure_role_identity(cdir, "韧性测试")
    (cdir / "MainAgentWorkSpace" / "Memories" / "daily" / "2026-05-02.md").write_text(
        "- 需要被做梦整理的今日记忆条目。\n",
        encoding="utf-8",
    )

    state = {"fail_mode": "upstream_error"}

    class _FlakyDriver(BaseDriver):
        api_type = "openai-completions"

        async def _stream_impl(
            self,
            provider: ProviderConfig,
            model: ModelConfig,
            context: LLMContext,
            options: StreamOptions,
            client: httpx.AsyncClient,
        ) -> AsyncIterator[StreamEvent]:
            _ = (options, client)
            if state["fail_mode"] == "upstream_error":
                raise RuntimeError("模拟上游 503 瞬态故障")

            if options.json_schema_name == "dream_selection":
                reply_text = json.dumps(
                    {"keep_ids": [1], "summary": "保留已核事实",
                     "conflicts_resolved": [], "expired_items": []}, ensure_ascii=False,
                )
            else:
                reply_text = "这是一段简洁的对话回复。"

            usage = Usage(input=20, output=12, total_tokens=32)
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
            yield TextDeltaEvent(content_index=0, delta=reply_text)
            yield TextEndEvent(content_index=0)
            yield StreamDoneEvent(stop_reason="stop", message=msg, usage=usage)

    registry = LLMRegistry(
        fernet=settings.get_fernet(),
        drivers={"openai-completions": _FlakyDriver()},
    )
    app = create_app(settings=settings, llm_registry=registry)

    with TestClient(app) as client:
        assert client.post("/api/v1/cards/rescan").status_code == 200
        rt = app.state.runtime
        card = client.portal.call(rt.repo.get_card, "Card_Rel")
        turn = TurnRecord(
            card_id="Card_Rel", turn_index=1, origin="user", status="completed",
            role_snapshot=RoleSnapshot(contract=card.role_contract),
            pre_turn_commit="a", post_back_commit="b", post_turn_commit="c",
        )
        client.portal.call(rt.repo.create_turn, turn)
        facts = [
            MemoryFact(turn_index=1, subject_id="lead", action="记录", object_id="", participants=["lead"],
                       visibility="public", fact="补偿做梦成功整理。", evidence="补偿做梦成功整理。"),
            MemoryFact(turn_index=1, subject_id="lead", action="记录", object_id="", participants=["lead"],
                       visibility="director", fact="导演侧确认了梦境整理结果。", evidence="导演侧确认了梦境整理结果。"),
        ]
        client.portal.call(rt.repo.store_turn_facts, turn, [fact.model_dump() for fact in facts])
        (cdir / "MainAgentWorkSpace" / "Memories" / "daily" / "2026-05-02.md").write_text(
            facts[0].markdown() + "\n", encoding="utf-8",
        )
        (cdir / "BackAgentWorkSpace" / "Memories" / "daily" / "2026-05-02.md").write_text(
            facts[1].markdown() + "\n", encoding="utf-8",
        )
        assert (
            client.post(
                "/api/v1/providers",
                json={
                    "id": "flaky",
                    "display_name": "Flaky",
                    "api_type": "openai-completions",
                    "base_url": "https://flaky.local/v1",
                    "api_key": "sk-flaky-test-key",
                },
            ).status_code
            == 201
        )
        assert (
            client.post(
                "/api/v1/models",
                json={"provider_id": "flaky", "model_name": "m1", "context_window": 16000},
            ).status_code
            == 201
        )
        assert (
            client.put(
                "/api/v1/model-slots/__global__",
                json={
                    "slots": [
                        {"slot_name": "main", "model_id": "flaky/m1"},
                        {"slot_name": "back", "model_id": "flaky/m1"},
                        {"slot_name": "memory", "model_id": "flaky/m1"},
                        {"slot_name": "compact", "model_id": "flaky/m1"},
                    ]
                },
            ).status_code
            == 200
        )

        # 1. 上游故障时手动触发做梦 -> 返回 502，且自动落库 manual_recovery 补偿任务并记录 error_history
        fail_dream = client.post("/api/v1/cards/Card_Rel/dream")
        assert fail_dream.status_code == 502
        assert "补偿重试任务" in fail_dream.json()["detail"]

        pending_dreams = client.get("/api/v1/jobs?card_id=Card_Rel&job_type=dream&status=pending").json()
        recovery_jobs = [j for j in pending_dreams if j["payload"].get("manual_recovery")]
        assert len(recovery_jobs) == 1
        rec_job = recovery_jobs[0]
        assert rec_job["payload"]["total_failures"] == 1
        assert len(rec_job["payload"]["error_history"]) == 1
        assert "503" in rec_job["payload"]["error_history"][0]["message"]

        # 2. 上游恢复正常 -> 调用单条立即重试端点（同时触发 dreamer 首次非 JSON 内部即时重试）
        state["fail_mode"] = "ok"
        retry_resp = client.post(f"/api/v1/jobs/{rec_job['id']}/retry?run_now=true")
        assert retry_resp.status_code == 200
        retried_job = retry_resp.json()
        assert retried_job["status"] == "done"
        assert retried_job["payload"]["total_failures"] == 1
        assert retried_job["payload"].get("last_success_at") is not None

        # 确认做梦结果确实落盘 Memories/MEMORY.md
        mem_content = (cdir / "MainAgentWorkSpace" / "Memories" / "MEMORY.md").read_text(encoding="utf-8")
        assert "补偿做梦成功整理" in mem_content

        # 3. 批量重试所有 failed 状态任务端点验证（借助 TestClient 内置 portal 复用同一事件循环）
        rt = app.state.runtime
        assert client.portal is not None
        failed_job = client.portal.call(
            rt.repo.create_job,
            ScheduledJobRecord(
                card_id="Card_Rel",
                job_type="compact",
                run_at=100,
                status="failed",
                payload={
                    "retry_count": 3,
                    "total_failures": 4,
                    "error_history": [
                        {"attempt": 1, "at": 100, "error_type": "TimeoutError", "message": "timeout"}
                    ],
                },
                last_error="TimeoutError: timeout",
            ),
        )

        batch_retry = client.post("/api/v1/jobs/retry-failed?card_id=Card_Rel")
        assert batch_retry.status_code == 200
        batch_data = batch_retry.json()
        assert batch_data["count"] == 1
        assert batch_data["jobs"][0]["id"] == failed_job.id
        assert batch_data["jobs"][0]["status"] == "pending"
        assert batch_data["jobs"][0]["payload"]["retry_count"] == 0
        # 审计历史保留不丢失
        assert len(batch_data["jobs"][0]["payload"]["error_history"]) == 1

        # 4. 启动缺口自愈：给定时 dream 标记 needs_catchup=True，调用 _recover_critical_gaps 后应提前至 60s 内补跑
        dream_jobs = client.get("/api/v1/jobs?card_id=Card_Rel&job_type=dream&status=pending").json()
        cron_dream = [j for j in dream_jobs if j.get("cron_expr")]
        assert len(cron_dream) == 1
        far_future = 4_000_000_000
        client.portal.call(
            lambda: rt.scheduler._reschedule_with_payload(
                cron_dream[0]["id"],
                far_future,
                payload={"retry_count": 0, "needs_catchup": True, "missed_runs": 1},
                last_error="RuntimeError: missed",
                cron_expr=cron_dream[0]["cron_expr"],
            )
        )
        cards_list = client.portal.call(rt.repo.list_cards)
        client.portal.call(rt.scheduler._recover_critical_gaps, cards_list)
        healed = client.portal.call(rt.repo.get_job, cron_dream[0]["id"])
        assert healed is not None
        assert healed.run_at < far_future


async def test_media_worker_url_download_and_auto_retry(tmp_path: Path) -> None:
    """验证 MediaWorker 在生图 MCP 瞬态失败时自动重试，并能从纯文本公网 URL 下载图片落盘。"""
    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace", enable_scheduler=False)
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    repo = Repository(db)

    try:
        await repo.upsert_card(CardRecord(id="Card_Img", name="生图测试", role_contract=make_role_contract("生图测试")))
        ws_manager = WSManager()
        channel = _MemWSChannel()
        await ws_manager.register(channel)

        attempts = {"count": 0}

        class _FlakyUrlHub:
            async def call_exposed_tool(
                self,
                exposed_name: str,
                arguments: dict[str, Any] | None = None,
                *,
                timeout: float | None = None,
            ) -> MCPCallResult:
                _ = (exposed_name, arguments, timeout)
                attempts["count"] += 1
                if attempts["count"] == 1:
                    return MCPCallResult(text="上游生图队列繁忙，请稍候", is_error=True)
                return MCPCallResult(
                    text="https://93.184.216.34/out/lyra_harbor.png",
                    images=[],
                    is_error=False,
                )

        def _img_handler(request: httpx.Request) -> httpx.Response:
            if str(request.url) == "https://93.184.216.34/out/lyra_harbor.png":
                return httpx.Response(200, content=_TINY_PNG, headers={"Content-Type": "image/png"})
            return httpx.Response(404)

        mock_http = httpx.AsyncClient(transport=httpx.MockTransport(_img_handler))
        try:
            worker = MediaWorker(
                settings=settings,
                repo=repo,
                mcp_hub=_FlakyUrlHub(),  # type: ignore[arg-type]
                ws_manager=ws_manager,
                http_client=mock_http,
                max_retries=2,
                retry_delays=(0.0, 0.0),
            )
            queued = await worker.enqueue_image_generation(
                card_id="Card_Img",
                turn_id=None,
                exposed_tool_name="image-mcp__text_to_image",
                arguments={"prompt": "雾港清晨的书店橱窗"},
                prompt_summary="雾港清晨的书店橱窗",
                bypass_cooldown=True,
            )
            assert queued["status"] == "queued"
            media_id = queued["media_id"]
            await worker.wait_all(timeout=5.0)

            assert attempts["count"] == 2
            asset = await repo.get_media_asset(media_id)
            assert asset is not None
            assert asset.status == "ready"
            assert asset.mime_type == "image/png"
            saved_file = settings.media_dir / asset.rel_path
            assert saved_file.is_file()
            assert saved_file.read_bytes() == _TINY_PNG

            ready_events = [
                m for m in channel.messages if m.get("event_type") == "media_ready" and m["payload"]["media_id"] == media_id
            ]
            assert len(ready_events) == 1
            assert ready_events[0]["payload"]["status"] == "ready"
            assert ready_events[0]["payload"]["attempts"] == 2
        finally:
            await mock_http.aclose()
    finally:
        await db.close()


def test_json_output_mode_probe_and_driver_priority(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证模型强化 JSON 输出分级探测、自动落库应用以及驱动层按 json_output_mode 优先下发。"""
    from app.llm.providers.anthropic_messages import AnthropicMessagesDriver
    from app.llm.providers.openai_completions import OpenAICompletionsDriver

    # 1. 验证驱动层按 json_output_mode 切换请求体
    schema = {
        "type": "object",
        "properties": {"ok": {"type": "boolean"}},
        "required": ["ok"],
        "additionalProperties": False,
    }
    oai_driver = OpenAICompletionsDriver()
    oai_provider = ProviderConfig(
        id="p1",
        api_type="openai-completions",
        base_url="https://api.example.local/v1",
        api_key="k",
    )
    ctx = LLMContext(messages=[])
    opts = StreamOptions(json_schema=schema, json_schema_name="demo_out")

    _, _, body_schema, _ = oai_driver.build_request(
        oai_provider,
        ModelConfig(id="p1/m", provider_id="p1", model_name="m", json_output_mode="json_schema"),
        ctx,
        opts,
    )
    assert body_schema["response_format"]["type"] == "json_schema"

    _, _, body_obj, _ = oai_driver.build_request(
        oai_provider,
        ModelConfig(id="p1/m", provider_id="p1", model_name="m", json_output_mode="json_object"),
        ctx,
        opts,
    )
    assert body_obj["response_format"] == {"type": "json_object"}

    _, _, body_prompt, _ = oai_driver.build_request(
        oai_provider,
        ModelConfig(id="p1/m", provider_id="p1", model_name="m", json_output_mode="prompt"),
        ctx,
        opts,
    )
    assert "response_format" not in body_prompt

    anth_driver = AnthropicMessagesDriver()
    anth_provider = ProviderConfig(
        id="p2",
        api_type="anthropic-messages",
        base_url="https://anth.example.local",
        api_key="k",
    )
    _, _, anth_native, _, anth_tool_none = anth_driver.build_request(
        anth_provider,
        ModelConfig(id="p2/m", provider_id="p2", model_name="m", json_output_mode="json_schema"),
        ctx,
        opts,
    )
    assert anth_tool_none is None
    assert anth_native["output_config"]["format"]["type"] == "json_schema"

    _, _, anth_forced, _, anth_tool_name = anth_driver.build_request(
        anth_provider,
        ModelConfig(id="p2/m", provider_id="p2", model_name="m", json_output_mode="tool_forcing"),
        ctx,
        opts,
    )
    assert anth_tool_name == "demo_out"
    assert anth_forced["tool_choice"] == {"type": "tool", "name": "demo_out"}

    # 2. 端到端测试 REST /probe-json 探测阶梯：json_schema 忽略 -> json_object 通过并自动写回 DB
    monkeypatch.setenv("WEB_DIST_DIR", str(tmp_path / "no_dist"))
    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace", enable_scheduler=False)
    settings.ensure_workspace_layout()

    class _ProbeDriver(BaseDriver):
        api_type = "openai-completions"

        async def _stream_impl(
            self,
            provider: ProviderConfig,
            model: ModelConfig,
            context: LLMContext,
            options: StreamOptions,
            client: httpx.AsyncClient,
        ) -> AsyncIterator[StreamEvent]:
            _ = (context, client)
            mode = options.json_output_mode_override or model.json_output_mode
            if mode == "json_schema":
                # 模拟忽略 json_schema 键名的转发站
                text = '{"result":"ok"}'
            elif mode == "json_object":
                text = '{"probe_status":"ok","sum_value":42,"verified":true}'
            else:
                text = '```json\n{"probe_status":"ok","sum_value":42,"verified":true}\n```'
            msg = AssistantMessage(
                content=[TextBlock(text=text)],
                provider_id=provider.id,
                api_type=provider.api_type,
                model_name=model.model_name,
                stop_reason="stop",
                usage=Usage(input=10, output=10, total_tokens=20),
            )
            yield StreamStartEvent()
            yield TextStartEvent(content_index=0)
            yield TextDeltaEvent(content_index=0, delta=text)
            yield TextEndEvent(content_index=0)
            yield StreamDoneEvent(stop_reason="stop", message=msg, usage=msg.usage)

    registry = LLMRegistry(
        fernet=settings.get_fernet(),
        drivers={"openai-completions": _ProbeDriver()},
    )
    app = create_app(settings=settings, llm_registry=registry)
    with TestClient(app) as client:
        assert (
            client.post(
                "/api/v1/providers",
                json={
                    "id": "probe-v",
                    "display_name": "ProbeVendor",
                    "api_type": "openai-completions",
                    "base_url": "https://probe.local/v1",
                    "api_key": "sk-probe-test-key",
                },
            ).status_code
            == 201
        )
        # 配置前预检
        pre_probe = client.post(
            "/api/v1/providers/probe-v/probe-json",
            json={"model_name": "smart-1"},
        )
        assert pre_probe.status_code == 200
        pre_data = pre_probe.json()
        assert pre_data["ok"] is True
        assert pre_data["recommended_mode"] == "json_object"
        assert len(pre_data["attempts"]) == 2
        assert pre_data["attempts"][0]["mode"] == "json_schema"
        assert pre_data["attempts"][0]["passed"] is False
        assert pre_data["attempts"][1]["mode"] == "json_object"
        assert pre_data["attempts"][1]["passed"] is True

        # 注册模型后执行一键检测并 apply=true 自动落库
        assert (
            client.post(
                "/api/v1/models",
                json={"provider_id": "probe-v", "model_name": "smart-1", "context_window": 128000},
            ).status_code
            == 201
        )
        post_probe = client.post("/api/v1/models/probe-v/smart-1/probe-json?apply=true")
        assert post_probe.status_code == 200
        post_data = post_probe.json()
        assert post_data["applied"] is True
        assert post_data["model"]["json_output_mode"] == "json_object"

        # 确认落库持久化
        listed = client.get("/api/v1/models?provider_id=probe-v").json()
        assert listed[0]["json_output_mode"] == "json_object"


def test_import_skill_folders_global_and_card_recursive(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证 Skill 文件夹递归导入（全局共享自动软链、角色卡专属含多层子目录、多 Skill 批量拆包与冲突保护）。"""
    workspace = tmp_path / "MainWorkSpace"
    monkeypatch.setenv("WEB_DIST_DIR", str(tmp_path / "no_dist"))
    settings = Settings(workspace_dir=workspace, enable_scheduler=False)
    settings.ensure_workspace_layout()

    cdir = settings.cards_dir / "Card_Skill"
    (cdir / "MainAgentWorkSpace").mkdir(parents=True)
    (cdir / "BackAgentWorkSpace").mkdir(parents=True)
    (cdir / "card.yaml").write_text(role_yaml("技能测试卡", card_id="Card_Skill"), encoding="utf-8")
    ensure_role_identity(cdir, "技能测试卡")

    app = create_app(settings=settings)
    with TestClient(app) as client:
        assert client.post("/api/v1/cards/rescan").status_code == 200

        # 1. 导入含多层子文件夹的单个 Skill 到全局共享，自动同步至角色卡
        rel_paths_1 = [
            "weather-pack/SKILL.md",
            "weather-pack/scripts/nested/query.py",
            "weather-pack/references/guide.md",
            "weather-pack/__pycache__/ignored.pyc",
        ]
        files_1 = [
            ("files", ("SKILL.md", b"---\nname: weather-pack\ndescription: \xe6\xb5\x8b\xe8\xaf\x95\xe5\xa4\xa9\xe6\xb0\x94\xe6\x8a\x80\xe8\x83\xbd\n---\n# Weather\n", "text/markdown")),
            ("files", ("query.py", b"print('sunny')\n", "text/x-python")),
            ("files", ("guide.md", b"# Guide\n", "text/markdown")),
            ("files", ("ignored.pyc", b"junk", "application/octet-stream")),
        ]
        r_global = client.post(
            "/api/v1/skills/import",
            data={
                "target_scope": "global",
                "overwrite": "false",
                "relative_paths": json.dumps(rel_paths_1),
            },
            files=files_1,
        )
        assert r_global.status_code == 201, r_global.text
        g_data = r_global.json()
        assert g_data["imported_count"] == 1
        assert g_data["total_files"] == 3  # __pycache__ 已自动过滤
        assert g_data["synced_cards"] == 1
        assert "scripts/nested" in g_data["imported_skills"][0]["subdirs"]
        assert (settings.global_skills_dir / "weather-pack" / "scripts" / "nested" / "query.py").is_file()
        assert not (settings.global_skills_dir / "weather-pack" / "__pycache__").exists()
        # 角色卡中已自动同步可见，且 frozen_system_prompt 已立即重建刷新
        card_skills = client.get("/api/v1/skills?card_id=Card_Skill&agent=main").json()
        assert any(s["name"] == "weather-pack" for s in card_skills)
        card_after_global = client.get("/api/v1/cards/Card_Skill").json()
        assert card_after_global["prefix_dirty"] is False
        assert "weather-pack" in (card_after_global["frozen_system_prompt"] or "")

        # 2. 同名不开启覆盖 -> 409 冲突；开启 overwrite=true -> 201 成功
        r_conflict = client.post(
            "/api/v1/skills/import",
            data={
                "target_scope": "global",
                "overwrite": "false",
                "relative_paths": json.dumps(["weather-pack/SKILL.md"]),
            },
            files=[("files", ("SKILL.md", b"---\nname: weather-pack\ndescription: v2\n---\n", "text/markdown"))],
        )
        assert r_conflict.status_code == 409

        # 3. 选中包含多个 Skill 子目录的汇总文件夹，导入至指定角色卡专属演员工作区
        rel_paths_multi = [
            "my-bundle/alpha-skill/SKILL.md",
            "my-bundle/alpha-skill/scripts/a.py",
            "my-bundle/beta-skill/SKILL.md",
            "my-bundle/beta-skill/assets/data.json",
        ]
        files_multi = [
            ("files", ("SKILL.md", b"---\nname: alpha-skill\ndescription: alpha\n---\n", "text/markdown")),
            ("files", ("a.py", b"print('a')\n", "text/x-python")),
            ("files", ("SKILL.md", b"---\nname: beta-skill\ndescription: beta\n---\n", "text/markdown")),
            ("files", ("data.json", b"{}", "application/json")),
        ]
        r_card = client.post(
            "/api/v1/skills/import",
            data={
                "target_scope": "card",
                "card_id": "Card_Skill",
                "agent": "main",
                "overwrite": "false",
                "relative_paths": json.dumps(rel_paths_multi),
            },
            files=files_multi,
        )
        assert r_card.status_code == 201, r_card.text
        c_data = r_card.json()
        assert c_data["imported_count"] == 2
        assert (cdir / "MainAgentWorkSpace" / "Skills" / "alpha-skill" / "scripts" / "a.py").is_file()
        assert (cdir / "MainAgentWorkSpace" / "Skills" / "beta-skill" / "assets" / "data.json").is_file()
        # 全局目录不受角色卡专属导入污染
        assert not (settings.global_skills_dir / "alpha-skill").exists()

        # 4. 路径穿越拦截
        r_bad = client.post(
            "/api/v1/skills/import",
            data={
                "target_scope": "global",
                "relative_paths": json.dumps(["../evil/SKILL.md"]),
            },
            files=[("files", ("SKILL.md", b"---\nname: evil\ndescription: bad\n---\n", "text/markdown"))],
        )
        assert r_bad.status_code == 400

        # 校验单卡专属导入后 frozen_system_prompt 已立即包含新技能且无脏标记
        card_after_local = client.get("/api/v1/cards/Card_Skill").json()
        assert card_after_local["prefix_dirty"] is False
        assert "alpha-skill" in (card_after_local["frozen_system_prompt"] or "")


def test_main_lifespan_startup_recovery_rewind_heartbeat_and_script_secrets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证 main.py 启动僵尸恢复、ScriptRunner 动态脱敏注入、Relay 配置、Rewind 重排心跳与停机排空。"""
    workspace = tmp_path / "MainWorkSpace"
    monkeypatch.setenv("WEB_DIST_DIR", str(tmp_path / "no_dist"))

    settings = Settings(
        workspace_dir=workspace,
        auth_token="super-auth-token-999",
        secret_key="super-secret-master-key-888",
        enable_scheduler=False,
        relay_enabled=False,
        relay_endpoint="relay.traveler.local:443",
        relay_use_tls=True,
        relay_server_id="srv-test-01",
    )
    settings.ensure_workspace_layout()

    cdir = settings.cards_dir / "Card_Life"
    (cdir / "MainAgentWorkSpace").mkdir(parents=True)
    (cdir / "card.yaml").write_text(
        role_yaml("生命周期测试", card_id="Card_Life", extra={"heartbeat_config": {"enabled": True, "min_idle_min": 10, "max_idle_min": 20}}),
        encoding="utf-8",
    )
    ensure_role_identity(cdir, "生命周期测试")

    headers = {"Authorization": "Bearer super-auth-token-999"}
    drain_called = {"count": 0}

    # 1. 首次启动：创建供应商、插入僵尸 running turn 与僵尸 pending media，并注册自定义停机排空探针
    driver1 = _PatchFakeDriver()
    reg1 = LLMRegistry(fernet=settings.get_fernet(), drivers={"openai-completions": driver1})
    app1 = create_app(settings=settings, llm_registry=reg1)
    with TestClient(app1) as client1:
        rt1 = app1.state.runtime
        assert rt1.relay_adapter.config.endpoint == "relay.traveler.local:443"
        assert rt1.relay_adapter.config.server_id == "srv-test-01"
        assert rt1.relay_adapter.config.use_tls is True

        assert (
            client1.post(
                "/api/v1/providers",
                headers=headers,
                json={
                    "id": "secret-v",
                    "display_name": "SecretVendor",
                    "api_type": "openai-completions",
                    "base_url": "https://secret.local/v1",
                    "api_key": "sk-provider-live-secret-7777",
                },
            ).status_code
            == 201
        )
        assert (
            client1.post(
                "/api/v1/models",
                headers=headers,
                json={"provider_id": "secret-v", "model_name": "m1", "context_window": 32000},
            ).status_code
            == 201
        )
        assert (
            client1.put(
                "/api/v1/model-slots/__global__",
                headers=headers,
                json={
                    "slots": [
                        {"slot_name": "main", "model_id": "secret-v/m1"},
                        {"slot_name": "back", "model_id": "secret-v/m1"},
                    ]
                },
            ).status_code
            == 200
        )

        # 验证 ScriptRunner.extra_secrets_provider 聚合了供应商解密密钥及全局 auth_token / secret_key
        assert rt1.script_runner.extra_secrets_provider is not None
        collected_secrets = list(rt1.script_runner.extra_secrets_provider())
        assert "sk-provider-live-secret-7777" in collected_secrets
        assert "super-auth-token-999" in collected_secrets
        assert "super-secret-master-key-888" in collected_secrets

        # 跑 1 轮正常对话并验证 Rewind 回调自动重排心跳任务
        t1 = client1.post(
            "/api/v1/cards/Card_Life/turns",
            headers=headers,
            json={"content": "你好"},
        )
        assert t1.status_code == 200
        rewind_resp = client1.post(
            "/api/v1/cards/Card_Life/rewind",
            headers=headers,
            json={"target_turn_index": 0},
        )
        assert rewind_resp.status_code == 200
        hb_after_rewind = client1.get(
            "/api/v1/jobs?card_id=Card_Life&job_type=heartbeat&status=pending",
            headers=headers,
        ).json()
        assert len(hb_after_rewind) == 1

        # 人为写入一条僵尸 running turn 与一条僵尸 pending media，用于验证重启恢复
        assert client1.portal is not None
        head_sha = client1.portal.call(rt1.orchestrator.get_git_tracker("Card_Life").head_commit)
        client1.portal.call(
            rt1.repo.create_turn,
            TurnRecord(
                id="stale-turn-1",
                card_id="Card_Life",
                turn_index=1,
                origin="user",
                user_content=[{"type": "text", "text": "断电前"}],
                pre_turn_commit=head_sha,
                post_back_commit=head_sha,
                post_turn_commit=head_sha,
                status="running",
            ),
        )
        client1.portal.call(
            rt1.repo.create_media_asset,
            MediaAssetRecord(
                id="stale-media-1",
                card_id="Card_Life",
                turn_id="stale-turn-1",
                mime_type="image/png",
                rel_path="Card_Life/202612/stale-media-1.png",
                prompt_used="断电前生图",
                status="pending",
            ),
        )

        # 包裹 drain_active_turns 验证停机时必被调用
        orig_drain = rt1.orchestrator.drain_active_turns

        async def _spy_drain(timeout: float = 10.0) -> int:
            drain_called["count"] += 1
            return await orig_drain(timeout=timeout)

        rt1.orchestrator.drain_active_turns = _spy_drain  # type: ignore[method-assign]

    assert drain_called["count"] == 1

    # 2. 模拟服务重启：lifespan 自动收敛僵尸 running turn 为 aborted、僵尸 pending media 为 failed
    app2 = create_app(settings=settings)
    with TestClient(app2) as client2:
        rt2 = app2.state.runtime
        assert client2.portal is not None
        recovered_turn = client2.portal.call(rt2.repo.get_turn, "stale-turn-1")
        assert recovered_turn is not None
        assert recovered_turn.status == "aborted"

        recovered_media = client2.portal.call(rt2.repo.get_media_asset, "stale-media-1")
        assert recovered_media is not None
        assert recovered_media.status == "failed"

        sync_data = client2.get("/api/v1/sync?after_seq=0&limit=200", headers=headers).json()
        assert any(
            ev["event_type"] == "media_ready"
            and ev["payload"].get("media_id") == "stale-media-1"
            and ev["payload"].get("status") == "failed"
            for ev in sync_data["events"]
        )






