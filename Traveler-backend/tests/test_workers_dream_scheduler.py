"""MemoryDreamer（离线记忆沉淀与安全护栏）与 IdleScheduler（持久化空闲调度与 Heartbeat 门禁）单元测试。"""

from __future__ import annotations

import asyncio
import json
import os
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import httpx
import pytest

from app.config import Settings
from app.db.database import Database
from app.db.models import (
    CardRecord,
    HeartbeatConfig,
    ModelRecord,
    ModelSlotRecord,
    ProviderRecord,
    ScheduledJobRecord,
    TurnRecord,
    now_ts,
)
from app.db.repositories import Repository
from app.engine.git_tracker import GitTracker
from app.llm.providers.base import BaseDriver
from app.llm.registry import LLMRegistry
from app.llm.types import (
    AssistantMessage,
    LLMContext,
    ModelConfig,
    ProviderConfig,
    StreamDoneEvent,
    StreamErrorEvent,
    StreamEvent,
    StreamOptions,
    TextBlock,
    ToolCallBlock,
    Usage,
)
from app.narrative import RoleSnapshot
from app.sandbox.mcp_hub import MCPExposedTool
from app.sandbox.vfs import AgentRole, CardVFS, VFSReadOnlyError
from app.transport.ws_manager import WSManager
from app.workers.compactor import ContextCompactor
from app.workers.dreamer import DREAM_ACTIVE_YIELD_SECONDS, MemoryDreamer
from app.workers.facts import MemoryFact
from app.workers.memory_extractor import MemoryExtractor
from app.workers.scheduler import (
    IdleScheduler,
    is_in_quiet_hours,
    next_quiet_end_timestamp,
)
from tests.factories import make_role_contract


async def _seed_fact(repo: Repository, vfs: CardVFS, card: CardRecord, index: int, visibility: str,
                     fact_text: str, *, day: str = "2026-05-01", kind: str = "event",
                     subject_id: str = "lead") -> MemoryFact:
    turn = await repo.create_turn(TurnRecord(
        card_id=card.id, turn_index=index, origin="user", status="completed",
        role_snapshot=RoleSnapshot(contract=card.role_contract),
        pre_turn_commit="a" * 40, post_back_commit="b" * 40, post_turn_commit=f"{index:040d}",
    ))
    fact = MemoryFact(
        turn_index=index, subject_id=subject_id, action="记录", object_id="",
        participants=[subject_id], visibility=visibility, kind=kind, fact=fact_text, evidence=fact_text,
    )
    await repo.store_turn_facts(turn, [fact.model_dump()])
    side = "MainAgentWorkSpace" if visibility == "public" else "BackAgentWorkSpace"
    path = f"{side}/Memories/daily/{day}.md"
    try:
        old = await vfs.read_file(AgentRole.SHADOW_MEMORY_EXTRACTOR, path)
    except FileNotFoundError:
        old = ""
    await vfs.write_file(AgentRole.SHADOW_MEMORY_EXTRACTOR, path, old + fact.markdown() + "\n")
    return fact


class _FakeDriver(BaseDriver):
    """可控脚本化 Fake LLM 驱动，支持返回正文、工具调用块列表或模拟瞬态错误。"""

    def __init__(
        self,
        responder: Callable[[LLMContext, StreamOptions, int], str | Exception | list[Any]],
    ) -> None:
        self._responder = responder
        self.calls: list[tuple[LLMContext, StreamOptions]] = []

    async def stream(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        *,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        _ = client
        idx = len(self.calls)
        self.calls.append((context, options))
        result = self._responder(context, options, idx)
        if isinstance(result, Exception):
            err_msg = AssistantMessage(
                provider_id=provider.id,
                api_type=provider.api_type,
                model_name=model.model_name,
                stop_reason="error",
                error_message=str(result),
            )
            yield StreamErrorEvent(stop_reason="error", error_message=str(result), message=err_msg)
            return

        if isinstance(result, list):
            has_tools = any(isinstance(b, ToolCallBlock) for b in result)
            stop_reason: Literal["stop", "tool_use"] = "tool_use" if has_tools else "stop"
            msg = AssistantMessage(
                content=result,
                provider_id=provider.id,
                api_type=provider.api_type,
                model_name=model.model_name,
                stop_reason=stop_reason,
                usage=Usage(input=10, output=10, total_tokens=20),
            )
            yield StreamDoneEvent(stop_reason=stop_reason, message=msg, usage=msg.usage)
            return

        msg = AssistantMessage(
            content=[TextBlock(text=result)],
            provider_id=provider.id,
            api_type=provider.api_type,
            model_name=model.model_name,
            stop_reason="stop",
            usage=Usage(input=10, output=10, total_tokens=20),
        )
        yield StreamDoneEvent(stop_reason="stop", message=msg, usage=msg.usage)

    async def _stream_impl(self, *args: Any, **kwargs: Any) -> AsyncIterator[StreamEvent]:  # pragma: no cover
        raise NotImplementedError
        yield  # type: ignore[misc]


class _FakeCardRuntime:
    """满足 CardRuntimeProtocol 的轻量内存运行时。"""

    def __init__(self, settings: Settings, repo: Repository) -> None:
        self.settings = settings
        self.repo = repo
        self._locks: dict[str, asyncio.Lock] = {}
        self._generations: dict[str, int] = {}
        self._vfs_map: dict[str, CardVFS] = {}
        self._git_map: dict[str, GitTracker] = {}

    def get_card_lock(self, card_id: str) -> asyncio.Lock:
        return self._locks.setdefault(card_id, asyncio.Lock())

    def get_card_generation(self, card_id: str) -> int:
        return self._generations.get(card_id, 0)

    def get_card_vfs(self, card_id: str) -> CardVFS:
        if card_id not in self._vfs_map:
            self._vfs_map[card_id] = CardVFS(
                card_dir=self.settings.cards_dir / card_id,
                global_skills_dir=self.settings.global_skills_dir,
                card_id=card_id,
                repo=self.repo,
            )
        return self._vfs_map[card_id]

    def get_git_tracker(self, card_id: str) -> GitTracker:
        if card_id not in self._git_map:
            self._git_map[card_id] = GitTracker(self.settings.cards_dir / card_id)
        return self._git_map[card_id]


class _MemChannel:
    """捕获 WSManager 同步事件的内存通道。"""

    def __init__(self) -> None:
        self.channel_id = "test-ws"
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


@dataclass
class _StubHeartbeatDecision:
    action: Literal["SKIP", "SEND"]
    note: str = ""
    request_image: bool = False
    image_prompt: str = ""
    model_used: str = "mock/rp-model"


class _StubHeartbeatDecider:
    """满足 HeartbeatDeciderProtocol 的可控测试桩。"""

    def __init__(self, decision: _StubHeartbeatDecision) -> None:
        self.decision = decision
        self.calls: list[dict[str, Any]] = []

    async def run_heartbeat_decision(
        self,
        card: CardRecord,
        vfs: CardVFS,
        active_turns: list[TurnRecord],
        *,
        allow_image: bool = False,
    ) -> _StubHeartbeatDecision:
        _ = vfs
        self.calls.append(
            {
                "card_id": card.id,
                "active_turns_count": len(active_turns),
                "allow_image": allow_image,
            }
        )
        return self.decision


class _StubProactiveRunner:
    """满足 ProactiveTurnRunnerProtocol 的可控测试桩，同时断言调用时已持有单卡锁。"""

    def __init__(self, repo: Repository, runtime: _FakeCardRuntime) -> None:
        self.repo = repo
        self.runtime = runtime
        self.calls: list[dict[str, Any]] = []

    async def run_proactive_turn(
        self,
        card_id: str,
        *,
        director_note: str,
        model_used_back: str | None = None,
        media_id: str | None = None,
        lock_held: bool = False,
    ) -> TurnRecord:
        assert lock_held is True
        assert self.runtime.get_card_lock(card_id).locked() is True
        self.calls.append(
            {
                "card_id": card_id,
                "director_note": director_note,
                "model_used_back": model_used_back,
                "media_id": media_id,
                "lock_held": lock_held,
            }
        )
        next_idx = await self.repo.get_next_turn_index(card_id)
        turn = await self.repo.create_turn(
            TurnRecord(
                card_id=card_id,
                turn_index=next_idx,
                origin="proactive",
                user_content=[],
                director_note=director_note,
                assistant_content=[{"type": "text", "text": "主动问候消息"}],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
                model_used_back=model_used_back,
            )
        )
        await self.repo.increment_unread_proactive(card_id)
        return turn


class _StubMCPHubForMedia:
    """最小生图 MCPHub 桩，对外暴露一个生图工具。"""

    def __init__(self, *, has_image_tool: bool = True) -> None:
        self._has_image_tool = has_image_tool

    def list_tools_for_agent(self, agent_role: str) -> list[MCPExposedTool]:
        _ = agent_role
        if not self._has_image_tool:
            return []
        return [
            MCPExposedTool(
                exposed_name="studio__generate_image",
                server_id="studio",
                raw_name="generate_image",
                description="生成配图",
                input_schema={"type": "object", "properties": {"prompt": {"type": "string"}}},
                expose_to=("main", "back", "media_worker"),
                is_image_tool=True,
            )
        ]


class _StubMediaWorker:
    """用于测试 Heartbeat 配图联动与冷却拦截的 MediaWorker 测试桩。"""

    def __init__(self, *, allow_enqueue: bool = True, has_image_tool: bool = True) -> None:
        self.mcp_hub = _StubMCPHubForMedia(has_image_tool=has_image_tool)
        self.allow_enqueue = allow_enqueue
        self.calls: list[dict[str, Any]] = []

    async def enqueue_image_generation(
        self,
        *,
        card_id: str,
        turn_id: str | None,
        exposed_tool_name: str,
        arguments: dict[str, Any],
        prompt_summary: str,
        bypass_cooldown: bool = False,
    ) -> dict[str, Any]:
        self.calls.append(
            {
                "card_id": card_id,
                "turn_id": turn_id,
                "exposed_tool_name": exposed_tool_name,
                "arguments": arguments,
                "prompt_summary": prompt_summary,
                "bypass_cooldown": bypass_cooldown,
            }
        )
        if not self.allow_enqueue:
            return {"status": "cooldown", "message": "生图冷却中"}
        return {"status": "queued", "media_id": "media-hb-001"}


async def _setup_env(
    tmp_path: Path,
    driver: _FakeDriver,
) -> tuple[Settings, Database, Repository, LLMRegistry, _FakeCardRuntime, WSManager, _MemChannel]:
    """初始化测试基础设施。"""
    settings = Settings(
        workspace_dir=tmp_path / "MainWorkSpace",
        scheduler_poll_interval_seconds=0.05,
    )
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    repo = Repository(db)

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
            id="mock/rp-model",
            provider_id="mock",
            model_name="rp-model",
            context_window=4000,
        )
    )
    for slot_name in ("main", "back", "memory", "compact", "heartbeat"):
        await repo.upsert_model_slot(
            ModelSlotRecord(
                scope_id="__global__",
                slot_name=slot_name,  # type: ignore[arg-type]
                model_id="mock/rp-model",
            )
        )

    registry = LLMRegistry(drivers={"openai-completions": driver})
    await registry.reload_from_db(db)
    runtime = _FakeCardRuntime(settings, repo)
    ws_manager = WSManager()
    ch = _MemChannel()
    await ws_manager.register(ch)

    vfs = runtime.get_card_vfs("Card_001")
    await vfs.ensure_card_workspace_scaffold("艾琳")
    await vfs.write_file(AgentRole.ADMIN, "MainAgentWorkSpace/IDENTITY.md", "我是银钟塔守望者艾琳。")
    await vfs.write_file(AgentRole.ADMIN, "MainAgentWorkSpace/SOUL.md", "核心人设：不可被 Dreamer 篡改。")
    await runtime.get_git_tracker("Card_001").ensure_repo()

    return settings, db, repo, registry, runtime, ws_manager, ch


# =============================================================================
# 1. Dreamer 离线记忆沉淀与安全护栏测试
# =============================================================================


async def test_dreamer_active_yield_15min_defer_and_manual_override(tmp_path: Path) -> None:
    """自动触发遵守活跃礼让；手动触发按已核事实隔离整理双工作区，并刷新前缀、索引与同步。"""
    def _responder(ctx: LLMContext, opts: StreamOptions, idx: int) -> str:
        _ = (ctx, opts, idx)
        return json.dumps({"keep_ids": [1], "summary": "选择可追溯事实",
                           "conflicts_resolved": [], "expired_items": []}, ensure_ascii=False)

    driver = _FakeDriver(_responder)
    settings, db, repo, registry, runtime, ws_manager, ch = await _setup_env(tmp_path, driver)

    try:
        now = 1_777_600_000
        card = await repo.upsert_card(CardRecord(
            id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳"),
            last_user_activity_at=now - 300,
        ))
        vfs = runtime.get_card_vfs("Card_001")
        await _seed_fact(repo, vfs, card, 1, "director", "钟塔地下埋藏星盘。")
        await _seed_fact(repo, vfs, card, 2, "public", "雨夜在街角咖啡馆约定看日出。")
        dreamer = MemoryDreamer(settings, repo, registry, runtime, ws_manager)

        deferred = await dreamer.run_dream("Card_001", manual=False, now_epoch=now)
        assert deferred["status"] == "deferred"
        assert deferred["defer_until"] == now + DREAM_ACTIVE_YIELD_SECONDS
        assert len(driver.calls) == 0

        head_before = await runtime.get_git_tracker("Card_001").head_commit()
        completed = await dreamer.run_dream("Card_001", manual=True, now_epoch=now)
        assert completed["status"] == "completed" and not completed["rejected"]
        assert completed["manual"] is True and len(driver.calls) == 2

        back_prompt = str(driver.calls[0][0].messages[0].content)
        main_prompt = str(driver.calls[1][0].messages[0].content)
        assert "钟塔地下埋藏星盘" in back_prompt and "街角咖啡馆约定看日出" not in back_prompt
        assert "街角咖啡馆约定看日出" in main_prompt and "钟塔地下埋藏星盘" not in main_prompt
        assert "BackAgentWorkSpace/Memories/MEMORY.md" in completed["written_files"]
        assert "MainAgentWorkSpace/Memories/MEMORY.md" in completed["written_files"]
        assert await runtime.get_git_tracker("Card_001").head_commit() != head_before

        card_after = await repo.get_card("Card_001")
        assert card_after is not None and card_after.prefix_dirty is False
        assert "看日出" in card_after.frozen_system_prompt and "星盘" not in card_after.frozen_system_prompt
        hits = await repo.search_fts_docs("Card_001", "街角咖啡馆", scopes=["main_memory"])
        assert len(hits) >= 1
        card_events = [e for e in ch.events if e["kind"] == "sync" and e["event_type"] == "card_updated"]
        assert len(card_events) == 1 and card_events[0]["payload"]["reason"] == "dreamed"
    finally:
        await db.close()


async def test_dreamer_safety_guardrails_and_shadow_dreamer_soul_protection(tmp_path: Path) -> None:
    """核实影子核心档案只读、无来源日志拒写，以及事件与玩家画像严格分文件。"""
    def _responder(ctx: LLMContext, opts: StreamOptions, idx: int) -> str:
        _ = (ctx, opts, idx)
        ids = [1, 2] if "MainAgentWorkSpace" in ctx.system_prompt else [1]
        return json.dumps({"keep_ids": ids, "summary": "选择可追溯事实",
                           "conflicts_resolved": [], "expired_items": []}, ensure_ascii=False)

    driver = _FakeDriver(_responder)
    settings, db, repo, registry, runtime, ws_manager, _ = await _setup_env(tmp_path, driver)
    try:
        now = 1_777_600_000
        card = await repo.upsert_card(CardRecord(
            id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳"),
            last_user_activity_at=now - 3600,
        ))
        vfs = runtime.get_card_vfs("Card_001")
        with pytest.raises(VFSReadOnlyError):
            await vfs.write_file(AgentRole.SHADOW_DREAMER, "MainAgentWorkSpace/SOUL.md", "试图篡改人设")
        assert "不可被 Dreamer 篡改" in await vfs.read_file(AgentRole.MAIN, "SOUL.md")

        old_back = "# 核心约定\n- [核心约定] 严禁透露主角与银钟塔之间的真实血脉渊源。"
        old_main = "- 用户亲口确认：顾远偏好靠窗座位。"
        await vfs.write_file(AgentRole.SHADOW_DREAMER, "BackAgentWorkSpace/Memories/MEMORY.md", old_back)
        await vfs.write_file(AgentRole.SHADOW_DREAMER, "MainAgentWorkSpace/USER.md", old_main)
        await vfs.write_file(AgentRole.SHADOW_MEMORY_EXTRACTOR, "BackAgentWorkSpace/Memories/daily/2026-05-01.md", "- 无来源文本")
        await vfs.write_file(AgentRole.SHADOW_MEMORY_EXTRACTOR, "MainAgentWorkSpace/Memories/daily/2026-05-01.md", "- 无来源文本")
        dreamer = MemoryDreamer(settings, repo, registry, runtime, ws_manager, memory_max_chars=500, user_max_chars=300)
        invalid = await dreamer.run_dream("Card_001", manual=True, now_epoch=now)
        assert invalid["rejected"] and not invalid["written_files"] and len(driver.calls) == 0
        assert (await vfs.read_file(AgentRole.SHADOW_DREAMER, "BackAgentWorkSpace/Memories/MEMORY.md")).strip() == old_back

        root = settings.cards_dir / "Card_001"
        (root / "BackAgentWorkSpace/Memories/daily/2026-05-01.md").unlink()
        (root / "MainAgentWorkSpace/Memories/daily/2026-05-01.md").unlink()
        await _seed_fact(repo, vfs, card, 2, "director", "导演确认星盘线索存在。")
        await _seed_fact(repo, vfs, card, 3, "public", "艾琳在咖啡馆与顾远约定看日出。")
        await _seed_fact(repo, vfs, card, 4, "public", "顾远偏好靠窗座位。", kind="player_profile", subject_id="player")

        result = await dreamer.run_dream("Card_001", manual=True, now_epoch=now)
        assert result["status"] == "completed" and not result["rejected"]
        back_mem = await vfs.read_file(AgentRole.SHADOW_DREAMER, "BackAgentWorkSpace/Memories/MEMORY.md")
        main_mem = await vfs.read_file(AgentRole.SHADOW_DREAMER, "MainAgentWorkSpace/Memories/MEMORY.md")
        main_user = await vfs.read_file(AgentRole.SHADOW_DREAMER, "MainAgentWorkSpace/USER.md")
        assert "真实血脉渊源" in back_mem and "星盘线索存在" in back_mem
        assert "咖啡馆" in main_mem and "靠窗座位" not in main_mem
        assert old_main in main_user and "顾远偏好靠窗座位" in main_user and "咖啡馆" not in main_user
    finally:
        await db.close()


# =============================================================================
# 2. 勿扰时段纯函数测试（常规 + 跨午夜）
# =============================================================================


def test_quiet_hours_normal_and_cross_midnight_and_next_end() -> None:
    """验证常规勿扰（01:00-06:00）与跨午夜勿扰（23:00-08:00）的边界与结束时间戳计算。"""
    utc = UTC

    # 常规时段 01:00 - 06:00
    assert is_in_quiet_hours(datetime(2026, 5, 1, 0, 59, tzinfo=utc), "01:00", "06:00") is False
    assert is_in_quiet_hours(datetime(2026, 5, 1, 1, 0, tzinfo=utc), "01:00", "06:00") is True
    assert is_in_quiet_hours(datetime(2026, 5, 1, 3, 30, tzinfo=utc), "01:00", "06:00") is True
    assert is_in_quiet_hours(datetime(2026, 5, 1, 5, 59, tzinfo=utc), "01:00", "06:00") is True
    assert is_in_quiet_hours(datetime(2026, 5, 1, 6, 0, tzinfo=utc), "01:00", "06:00") is False

    end_normal = next_quiet_end_timestamp(datetime(2026, 5, 1, 3, 30, tzinfo=utc), "01:00", "06:00")
    assert end_normal == int(datetime(2026, 5, 1, 6, 0, tzinfo=utc).timestamp())

    # 跨午夜时段 23:00 - 08:00
    assert is_in_quiet_hours(datetime(2026, 5, 1, 22, 59, tzinfo=utc), "23:00", "08:00") is False
    assert is_in_quiet_hours(datetime(2026, 5, 1, 23, 0, tzinfo=utc), "23:00", "08:00") is True
    assert is_in_quiet_hours(datetime(2026, 5, 1, 23, 45, tzinfo=utc), "23:00", "08:00") is True
    assert is_in_quiet_hours(datetime(2026, 5, 2, 0, 0, tzinfo=utc), "23:00", "08:00") is True
    assert is_in_quiet_hours(datetime(2026, 5, 2, 7, 59, tzinfo=utc), "23:00", "08:00") is True
    assert is_in_quiet_hours(datetime(2026, 5, 2, 8, 0, tzinfo=utc), "23:00", "08:00") is False

    # 23:45 的勿扰结束应为次日 08:00
    end_before_mid = next_quiet_end_timestamp(datetime(2026, 5, 1, 23, 45, tzinfo=utc), "23:00", "08:00")
    assert end_before_mid == int(datetime(2026, 5, 2, 8, 0, tzinfo=utc).timestamp())

    # 次日 02:15 的勿扰结束应为当日 08:00
    end_after_mid = next_quiet_end_timestamp(datetime(2026, 5, 2, 2, 15, tzinfo=utc), "23:00", "08:00")
    assert end_after_mid == int(datetime(2026, 5, 2, 8, 0, tzinfo=utc).timestamp())

    # 起止相同视为关闭勿扰
    assert is_in_quiet_hours(datetime(2026, 5, 1, 12, 0, tzinfo=utc), "00:00", "00:00") is False


# =============================================================================
# 3. IdleScheduler Heartbeat 三道门禁与 SKIP / SEND 全链路测试
# =============================================================================


async def test_scheduler_heartbeat_three_gates_and_skip_vs_send_flow(tmp_path: Path) -> None:
    """验证 Heartbeat 空闲/跨午夜勿扰/未读熔断 3 道门禁，以及 SKIP 与 SEND（含配图与冷却）全链路。"""
    driver = _FakeDriver(lambda ctx, opts, idx: "NONE")
    settings, db, repo, registry, runtime, ws_manager, _ = await _setup_env(tmp_path, driver)
    utc = UTC

    try:
        decider = _StubHeartbeatDecider(_StubHeartbeatDecision(action="SKIP"))
        runner = _StubProactiveRunner(repo, runtime)
        media_worker = _StubMediaWorker(allow_enqueue=True, has_image_tool=True)

        scheduler = IdleScheduler(
            settings=settings,
            repo=repo,
            runtime=runtime,
            memory_extractor=MemoryExtractor(settings, repo, registry, runtime),
            compactor=ContextCompactor(settings, repo, registry, runtime, ws_manager),
            dreamer=MemoryDreamer(settings, repo, registry, runtime, ws_manager),
            media_worker=media_worker,  # type: ignore[arg-type]
            ws_manager=ws_manager,
            heartbeat_decider=decider,
            proactive_runner=runner,
            tz=utc,
        )

        # 基准时间：2026-05-01 14:00:00 UTC（白天非勿扰）
        daytime_ts = int(datetime(2026, 5, 1, 14, 0, 0, tzinfo=utc).timestamp())
        night_ts = int(datetime(2026, 5, 1, 23, 30, 0, tzinfo=utc).timestamp())
        next_morning_8am = int(datetime(2026, 5, 2, 8, 0, 0, tzinfo=utc).timestamp())

        hb_cfg = HeartbeatConfig(
            enabled=True,
            min_idle_min=60,
            max_idle_min=120,
            quiet_start="23:00",
            quiet_end="08:00",
            max_unread=2,
            allow_image=True,
        )
        await repo.upsert_card(
            CardRecord(
                id="Card_001",
                name="艾琳",
                role_contract=make_role_contract("艾琳"),
                heartbeat_config=hb_cfg,
                last_user_activity_at=daytime_ts - 1800,  # 仅空闲 30 分钟（< 60 分钟）
                unread_proactive_count=0,
            )
        )
        hb_job = await repo.create_job(
            ScheduledJobRecord(
                card_id="Card_001",
                job_type="heartbeat",
                run_at=daytime_ts,
                status="pending",
            )
        )

        # 门禁 1：空闲未满 60 分钟 -> 顺延，不调用导演
        assert await scheduler.tick_once(now_epoch=daytime_ts) == 1
        assert len(decider.calls) == 0
        j1 = await repo.get_job(hb_job.id)
        assert j1 is not None and j1.status == "pending"
        assert j1.run_at >= (daytime_ts - 1800) + 3600

        # 门禁 2：满足空闲但在跨午夜勿扰 23:30 -> 顺延至次日 08:00 之后随机时间，不调用导演
        await repo.update_card_fields("Card_001", last_user_activity_at=night_ts - 7200)
        await repo.reschedule_job(hb_job.id, night_ts)
        assert await scheduler.tick_once(now_epoch=night_ts) == 1
        assert len(decider.calls) == 0
        j2 = await repo.get_job(hb_job.id)
        assert j2 is not None and j2.status == "pending"
        assert j2.run_at > next_morning_8am

        # 门禁 3：白天满足空闲，但未读主动消息已达上限 2 -> 熔断顺延，不调用导演
        await repo.update_card_fields(
            "Card_001",
            last_user_activity_at=daytime_ts - 7200,
            unread_proactive_count=2,
        )
        await repo.reschedule_job(hb_job.id, daytime_ts)
        assert await scheduler.tick_once(now_epoch=daytime_ts) == 1
        assert len(decider.calls) == 0
        j3 = await repo.get_job(hb_job.id)
        assert j3 is not None and j3.status == "pending"
        assert j3.run_at >= daytime_ts + 3600

        # 4) 三道门禁全部通过 + 导演决策 SKIP -> 不发主动消息，仍随机重排下次 heartbeat
        await repo.update_card_fields("Card_001", unread_proactive_count=0)
        await repo.reschedule_job(hb_job.id, daytime_ts)
        assert await scheduler.tick_once(now_epoch=daytime_ts) == 1
        assert len(decider.calls) == 1
        assert decider.calls[0]["allow_image"] is True
        assert len(runner.calls) == 0
        j4 = await repo.get_job(hb_job.id)
        assert j4 is not None and j4.status == "pending"
        assert daytime_ts + 3600 <= j4.run_at <= daytime_ts + 7200

        # 5) 三道门禁全部通过 + 导演决策 SEND 且请求配图 -> 先调 MediaWorker 再调 ProactiveRunner
        decider.decision = _StubHeartbeatDecision(
            action="SEND",
            note="午后下了阵雨，问问用户有没有带伞。",
            request_image=True,
            image_prompt="窗外细雨蒙蒙的银钟塔街角",
            model_used="mock/rp-model",
        )
        await repo.reschedule_job(hb_job.id, daytime_ts)
        assert await scheduler.tick_once(now_epoch=daytime_ts) == 1
        assert len(media_worker.calls) == 1
        assert media_worker.calls[0]["exposed_tool_name"] == "studio__generate_image"
        assert media_worker.calls[0]["bypass_cooldown"] is False
        assert len(runner.calls) == 1
        assert runner.calls[0]["director_note"] == "午后下了阵雨，问问用户有没有带伞。"
        assert runner.calls[0]["media_id"] == "media-hb-001"
        assert runner.calls[0]["lock_held"] is True

        card_after_send = await repo.get_card("Card_001")
        assert card_after_send is not None and card_after_send.unread_proactive_count == 1
        j5 = await repo.get_job(hb_job.id)
        assert j5 is not None and j5.status == "pending"
        assert daytime_ts + 3600 <= j5.run_at <= daytime_ts + 7200
    finally:
        await db.close()


# =============================================================================
# 4. 崩溃恢复、Dream 顺延与 Cron 重排、3 次退避重试与优雅停机测试
# =============================================================================


async def test_scheduler_crash_recovery_dream_cron_and_retry_backoff(tmp_path: Path) -> None:
    """验证启动崩溃僵尸恢复、schedule_post_turn_jobs、Dream 顺延与 Cron 推进、3 次退避重试与停机。"""
    should_fail = {"memory": True, "dream": True}

    def _responder(ctx: LLMContext, opts: StreamOptions, idx: int) -> str | Exception:
        _ = (ctx, idx)
        if opts.json_schema_name == "turn_facts":
            if should_fail["memory"]:
                return RuntimeError("模拟上游 429 限流瞬态错误")
            return json.dumps({"facts": []}, ensure_ascii=False)
        if opts.json_schema_name == "dream_selection":
            if should_fail["dream"]:
                return RuntimeError("模拟 Dreamer 瞬态超时")
            return json.dumps({"keep_ids": [1], "summary": "保留已核事实",
                               "conflicts_resolved": [], "expired_items": []}, ensure_ascii=False)
        return "NONE"

    driver = _FakeDriver(_responder)
    settings, db, repo, registry, runtime, ws_manager, _ = await _setup_env(tmp_path, driver)
    utc = UTC

    try:
        base_ts = int(datetime(2026, 5, 1, 2, 0, 0, tzinfo=utc).timestamp())
        card = await repo.upsert_card(
            CardRecord(
                id="Card_001",
                name="艾琳",
                role_contract=make_role_contract("艾琳"),
                heartbeat_config=HeartbeatConfig(enabled=True, min_idle_min=30, max_idle_min=60),
                last_user_activity_at=base_ts - 7200,
            )
        )
        vfs = runtime.get_card_vfs("Card_001")
        turn = await repo.create_turn(
            TurnRecord(
                card_id="Card_001",
                turn_index=1,
                user_content=[{"type": "text", "text": "晚安"}],
                role_snapshot=RoleSnapshot(contract=card.role_contract),
                assistant_content=[{"type": "text", "text": "晚安，明天见"}],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
                created_at=base_ts - 3600,
            )
        )
        # 用独立轮次预置已核事实供后续 Dream 整理，避免 Turn 1 已有事实导致提取任务短路。
        dream_turn = await repo.create_turn(
            TurnRecord(
                card_id="Card_001", turn_index=2, origin="user", status="completed",
                user_content=[{"type": "text", "text": "昨日记录"}],
                assistant_content=[{"type": "text", "text": "已记录"}],
                pre_turn_commit="b" * 40, post_back_commit="b" * 40, post_turn_commit="b" * 40,
                role_snapshot=RoleSnapshot(contract=card.role_contract), created_at=base_ts - 3700,
            )
        )
        fact = MemoryFact(
            turn_index=2, subject_id="lead", action="记录", object_id="", participants=["lead"],
            visibility="director", fact="离线沉淀后的长期记忆。", evidence="离线沉淀后的长期记忆。",
        )
        await repo.store_turn_facts(dream_turn, [fact.model_dump()])
        await vfs.write_file(
            AgentRole.SHADOW_MEMORY_EXTRACTOR,
            "BackAgentWorkSpace/Memories/daily/2026-04-30.md",
            fact.markdown() + "\n",
        )

        # 模拟上次服务崩溃遗留一条卡在 running 状态的僵尸任务（使用远期时间防止 start() 后台轮询提前执行）
        stale_job = await repo.create_job(
            ScheduledJobRecord(
                card_id="Card_001",
                job_type="memory_extract",
                run_at=max(base_ts, now_ts()) + 99999,
                status="running",
                payload={"turn_id": turn.id, "generation": 0, "retry_count": 0},
            )
        )

        scheduler = IdleScheduler(
            settings=settings,
            repo=repo,
            runtime=runtime,
            memory_extractor=MemoryExtractor(settings, repo, registry, runtime),
            compactor=ContextCompactor(settings, repo, registry, runtime, ws_manager),
            dreamer=MemoryDreamer(settings, repo, registry, runtime, ws_manager),
            media_worker=None,
            ws_manager=ws_manager,
            tz=utc,
        )

        # 1) 启动时自动恢复僵尸任务为 pending，并补齐 dream / heartbeat 任务，随后优雅停机
        await scheduler.start()
        assert scheduler.is_running is True
        recovered = await repo.get_job(stale_job.id)
        assert recovered is not None and recovered.status == "pending"

        dream_jobs = await repo.list_jobs(card_id="Card_001", job_type="dream", status="pending")
        assert len(dream_jobs) == 1
        assert dream_jobs[0].cron_expr == "0 2 * * *"

        hb_jobs = await repo.list_jobs(card_id="Card_001", job_type="heartbeat", status="pending")
        assert len(hb_jobs) == 1

        await scheduler.stop()
        assert scheduler.is_running is False
        # 取消 start() 产生的 heartbeat 以便下面专注测确定性 tick_once
        await repo.cancel_pending_jobs("Card_001", job_types=["heartbeat"])

        # 重置 _draining 允许在单测中继续确定性调用 tick_once
        scheduler._draining = False

        # 2) 普通任务瞬态错误：最多 3 次退避重试（60s / 300s / 900s），第 4 次超限记 failed
        await repo.reschedule_job(stale_job.id, base_ts)
        expected_backoffs = [60, 300, 900]
        cur_now = base_ts
        for attempt, backoff in enumerate(expected_backoffs, start=1):
            await scheduler.tick_once(now_epoch=cur_now)
            j = await repo.get_job(stale_job.id)
            assert j is not None
            assert j.status == "pending"
            assert j.payload["retry_count"] == attempt
            assert j.run_at == cur_now + backoff
            assert j.last_error and "429" in j.last_error
            cur_now = j.run_at

        # 第 4 次仍失败 -> 超限记 failed
        await scheduler.tick_once(now_epoch=cur_now)
        failed_job = await repo.get_job(stale_job.id)
        assert failed_job is not None
        assert failed_job.status == "failed"
        assert failed_job.payload["retry_count"] == 3

        # 3) Cron (dream) 任务：连续失败超限后不死掉，而是推至下一周期 02:00
        dream_job = dream_jobs[0]
        await repo.reschedule_job(dream_job.id, base_ts)
        cur_now = base_ts
        for attempt in range(1, 4):
            await scheduler.tick_once(now_epoch=cur_now)
            dj = await repo.get_job(dream_job.id)
            assert dj is not None and dj.status == "pending"
            assert dj.payload["retry_count"] == attempt
            cur_now = dj.run_at
        # 第 4 次失败超限 -> 推至次日 2026-05-02 02:00:00 UTC，retry_count 归零
        await scheduler.tick_once(now_epoch=cur_now)
        dj_next = await repo.get_job(dream_job.id)
        assert dj_next is not None
        assert dj_next.status == "pending"
        assert dj_next.payload["retry_count"] == 0
        assert dj_next.run_at == int(datetime(2026, 5, 2, 2, 0, 0, tzinfo=utc).timestamp())

        # 4) Dream 遇 15 分钟内活跃用户 -> 顺延 900s；非活跃执行成功后按 croniter 推至次日 02:00
        should_fail["dream"] = False
        await repo.update_card_fields("Card_001", last_user_activity_at=base_ts - 120)
        await repo.reschedule_job(dream_job.id, base_ts)
        await scheduler.tick_once(now_epoch=base_ts)
        dj_deferred = await repo.get_job(dream_job.id)
        assert dj_deferred is not None
        assert dj_deferred.status == "pending"
        assert dj_deferred.run_at == base_ts + DREAM_ACTIVE_YIELD_SECONDS

        # 用户已空闲 > 15 分钟 -> 执行做梦成功并推进到次日 02:00
        await repo.update_card_fields("Card_001", last_user_activity_at=base_ts - 3600)
        await repo.reschedule_job(dream_job.id, base_ts)
        await scheduler.tick_once(now_epoch=base_ts)
        dj_done = await repo.get_job(dream_job.id)
        assert dj_done is not None
        assert dj_done.status == "pending"
        assert dj_done.run_at == int(datetime(2026, 5, 2, 2, 0, 0, tzinfo=utc).timestamp())

        # 5) schedule_post_turn_jobs：入队 memory_extract、按需入队 compact、并重置 heartbeat 随机倒计时
        await repo.update_card_fields("Card_001", compact_max_tokens=1, frozen_system_prompt="超限内容" * 10)
        enq = await scheduler.schedule_post_turn_jobs("Card_001", turn.id, now_epoch=base_ts)
        assert enq["memory_job_id"] is not None
        assert enq["compact_job_id"] is not None
        assert enq["heartbeat_job_id"] is not None
        new_hb = await repo.get_job(enq["heartbeat_job_id"])
        assert new_hb is not None
        assert base_ts + 30 * 60 <= new_hb.run_at <= base_ts + 60 * 60
    finally:
        await db.close()


async def test_dreamer_watermark_archive_core_preservation_and_active_view(
    tmp_path: Path,
) -> None:
    """验证增量水位、旧日志归档、保留既有核心约定、只写已核事实与在线查看礼让。"""
    def _responder(ctx: LLMContext, opts: StreamOptions, idx: int) -> str:
        _ = (ctx, opts, idx)
        return json.dumps({"keep_ids": [1, 2], "summary": "保留已核事实",
                           "conflicts_resolved": [], "expired_items": []}, ensure_ascii=False)

    driver = _FakeDriver(_responder)
    settings, db, repo, registry, runtime, ws_manager, ch = await _setup_env(tmp_path, driver)
    try:
        dream_now = int(datetime(2026, 5, 1, 2, 0, 0, tzinfo=UTC).timestamp())
        card = await repo.upsert_card(CardRecord(
            id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳"),
            last_user_activity_at=dream_now - 7200,
        ))
        vfs = runtime.get_card_vfs("Card_001")
        protected_line = "- [核心约定] 严禁向任何外人透露主角与银钟塔之间的真实血脉渊源。"
        await vfs.write_file(AgentRole.SHADOW_DREAMER, "BackAgentWorkSpace/Memories/MEMORY.md", protected_line)
        await _seed_fact(repo, vfs, card, 1, "director", "昨日已核实星盘铭文线索。", day="2026-04-30")
        await _seed_fact(repo, vfs, card, 2, "director", "今日观察记录星盘刻度。", day="2026-05-01")
        await _seed_fact(repo, vfs, card, 3, "public", "昨日在咖啡馆与顾远长谈。", day="2026-04-30")
        await _seed_fact(repo, vfs, card, 4, "public", "今日完成临安地图校对。", day="2026-05-01")
        for rel_daily in (
            "BackAgentWorkSpace/Memories/daily/2026-04-30.md",
            "BackAgentWorkSpace/Memories/daily/2026-05-01.md",
            "MainAgentWorkSpace/Memories/daily/2026-04-30.md",
            "MainAgentWorkSpace/Memories/daily/2026-05-01.md",
        ):
            target_file = settings.cards_dir / "Card_001" / rel_daily
            os.utime(target_file, (dream_now - 60, dream_now - 60))

        dreamer = MemoryDreamer(settings, repo, registry, runtime, ws_manager)
        res1 = await dreamer.run_dream("Card_001", manual=False, now_epoch=dream_now)
        assert res1["status"] == "completed" and not res1["rejected"]
        assert res1["back_conflicts_resolved"] == [] and res1["back_expired_items"] == []
        assert res1["last_dream_at"] == dream_now
        daily = settings.cards_dir / "Card_001"
        assert (daily / "BackAgentWorkSpace/Memories/daily/archive/2026-04-30.md").is_file()
        assert not (daily / "BackAgentWorkSpace/Memories/daily/2026-04-30.md").exists()
        assert (daily / "BackAgentWorkSpace/Memories/daily/2026-05-01.md").is_file()
        assert (daily / "MainAgentWorkSpace/Memories/daily/archive/2026-04-30.md").is_file()
        back_mem = await vfs.read_file(AgentRole.SHADOW_DREAMER, "BackAgentWorkSpace/Memories/MEMORY.md")
        assert "严禁向任何外人透露" in back_mem and "星盘铭文线索" in back_mem and "星盘刻度" in back_mem

        calls_before = len(driver.calls)
        res_skip = await dreamer.run_dream("Card_001", manual=False, now_epoch=dream_now + 3600)
        assert res_skip["back_skipped"] and res_skip["main_skipped"]
        assert len(driver.calls) == calls_before

        res_manual = await dreamer.run_dream("Card_001", manual=True, now_epoch=dream_now + 7200)
        assert not res_manual["rejected"]
        preserved = await vfs.read_file(AgentRole.SHADOW_DREAMER, "BackAgentWorkSpace/Memories/MEMORY.md")
        assert "严禁向任何外人透露" in preserved

        await ws_manager.update_presence(ch.channel_id, active_card_id="Card_001")
        calls_before_view = len(driver.calls)
        res_viewed = await dreamer.run_dream("Card_001", manual=False, now_epoch=dream_now + 10800)
        assert res_viewed["status"] == "deferred" and res_viewed["reason"] == "card_actively_viewed"
        assert len(driver.calls) == calls_before_view
    finally:
        await db.close()


async def test_scheduler_multicard_concurrency_atomic_retry_and_heartbeat_turn_id(
    tmp_path: Path,
) -> None:
    """验证 IdleScheduler 多卡并发 tick_once、原子 retry_job(run_now=True) 防双跑及 Heartbeat 配图绑定真实 turn_id。"""
    driver = _FakeDriver(lambda ctx, opts, idx: "NONE")
    settings, db, repo, registry, runtime, ws_manager, _ = await _setup_env(tmp_path, driver)

    try:
        base_ts = int(datetime(2026, 5, 1, 12, 0, 0, tzinfo=UTC).timestamp())
        await repo.upsert_card(
            CardRecord(
                id="Card_001",
                name="艾琳",
                role_contract=make_role_contract("艾琳"),
                heartbeat_config=HeartbeatConfig(enabled=True, allow_image=True, min_idle_min=10, max_idle_min=20),
                last_user_activity_at=base_ts - 3600,
            )
        )
        await repo.upsert_card(
            CardRecord(
                id="Card_002",
                name="琳娜",
                role_contract=make_role_contract("琳娜"),
                last_user_activity_at=base_ts - 3600,
            )
        )

        # 1) 多卡并发 tick_once 验证：两张卡的 memory_extract 必须并发进入执行体（由 Barrier 强证明非串行）
        entered: list[str] = []
        both_entered = asyncio.Event()

        class _BarrierMemoryExtractor:
            async def extract_for_turn(self, card_id: str, turn_id: str, expected_generation: int | None = None) -> dict[str, Any]:
                _ = (turn_id, expected_generation)
                entered.append(card_id)
                if len(entered) >= 2:
                    both_entered.set()
                await asyncio.wait_for(both_entered.wait(), timeout=2.0)
                return {"skipped": False}

        # 2) Heartbeat 配图绑定真实 turn_id 验证
        enqueued_media_calls: list[dict[str, Any]] = []

        class _FakeMediaWorker:
            class _FakeHub:
                def list_tools_for_agent(self, role: str) -> list[MCPExposedTool]:
                    _ = role
                    return [
                        MCPExposedTool(
                            exposed_name="painter__gen",
                            server_id="painter",
                            raw_name="gen",
                            description="生图",
                            input_schema={"type": "object", "properties": {"prompt": {"type": "string"}}},
                            expose_to=("media_worker",),
                            is_image_tool=True,
                        )
                    ]

            def __init__(self) -> None:
                self.mcp_hub = self._FakeHub()

            async def enqueue_image_generation(self, **kwargs: Any) -> dict[str, Any]:
                enqueued_media_calls.append(kwargs)
                return {"status": "queued", "media_id": "m_bound_001"}

        @dataclass
        class _FakeHbDecision:
            action: str = "SEND"
            note: str = "雨夜想起你了"
            request_image: bool = True
            image_prompt: str = "雨夜窗台热茶"
            model_used: str = "mock/director"

        class _FakeHbDecider:
            async def run_heartbeat_decision(self, *args: Any, **kwargs: Any) -> _FakeHbDecision:
                _ = (args, kwargs)
                return _FakeHbDecision()

        created_turn_id = "turn-proactive-real-001"

        class _FakeProactiveRunner:
            async def run_proactive_turn(
                self,
                card_id: str,
                *,
                director_note: str,
                model_used_back: str | None = None,
                media_id: str | None = None,
                lock_held: bool = False,
                on_turn_created: Any = None,
            ) -> TurnRecord:
                _ = (director_note, model_used_back, media_id, lock_held)
                if callable(on_turn_created):
                    await on_turn_created(created_turn_id)
                return TurnRecord(
                    id=created_turn_id,
                    card_id=card_id,
                    turn_index=1,
                    origin="proactive",
                    user_content=[],
                    assistant_content=[{"type": "text", "text": "窗外下雨了。"}],
                    pre_turn_commit="a" * 40,
                    post_back_commit="a" * 40,
                    post_turn_commit="a" * 40,
                    status="completed",
                )

        scheduler = IdleScheduler(
            settings=settings,
            repo=repo,
            runtime=runtime,
            memory_extractor=_BarrierMemoryExtractor(),  # type: ignore[arg-type]
            compactor=ContextCompactor(settings, repo, registry, runtime, ws_manager),
            dreamer=MemoryDreamer(settings, repo, registry, runtime, ws_manager),
            media_worker=_FakeMediaWorker(),  # type: ignore[arg-type]
            heartbeat_decider=_FakeHbDecider(),  # type: ignore[arg-type]
            proactive_runner=_FakeProactiveRunner(),  # type: ignore[arg-type]
            ws_manager=ws_manager,
            tz=UTC,
        )

        j1 = await repo.create_job(
            ScheduledJobRecord(
                card_id="Card_001",
                job_type="memory_extract",
                run_at=base_ts - 10,
                status="pending",
                payload={"turn_id": "t1"},
            )
        )
        j2 = await repo.create_job(
            ScheduledJobRecord(
                card_id="Card_002",
                job_type="memory_extract",
                run_at=base_ts - 10,
                status="pending",
                payload={"turn_id": "t2"},
            )
        )
        dispatched = await scheduler.tick_once(now_epoch=base_ts)
        assert dispatched == 2
        assert set(entered) == {"Card_001", "Card_002"}
        assert (await repo.get_job(j1.id)).status == "done"  # type: ignore[union-attr]
        assert (await repo.get_job(j2.id)).status == "done"  # type: ignore[union-attr]

        # 验证原子 retry_job(run_now=True)：对失败任务可立即原子执行并转 done，对 running 任务拒绝双跑
        failed_job = await repo.create_job(
            ScheduledJobRecord(
                card_id="Card_001",
                job_type="memory_extract",
                run_at=base_ts + 3600,
                status="failed",
                payload={"turn_id": "t3", "retry_count": 3},
            )
        )
        # 复用单次直接完成的 extractor
        class _InstantExtractor:
            async def extract_for_turn(self, card_id: str, turn_id: str, expected_generation: int | None = None) -> dict[str, Any]:
                _ = (card_id, turn_id, expected_generation)
                return {"skipped": False}

        scheduler.memory_extractor = _InstantExtractor()  # type: ignore[assignment]
        retried = await scheduler.retry_job(failed_job.id, run_now=True, now_epoch=base_ts)
        assert retried.status == "done"

        running_job = await repo.create_job(
            ScheduledJobRecord(
                card_id="Card_001",
                job_type="memory_extract",
                run_at=base_ts,
                status="running",
                payload={"turn_id": "t4"},
            )
        )
        with pytest.raises(RuntimeError, match="正在运行中"):
            await scheduler.retry_job(running_job.id, run_now=True, now_epoch=base_ts)

        # 验证 Heartbeat 手动触发时先创建 Turn 再入队生图，绑定真实 turn_id（非 None）
        hb_res = await scheduler.trigger_heartbeat_now("Card_001")
        assert hb_res["action"] == "SEND"
        assert hb_res["turn_id"] == created_turn_id
        assert hb_res["media_id"] == "m_bound_001"
        assert len(enqueued_media_calls) == 1
        assert enqueued_media_calls[0]["turn_id"] == created_turn_id
    finally:
        await db.close()


async def test_scheduler_heartbeat_inactive_for_unused_or_greeting_only_card(
    tmp_path: Path,
) -> None:
    """验证新建角色卡（无对话或仅含开场白）不会激活主动消息，待用户首次发言后才激活。"""
    driver = _FakeDriver(lambda ctx, opts, idx: "NONE")
    settings, db, repo, registry, runtime, ws_manager, _ = await _setup_env(tmp_path, driver)
    utc = UTC

    try:
        decider = _StubHeartbeatDecider(_StubHeartbeatDecision(action="SEND", note="问候"))
        runner = _StubProactiveRunner(repo, runtime)
        scheduler = IdleScheduler(
            settings=settings,
            repo=repo,
            runtime=runtime,
            memory_extractor=MemoryExtractor(settings, repo, registry, runtime),
            compactor=ContextCompactor(settings, repo, registry, runtime, ws_manager),
            dreamer=MemoryDreamer(settings, repo, registry, runtime, ws_manager),
            media_worker=None,
            ws_manager=ws_manager,
            heartbeat_decider=decider,
            proactive_runner=runner,
            tz=utc,
        )

        daytime_ts = int(datetime(2026, 5, 1, 14, 0, 0, tzinfo=utc).timestamp())
        hb_cfg = HeartbeatConfig(
            enabled=True,
            min_idle_min=30,
            max_idle_min=60,
            quiet_start="23:00",
            quiet_end="08:00",
            max_unread=2,
        )
        card = await repo.upsert_card(
            CardRecord(
                id="Card_Unused",
                name="新卡",
                role_contract=make_role_contract("新卡"),
                heartbeat_config=hb_cfg,
                last_user_activity_at=0,
            )
        )

        # 1) 仅含开场白（origin="proactive"）且无用户主动发言 -> ensure_heartbeat_job 不创建任务
        await repo.create_turn(
            TurnRecord(
                card_id=card.id,
                turn_index=1,
                origin="proactive",
                user_content=[],
                assistant_content=[{"type": "text", "text": "你好，我是初始开场白。"}],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
            )
        )
        assert await scheduler.ensure_heartbeat_job(card, now_epoch=daytime_ts) is None
        assert await repo.list_jobs(card_id=card.id, job_type="heartbeat", status="pending") == []

        # 2) 即使库中残留历史 pending heartbeat 任务，运行门禁也会直接取消且不调用导演
        legacy_job = await repo.create_job(
            ScheduledJobRecord(
                card_id=card.id,
                job_type="heartbeat",
                run_at=daytime_ts,
                status="pending",
            )
        )
        assert await scheduler.tick_once(now_epoch=daytime_ts) == 1
        cancelled = await repo.get_job(legacy_job.id)
        assert cancelled is not None and cancelled.status == "cancelled"
        assert len(decider.calls) == 0
        assert len(runner.calls) == 0

        # 3) 用户首次主动发起对话后，主动消息策略正式激活并排期
        await repo.record_user_activity(card.id, ts=daytime_ts)
        activated_card = await repo.get_card(card.id)
        assert activated_card is not None
        hb_job = await scheduler.ensure_heartbeat_job(
            activated_card, reset_existing=True, now_epoch=daytime_ts
        )
        assert hb_job is not None and hb_job.status == "pending"
    finally:
        await db.close()


@pytest.mark.asyncio
async def test_recall_main_recent_memories_recalls_daily_facts_without_back_leak(tmp_path: Path) -> None:
    """验证 recall_main_recent_memories 从前台未归档 daily 记忆补召回相关事实行，且严格隔离 back_memory 并去重常驻记忆。"""
    from app.engine.context_assembler import recall_main_recent_memories

    driver = _FakeDriver(lambda *_: '{"keep_ids": [1], "summary": "ok"}')
    settings, db, repo, _, runtime, _, _ = await _setup_env(tmp_path, driver)
    try:
        card = await repo.upsert_card(
            CardRecord(
                id="Card_MemRecall",
                name="阮宁",
                role_contract=make_role_contract("阮宁"),
            )
        )
        vfs = runtime.get_card_vfs(card.id)
        await vfs.ensure_card_workspace_scaffold(card.name)

        # 写入前台未归档 daily 记忆与导演侧机密 daily 记忆并重建 FTS5
        await vfs.write_file(
            AgentRole.SHADOW_MEMORY_EXTRACTOR,
            "MainAgentWorkSpace/Memories/daily/2026-12-29.md",
            (
                "- [T12|event] 林泽把装有八百元押金收据的牛皮纸信封放进床头木抽屉第二格\n"
                "- [T15|event] 阮宁在厨房煮了两碗青菜挂面\n"
                "- [T79|event] 两人刚把湿衣服晾到阳台\n"
            ),
        )
        await vfs.write_file(
            AgentRole.SHADOW_MEMORY_EXTRACTOR,
            "BackAgentWorkSpace/Memories/daily/2026-12-29.md",
            "- [T12|event] 幕后凶手已在牛皮纸信封背面留下暗记\n",
        )
        await vfs.rebuild_fts_index()

        recalled = await recall_main_recent_memories(
            repo=repo,
            card_id=card.id,
            query_text="我打开床头木抽屉找那张押金收据信封",
            exclude_prompt_text="- [T15|event] 阮宁在厨房煮了两碗青菜挂面",
            recent_verbatim_turn_indices={78, 79, 80},
        )
        assert "### 近期事件记忆片段 (Memories/daily)" in recalled
        assert "八百元押金收据" in recalled
        assert "幕后凶手" not in recalled
        assert "青菜挂面" not in recalled
        assert "湿衣服晾到阳台" not in recalled
    finally:
        await db.close()


@pytest.mark.asyncio
async def test_desktop_past_daily_logs_auto_catchup_and_preserve_hot_prefix_cache(tmp_path: Path) -> None:
    """验证桌面跨天遗留未归档旧 daily 日志时自动触发静默补做梦，并在热聊期仅标 prefix_dirty 保活缓存。"""
    driver = _FakeDriver(
        lambda *_: json.dumps(
            {
                "keep_ids": [1],
                "summary": "沉淀昨日关键承诺",
                "conflicts_resolved": [],
                "expired_items": [],
            },
            ensure_ascii=False,
        )
    )
    settings, db, repo, registry, runtime, ws_manager, _ = await _setup_env(tmp_path, driver)
    utc = UTC
    try:
        now_ts_val = int(datetime(2026, 5, 2, 10, 0, 0, tzinfo=utc).timestamp())
        card = await repo.upsert_card(
            CardRecord(
                id="Card_DesktopCatchup",
                name="测试主角",
                role_contract=make_role_contract("测试主角"),
                last_user_activity_at=now_ts_val - 60,  # 1 分钟前刚活跃（处于 15 分钟热聊保护期内）
                frozen_system_prompt="FROZEN_V1",
                frozen_prompt_version=1,
                prefix_dirty=False,
            )
        )
        vfs = runtime.get_card_vfs(card.id)
        await vfs.ensure_card_workspace_scaffold(card.name)
        await runtime.get_git_tracker(card.id).ensure_repo()

        # 写入昨日（2026-05-01）未归档记忆日志（当前时刻为 2026-05-02 10:00，已错过凌晨 02:00 定时窗口）
        await _seed_fact(
            repo,
            vfs,
            card,
            1,
            "public",
            "测试主角收下了玩家递来的旧怀表并答应妥善保管",
            day="2026-05-01",
        )

        dreamer = MemoryDreamer(settings, repo, registry, runtime, ws_manager)
        scheduler = IdleScheduler(
            settings=settings,
            repo=repo,
            runtime=runtime,
            memory_extractor=MemoryExtractor(settings, repo, registry, runtime),
            compactor=ContextCompactor(settings, repo, registry, runtime, ws_manager),
            dreamer=dreamer,
            media_worker=None,
            ws_manager=ws_manager,
            tz=utc,
        )

        # 对话完成后排期：应自动识别错过凌晨 02:00 窗口的 2026-05-01 日志，标记 desktop_catchup 并提前至 45s 后
        await scheduler.ensure_dream_job(card.id, now_epoch=now_ts_val)
        await scheduler.schedule_post_turn_jobs(card.id, "nonexistent-turn", now_epoch=now_ts_val)
        dream_jobs = await repo.list_jobs(card_id=card.id, job_type="dream", status="pending")
        assert len(dream_jobs) == 1
        assert dream_jobs[0].payload.get("desktop_catchup") is True
        assert dream_jobs[0].run_at <= now_ts_val + 45

        # 推进 50 秒触发调度：即使 1 分钟前刚活跃，catchup 也应完成写盘与归档，但保留 frozen_prompt_version=1 并置 prefix_dirty=True
        await repo.cancel_pending_jobs(card.id, job_types=["memory_extract"])
        claimed = await scheduler.tick_once(now_epoch=now_ts_val + 50)
        assert claimed == 1

        updated_card = await repo.get_card(card.id)
        assert updated_card is not None
        assert updated_card.frozen_prompt_version == 1
        assert updated_card.frozen_system_prompt == "FROZEN_V1"
        assert updated_card.prefix_dirty is True
        assert (vfs.card_dir / "MainAgentWorkSpace/Memories/daily/archive/2026-05-01.md").is_file()
        assert not (vfs.card_dir / "MainAgentWorkSpace/Memories/daily/2026-05-01.md").exists()
        mem_content = (vfs.card_dir / "MainAgentWorkSpace/Memories/MEMORY.md").read_text(encoding="utf-8")
        assert "旧怀表" in mem_content
    finally:
        await db.close()



