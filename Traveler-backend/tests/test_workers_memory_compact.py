"""MemoryExtractor（双视角隔离增量记忆提取）与 ContextCompactor（实时止损上下文压缩）单元测试。"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.config import Settings
from app.db.database import Database
from app.db.models import CardRecord, ModelRecord, ModelSlotRecord, ProviderRecord, TurnRecord, now_ts
from app.db.repositories import Repository
from app.engine.context_assembler import ensure_frozen_system_prompt
from app.engine.git_tracker import GitTracker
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
    TextBlock,
    Usage,
)
from app.narrative import RoleSnapshot
from app.sandbox.vfs import AgentRole, CardVFS
from app.transport.ws_manager import WSManager
from app.workers.compactor import ContextCompactor, strip_internal_tags
from app.workers.memory_extractor import TRANSCRIPT_GUARD, MemoryExtractor
from tests.factories import make_role_contract


class _RecordedCall:
    """记录单次 FakeDriver 收到的上下文与参数。"""

    def __init__(self, context: LLMContext, options: StreamOptions, model: ModelConfig) -> None:
        self.context = context
        self.options = options
        self.model = model


class _FakeDriver(BaseDriver):
    """可控脚本化 Fake LLM 驱动，用于确定性测试并记录调用入参。"""

    def __init__(
        self,
        responder: Callable[[LLMContext, StreamOptions, int], str | AssistantMessage],
    ) -> None:
        self._responder = responder
        self.calls: list[_RecordedCall] = []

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
        self.calls.append(_RecordedCall(context=context, options=options, model=model))
        result = self._responder(context, options, idx)
        if isinstance(result, AssistantMessage):
            msg = result
        else:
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
    """满足 CardRuntimeProtocol 的轻量内存运行时（独立于尚未提交的 TurnOrchestrator）。"""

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

    def bump_generation(self, card_id: str) -> int:
        new_gen = self._generations.get(card_id, 0) + 1
        self._generations[card_id] = new_gen
        return new_gen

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
    """记录 WSManager 同步广播事件的内存通道。"""

    def __init__(self) -> None:
        self.channel_id = "mem-ch"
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


async def _setup_env(
    tmp_path: Path,
    driver: _FakeDriver,
    *,
    context_window: int = 1000,
    slots: tuple[str, ...] = ("main", "back", "memory", "compact"),
) -> tuple[Settings, Database, Repository, LLMRegistry, _FakeCardRuntime, WSManager, _MemChannel]:
    """初始化标准测试环境：Settings、SQLite、LLMRegistry、CardVFS、GitTracker 与 WSManager。"""
    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace")
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    repo = Repository(db)

    provider = ProviderRecord(
        id="mock",
        display_name="Mock Provider",
        api_type="openai-completions",
        base_url="https://mock.local/v1",
        api_key_enc="plain:test-key",
    )
    await repo.upsert_provider(provider)
    model = ModelRecord(
        id="mock/rp-model",
        provider_id="mock",
        model_name="rp-model",
        context_window=context_window,
    )
    await repo.upsert_model(model)
    for slot_name in slots:
        await repo.upsert_model_slot(
            ModelSlotRecord(
                scope_id="__global__",
                slot_name=slot_name,  # type: ignore[arg-type]
                model_id=model.id,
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
    await vfs.write_file(AgentRole.ADMIN, "MainAgentWorkSpace/SOUL.md", "克制而温柔。")
    await runtime.get_git_tracker("Card_001").ensure_repo()

    return settings, db, repo, registry, runtime, ws_manager, ch


def _snapshot() -> RoleSnapshot:
    return RoleSnapshot(contract=make_role_contract("艾琳"))


def _fact(fact: str, evidence: str, visibility: str = "public", subject: str = "player") -> dict[str, Any]:
    return {"turn_index": 1, "subject_id": subject, "action": "约定", "object_id": "",
            "participants": ["player", "lead"], "visibility": visibility, "fact": fact, "evidence": evidence}


async def test_memory_extractor_dual_perspective_spoiler_isolation_and_cache_neutral(
    tmp_path: Path,
) -> None:
    """验证导演/演员双视角严格防剧透隔离、写盘与 FTS5/Git 联动、以及完全 Cache-Neutral。"""

    def _responder(ctx: LLMContext, opts: StreamOptions, idx: int) -> str:
        _ = (ctx, opts)
        if idx == 0:
            fact = _fact("用户的提议触发银钟塔血脉伏笔。", "去街角咖啡馆", "director")
        else:
            fact = _fact("艾琳提到下次带热可可。", "带上你喜欢的肉桂热可可", subject="lead")
        return json.dumps({"facts": [fact]}, ensure_ascii=False)

    driver = _FakeDriver(_responder)
    settings, db, repo, registry, runtime, _, _ = await _setup_env(tmp_path, driver)

    try:
        card = await repo.upsert_card(CardRecord(id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳")))
        vfs = runtime.get_card_vfs("Card_001")
        frozen_before, card = await ensure_frozen_system_prompt(
            repo=repo,
            card=card,
            vfs=vfs,
            card_dir=vfs.card_dir,
            global_skills_dir=settings.global_skills_dir,
            force_rebuild=True,
        )
        version_before = card.frozen_prompt_version
        head_before = await runtime.get_git_tracker("Card_001").head_commit()

        secret_note = "【绝密剧透】用户其实是失踪的皇家时间观测员，现阶段严禁让演员知晓。"
        turn = await repo.create_turn(
            TurnRecord(
                card_id="Card_001",
                turn_index=1,
                user_content=[{"type": "text", "text": "下雨了，我们去街角咖啡馆坐一会儿吧。"}],
                director_tier="NUDGE",
                director_note=secret_note,
                assistant_content=[{"type": "text", "text": "好啊，记得下次也带上你喜欢的肉桂热可可。"}],
                pre_turn_commit=head_before,
                post_back_commit=head_before,
                post_turn_commit=head_before,
                status="completed",
                role_snapshot=_snapshot(),
                created_at=1777593600,  # 2026-05-01 00:00:00 UTC
            )
        )

        extractor = MemoryExtractor(settings, repo, registry, runtime)
        res = await extractor.extract_for_turn("Card_001", turn.id)

        assert res["skipped"] is False
        assert res["director_written"] is True
        assert res["actor_written"] is True
        assert res["committed"] is True

        # 断言恰好两次隔离 LLM 调用，均禁用长缓存写，并附带防注入护栏
        assert len(driver.calls) == 2
        director_call, actor_call = driver.calls
        assert director_call.options.cache_retention == "none"
        assert actor_call.options.cache_retention == "none"

        director_prompt = str(director_call.context.messages[0].content)
        actor_prompt = str(actor_call.context.messages[0].content)

        assert TRANSCRIPT_GUARD in director_prompt
        assert TRANSCRIPT_GUARD in actor_prompt
        assert secret_note in director_prompt
        # 严格防剧透核心断言：演员视角绝不能出现任何 director_note 或 BackAgentWorkSpace 字样
        assert secret_note not in actor_prompt
        assert "皇家时间观测员" not in actor_prompt
        assert "BackAgentWorkSpace" not in actor_prompt
        assert "街角咖啡馆" in actor_prompt
        assert "肉桂热可可" in actor_prompt

        # 校验双侧每日日志已独立落盘且互不串味
        back_daily = await vfs.read_file(AgentRole.BACK, res["director_path"])
        main_daily = await vfs.read_file(AgentRole.MAIN, res["actor_path"])
        assert "银钟塔血脉伏笔" in back_daily
        assert "银钟塔血脉伏笔" not in main_daily
        assert "热可可" in main_daily

        # 校验 FTS5 已通过 VFS 自动增量索引
        main_hits = await repo.search_fts_docs("Card_001", "热可可", scopes=["main_memory"])
        assert len(main_hits) == 1
        back_hits = await repo.search_fts_docs("Card_001", "血脉伏笔", scopes=["back_memory"])
        assert len(back_hits) == 1

        # 校验隐式 Git 已产生新提交
        head_after = await runtime.get_git_tracker("Card_001").head_commit()
        assert head_after != head_before

        # 校验完全 Cache-Neutral：frozen_system_prompt 与版本号逐字节未变
        card_after = await repo.get_card("Card_001")
        assert card_after is not None
        assert card_after.frozen_system_prompt == frozen_before
        assert card_after.frozen_prompt_version == version_before

        # 同轮重复提取（如队列重试）复用已校验事实：不再调模型，也不增加重复日志。
        lines_before = (back_daily.count("- [T"), main_daily.count("- [T"))
        retry = await extractor.extract_for_turn("Card_001", turn.id)
        assert len(driver.calls) == 2
        assert not retry["committed"]
        assert (await vfs.read_file(AgentRole.BACK, res["director_path"])).count("- [T") == lines_before[0]
        assert (await vfs.read_file(AgentRole.MAIN, res["actor_path"])).count("- [T") == lines_before[1]
    finally:
        await db.close()


async def test_memory_extractor_none_noop_incomplete_and_back_slot_fallback(tmp_path: Path) -> None:
    """验证返回 NONE 跳过写盘、未完成/缺失轮次静默跳过以及 memory 槽位缺失时回退 back 槽位。"""
    driver = _FakeDriver(lambda ctx, opts, idx: "NONE")
    settings, db, repo, registry, runtime, _, _ = await _setup_env(
        tmp_path,
        driver,
        slots=("main", "back"),  # 刻意不配置 memory 槽位，测试回退 back
    )

    try:
        await repo.upsert_card(CardRecord(id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳")))
        head_before = await runtime.get_git_tracker("Card_001").head_commit()
        extractor = MemoryExtractor(settings, repo, registry, runtime)

        # 1) 不存在的 turn_id 静默跳过且零 LLM 调用
        missing_res = await extractor.extract_for_turn("Card_001", "non-existent-turn")
        assert missing_res["skipped"] is True
        assert missing_res["reason"] == "turn_missing_or_incomplete"
        assert len(driver.calls) == 0

        # 2) running 状态未完成轮次静默跳过
        running_turn = await repo.create_turn(
            TurnRecord(
                card_id="Card_001",
                turn_index=1,
                user_content=[{"type": "text", "text": "你好"}],
                pre_turn_commit=head_before,
                post_back_commit=head_before,
                post_turn_commit=head_before,
                status="running",
            )
        )
        inc_res = await extractor.extract_for_turn("Card_001", running_turn.id)
        assert inc_res["skipped"] is True
        assert inc_res["reason"] == "turn_missing_or_incomplete"
        assert len(driver.calls) == 0

        # 3) 完成轮次但模型两视角都返回 NONE -> 回退 back 槽位且零写盘、零 Git commit
        done_turn = await repo.update_turn(
            running_turn.id,
            status="completed",
            role_snapshot=_snapshot(),
            assistant_content=[{"type": "text", "text": "你好呀"}],
        )
        assert done_turn is not None
        noop_res = await extractor.extract_for_turn("Card_001", done_turn.id)
        assert noop_res["skipped"] is False
        assert noop_res["slot_used"] == "back"
        assert noop_res["director_written"] is False
        assert noop_res["actor_written"] is False
        assert noop_res["committed"] is False
        assert await runtime.get_git_tracker("Card_001").head_commit() == head_before
    finally:
        await db.close()


async def test_memory_extractor_aborts_write_on_concurrent_rewind_generation_drift(
    tmp_path: Path,
) -> None:
    """验证提取期间并发发生 Rewind（代际号漂移）时，写盘前校验精准放弃落盘，绝不污染磁盘。"""
    runtime_holder: dict[str, _FakeCardRuntime] = {}

    def _responder(ctx: LLMContext, opts: StreamOptions, idx: int) -> str:
        _ = (ctx, opts)
        # 在第一次 LLM 调用期间模拟前台触发了 Rewind，递增代际号
        if idx == 0:
            runtime_holder["rt"].bump_generation("Card_001")
        return "- 这条已被回退的旧时间线记忆绝对不能落盘。"

    driver = _FakeDriver(_responder)
    settings, db, repo, registry, runtime, _, _ = await _setup_env(tmp_path, driver)
    runtime_holder["rt"] = runtime

    try:
        await repo.upsert_card(CardRecord(id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳")))
        head_before = await runtime.get_git_tracker("Card_001").head_commit()
        turn = await repo.create_turn(
            TurnRecord(
                card_id="Card_001",
                turn_index=1,
                role_snapshot=_snapshot(),
                user_content=[{"type": "text", "text": "我们出发去北境"}],
                assistant_content=[{"type": "text", "text": "好，我整理一下行囊"}],
                pre_turn_commit=head_before,
                post_back_commit=head_before,
                post_turn_commit=head_before,
                status="completed",
                created_at=1777593600,
            )
        )

        extractor = MemoryExtractor(settings, repo, registry, runtime)
        res = await extractor.extract_for_turn("Card_001", turn.id, expected_generation=0)

        assert res["skipped"] is True
        assert res["reason"] == "generation_mismatch"

        # 确认双侧 daily 目录均无新增文件，且 Git HEAD 未变
        vfs = runtime.get_card_vfs("Card_001")
        assert await vfs.list_dir(AgentRole.SHADOW_MEMORY_EXTRACTOR, "BackAgentWorkSpace/Memories/daily") == []
        assert await vfs.list_dir(AgentRole.SHADOW_MEMORY_EXTRACTOR, "MainAgentWorkSpace/Memories/daily") == []
        assert await runtime.get_git_tracker("Card_001").head_commit() == head_before
    finally:
        await db.close()


async def test_compactor_threshold_calculation_90_percent_and_max_tokens_cap(tmp_path: Path) -> None:
    """验证 Compactor 的 90% 比例阈值、compact_max_tokens 取小值以及无槽位 128000 兜底计算。"""
    driver = _FakeDriver(lambda ctx, opts, idx: "压缩摘要")
    settings, db, repo, registry, runtime, ws_manager, _ = await _setup_env(
        tmp_path,
        driver,
        context_window=1000,
    )

    try:
        # 1) 默认 compact_ratio=0.90，context_window=1000 -> threshold=900
        await repo.upsert_card(
            CardRecord(
                id="Card_001",
                name="艾琳",
                role_contract=make_role_contract("艾琳"),
                compact_ratio=0.90,
                compact_max_tokens=None,
                frozen_system_prompt="汉" * 500,  # 500 tokens
            )
        )
        compactor = ContextCompactor(settings, repo, registry, runtime, ws_manager)
        needs, est, threshold = await compactor.should_compact("Card_001")
        assert threshold == 900
        assert est == 500
        assert needs is False

        # 2) 配置 compact_max_tokens=450 < 900 -> 取小者 450，500 >= 450 立即达标
        await repo.update_card_fields("Card_001", compact_max_tokens=450)
        needs2, est2, threshold2 = await compactor.should_compact("Card_001")
        assert threshold2 == 450
        assert est2 == 500
        assert needs2 is True

        # 3) 配置 compact_max_tokens=1500 > 900 -> 取小者 900
        await repo.update_card_fields("Card_001", compact_max_tokens=1500)
        needs3, _, threshold3 = await compactor.should_compact("Card_001")
        assert threshold3 == 900
        assert needs3 is False

        # 4) 增加活跃轮次让 token 超过 900 -> 精确翻转 True
        await repo.create_turn(
            TurnRecord(
                card_id="Card_001",
                turn_index=1,
                user_content=[{"type": "text", "text": "字" * 420}],
                assistant_content=[{"type": "text", "text": "答" * 20}],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
            )
        )
        needs4, est4, threshold4 = await compactor.should_compact("Card_001")
        assert threshold4 == 900
        assert est4 >= 900
        assert needs4 is True

        # 5) 彻底移除 main 槽位并清除 compact_max_tokens 后，应默认兜底 context_window=128000 -> int(128000 * 0.90) = 115200
        await repo.update_card_fields("Card_001", compact_max_tokens=None)
        await repo.delete_model_slot("__global__", "main")
        await registry.reload_from_db(db)
        needs5, _, threshold5 = await compactor.should_compact("Card_001")
        assert threshold5 == int(128000 * 0.90)
        assert needs5 is False
    finally:
        await db.close()


async def test_compactor_folds_60_percent_strips_internal_tags_and_rebuilds_frozen_prefix(
    tmp_path: Path,
) -> None:
    """验证折叠最早 60% 活跃轮次、清洗内部标签、保留原轮次 is_compacted=1 与 Frozen Prefix 重建。"""
    driver = _FakeDriver(
        lambda ctx, opts, idx: "时间线摘要：第1至3轮双方在银钟塔初遇并约定了次日重访。"
    )
    settings, db, repo, registry, runtime, ws_manager, ch = await _setup_env(
        tmp_path,
        driver,
        context_window=1000,
    )

    try:
        card = await repo.upsert_card(
            CardRecord(
                id="Card_001",
                name="艾琳",
                role_contract=make_role_contract("艾琳"),
                compact_ratio=0.90,
                compact_max_tokens=300,
            )
        )
        vfs = runtime.get_card_vfs("Card_001")
        frozen_v1, card = await ensure_frozen_system_prompt(
            repo=repo,
            card=card,
            vfs=vfs,
            card_dir=vfs.card_dir,
            global_skills_dir=settings.global_skills_dir,
            force_rebuild=True,
        )
        # 模拟先前 STATE_SHIFT 更新了记忆并置 prefix_dirty=True
        await vfs.write_file(
            AgentRole.SHADOW_DREAMER,
            "MainAgentWorkSpace/Memories/MEMORY.md",
            "- 新沉淀的长期记忆：约定在钟塔顶层看流星。",
        )
        await repo.mark_prefix_dirty("Card_001")

        # 先验证不足 2 轮无法折叠
        compactor = ContextCompactor(settings, repo, registry, runtime, ws_manager)
        assert await compactor.compact_card("Card_001", force=True) is None

        # 构造 6 轮活跃对话（6 * 0.6 = 3.6 -> 折叠最早 3 轮，保留后 3 轮）
        for idx in range(1, 7):
            # 刻意在第 2 轮用户文本中混入残留 XML 标签，验证 strip_internal_tags 双重清洗
            user_txt = (
                f"第{idx}轮对话：我们在银钟塔下散步。"
                if idx != 2
                else (
                    '<world_recall visibility="internal">不应进入摘要的旧召回</world_recall>'
                    '<director_note visibility="internal">不应进入摘要的残留导演标签</director_note>'
                    "<user_input>第2轮对话：我们在银钟塔下散步。</user_input>"
                )
            )
            await repo.create_turn(
                TurnRecord(
                    card_id="Card_001",
                    turn_index=idx,
                    user_content=[{"type": "text", "text": user_txt}],
                    director_tier="VIBE",
                    director_note=f"内部导演提示词#{idx}：绝不可泄露到摘要素材中",
                    assistant_content=[{"type": "text", "text": f"第{idx}轮角色回应：夜风很轻。"}],
                    tool_trace=[
                        {
                            "type": "world_recall_snapshot",
                            "content": f"内部世界书快照#{idx}：不应拼入待压缩素材",
                        }
                    ],
                    pre_turn_commit="a" * 40,
                    post_back_commit="a" * 40,
                    post_turn_commit="a" * 40,
                    status="completed",
                )
            )

        record = await compactor.compact_card("Card_001", force=False)
        assert record is not None
        assert record.from_turn_index == 1
        assert record.to_turn_index == 3
        assert "第1至3轮双方在银钟塔初遇" in record.summary_text

        # 校验送入 compact 槽位的提示词已彻底剥离所有内部标签与导演提示
        assert len(driver.calls) == 1
        compact_call = driver.calls[0]
        assert compact_call.options.cache_retention == "none"
        prompt_sent = str(compact_call.context.messages[0].content)
        assert TRANSCRIPT_GUARD in prompt_sent
        assert "内部导演提示词" not in prompt_sent
        assert "内部世界书快照" not in prompt_sent
        assert "不应进入摘要的旧召回" not in prompt_sent
        assert "不应进入摘要的残留导演标签" not in prompt_sent
        assert "第1轮对话" in prompt_sent
        assert "第2轮对话" in prompt_sent
        assert "第3轮对话" in prompt_sent
        assert "第4轮对话" not in prompt_sent

        # 校验原轮次绝未被物理删除，仅 1..3 标为 is_compacted=1，4..6 保持活跃
        all_turns = await repo.list_turns("Card_001", limit=20)
        assert len(all_turns) == 6
        assert [t.turn_index for t in all_turns if t.is_compacted] == [1, 2, 3]
        active_turns = await repo.list_active_turns("Card_001")
        assert [t.turn_index for t in active_turns] == [4, 5, 6]

        # 校验搭便车重建了 Frozen Prefix 并清零 prefix_dirty
        card_after = await repo.get_card("Card_001")
        assert card_after is not None
        assert card_after.prefix_dirty is False
        assert card_after.frozen_prompt_version == card.frozen_prompt_version + 1
        assert card_after.frozen_system_prompt is not None
        assert card_after.frozen_system_prompt != frozen_v1
        assert "约定在钟塔顶层看流星" in card_after.frozen_system_prompt

        # 校验发出了 card_updated 同步事件
        card_events = [e for e in ch.events if e["kind"] == "sync" and e["event_type"] == "card_updated"]
        assert len(card_events) == 1
        assert card_events[0]["payload"]["reason"] == "compacted"
        assert card_events[0]["payload"]["compaction_id"] == record.id
    finally:
        await db.close()


async def test_compactor_aborts_commit_if_rewound_during_llm_call(tmp_path: Path) -> None:
    """验证压缩生成期间发生 Rewind（首尾轮次被删或代际变化）时，安全放弃落库。"""
    repo_holder: dict[str, Repository] = {}
    runtime_holder: dict[str, _FakeCardRuntime] = {}

    def _responder(ctx: LLMContext, opts: StreamOptions, idx: int) -> str:
        _ = (ctx, opts, idx)
        runtime_holder["rt"].bump_generation("Card_001")
        return "应被放弃的过期摘要"

    driver = _FakeDriver(_responder)
    settings, db, repo, registry, runtime, ws_manager, _ = await _setup_env(tmp_path, driver)
    repo_holder["repo"] = repo
    runtime_holder["rt"] = runtime

    try:
        await repo.upsert_card(CardRecord(id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳")))
        for idx in (1, 2, 3):
            await repo.create_turn(
                TurnRecord(
                    card_id="Card_001",
                    turn_index=idx,
                    user_content=[{"type": "text", "text": f"轮次{idx}"}],
                    assistant_content=[{"type": "text", "text": f"回复{idx}"}],
                    pre_turn_commit="a" * 40,
                    post_back_commit="a" * 40,
                    post_turn_commit="a" * 40,
                    status="completed",
                )
            )
        compactor = ContextCompactor(settings, repo, registry, runtime, ws_manager)
        result = await compactor.compact_card("Card_001", force=True)
        assert result is None
        assert await repo.list_compactions("Card_001") == []
        assert all(not t.is_compacted for t in await repo.list_turns("Card_001"))
    finally:
        await db.close()


def test_strip_internal_tags_helper() -> None:
    """验证内部标签清洗纯函数能够彻底剔除跨行 director_note / world_recall 并解包 user_input。"""
    raw = (
        '<world_recall visibility="internal">\n世界书机密\n多行内容\n</world_recall>\n'
        '<director_note visibility="internal">导演指令</director_note>\n'
        "<user_input>\n你好世界\n</user_input>"
    )
    assert strip_internal_tags(raw) == "你好世界"
    assert now_ts() > 0


async def test_compactor_structured_variants_extracted_facts_global_inherit_and_running_filter(
    tmp_path: Path,
) -> None:
    """验证结构化 P1/P2/P3 + importance + extracted_facts 兜底写盘、compact_ratio=None 继承与过滤 running 轮次。"""
    payload = {
        "importance": 88,
        "p1_detailed": "第1至2轮详细摘要：双方在银钟塔下确认了共同寻找星盘碎片的约定。",
        "p2_compact": "双方约定共同寻找星盘碎片。",
        "p3_milestone": "确立寻找星盘的约定。",
        "extracted_facts": [
            _fact("用户与艾琳约定共同寻找星盘碎片", "共同寻找星盘碎片"),
            _fact("艾琳对肉桂香气有好感", "喜欢肉桂香气", subject="lead"),
            "错误的自由文本不得写入每日记忆",
        ],
    }
    driver = _FakeDriver(lambda ctx, opts, idx: json.dumps(payload, ensure_ascii=False))
    settings, db, repo, registry, runtime, ws_manager, _ = await _setup_env(
        tmp_path,
        driver,
        context_window=1000,
    )

    try:
        # 1. 全局默认压缩比例真继承校验（card.compact_ratio=None）
        await repo.set_app_setting("default_compact_ratio", 0.50)
        await repo.upsert_card(
            CardRecord(
                id="Card_001",
                name="艾琳",
                role_contract=make_role_contract("艾琳"),
                compact_ratio=None,
                compact_max_tokens=None,
            )
        )
        compactor = ContextCompactor(settings, repo, registry, runtime, ws_manager)
        _, _, threshold_50 = await compactor.should_compact("Card_001")
        assert threshold_50 == 500

        await repo.set_app_setting("default_compact_ratio", 0.75)
        _, _, threshold_75 = await compactor.should_compact("Card_001")
        assert threshold_75 == 750

        # 2. 创建 3 轮已完成 + 1 轮 running（running 必须被过滤，不进入折叠候选）
        ts = 1777593600  # 2026-05-01 UTC
        for idx in (1, 2, 3):
            await repo.create_turn(
                TurnRecord(
                    card_id="Card_001",
                    turn_index=idx,
                    role_snapshot=_snapshot(),
                    user_content=[{"type": "text", "text": f"第{idx}轮，约好共同寻找星盘碎片。"}],
                    assistant_content=[{"type": "text", "text": f"第{idx}轮，我喜欢肉桂香气。"}],
                    pre_turn_commit="a" * 40,
                    post_back_commit="a" * 40,
                    post_turn_commit="a" * 40,
                    status="completed",
                    created_at=ts + idx * 60,
                )
            )
        running_turn = await repo.create_turn(
            TurnRecord(
                card_id="Card_001",
                turn_index=4,
                user_content=[{"type": "text", "text": "第4轮正在流式输出中"}],
                assistant_content=[],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="running",
                created_at=ts + 400,
            )
        )

        saved = await compactor.compact_card("Card_001", force=True)
        assert saved is not None
        assert saved.importance == 88
        assert saved.variants["p1_detailed"] == payload["p1_detailed"]
        assert saved.variants["p2_compact"] == payload["p2_compact"]
        assert saved.variants["p3_milestone"] == payload["p3_milestone"]

        # 确认 running 轮次绝对未被折叠
        running_after = await repo.get_turn(running_turn.id)
        assert running_after is not None and running_after.is_compacted is False

        # 确认 extracted_facts 已通过 SHADOW_MEMORY_EXTRACTOR 兜底写入演员每日日志
        vfs = runtime.get_card_vfs("Card_001")
        daily_files = await vfs.list_dir(AgentRole.MAIN, "Memories/daily")
        assert len(daily_files) == 1
        daily_text = await vfs.read_file(AgentRole.MAIN, f"Memories/daily/{daily_files[0]['name']}")
        assert "用户与艾琳约定共同寻找星盘碎片" in daily_text
        assert "错误的自由文本" not in daily_text
        assert "艾琳对肉桂香气有好感" in daily_text
    finally:
        await db.close()


async def test_compactor_expansion_guard_retries_once_then_rejects(tmp_path: Path) -> None:
    """验证摘要膨胀 >=85% 时先以严苛压缩指令重试 1 次，仍膨胀则拒绝提交并保持原轮次未折叠。"""
    bloated_text = "这是一段异常冗长且毫无压缩效果的重复复述内容，用来触发膨胀护栏。" * 35
    driver = _FakeDriver(
        lambda ctx, opts, idx: json.dumps(
            {
                "importance": 50,
                "p1_detailed": bloated_text,
                "p2_compact": "精简",
                "p3_milestone": "里程碑",
                "extracted_facts": [],
            },
            ensure_ascii=False,
        )
    )
    settings, db, repo, registry, runtime, ws_manager, _ = await _setup_env(
        tmp_path,
        driver,
        context_window=8000,
    )

    try:
        await repo.upsert_card(CardRecord(id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳")))
        for idx in (1, 2, 3):
            await repo.create_turn(
                TurnRecord(
                    card_id="Card_001",
                    turn_index=idx,
                    user_content=[{"type": "text", "text": f"第{idx}轮对话内容。" * 25}],
                    assistant_content=[{"type": "text", "text": f"第{idx}轮角色回应。" * 25}],
                    pre_turn_commit="a" * 40,
                    post_back_commit="a" * 40,
                    post_turn_commit="a" * 40,
                    status="completed",
                )
            )
        compactor = ContextCompactor(settings, repo, registry, runtime, ws_manager)
        with pytest.raises(RuntimeError, match="仍严重膨胀"):
            await compactor.compact_card("Card_001", force=True)

        # 验证共触发了 2 次 LLM 调用（首次 + 严苛重试 1 次），且第二次提示词含严苛压缩指令
        assert len(driver.calls) == 2
        assert "严苛压缩重试" in str(driver.calls[1].context.messages[0].content)
        # 验证未写入脏压缩记录且轮次保持未折叠
        assert await repo.list_compactions("Card_001") == []
        assert all(not t.is_compacted for t in await repo.list_turns("Card_001"))
    finally:
        await db.close()


def test_memory_extractor_character_anchor_and_dream_macro_guard() -> None:
    """验证记忆提取器注入主角与在场人物锚点，且 Dreamer 护栏自动净化残留 {{user}}/{{char}} 占位符。"""
    from app.workers.dreamer import validate_dream_file_update

    actor_prompt = MemoryExtractor._build_actor_prompt(
        turn_index=4,
        user_text="Yes I used to live nearby.",
        assistant_text="她把杯子放下，问起小学门口那棵樱花树是否还在。",
        card_name="荒须朱音",
        narrative_mode="third_person_limited",
        present_characters=["荒须朱音", "转学生"],
    )
    assert "本角色卡核心主角：荒须朱音（叙事模式：third_person_limited）" in actor_prompt
    assert "本轮参考在场人物：荒须朱音, 转学生" in actor_prompt
    assert "[角色回复（主角：荒须朱音）]" in actor_prompt

    ok, cleaned, warns = validate_dream_file_update(
        filename="MainAgentWorkSpace/Memories/MEMORY.md",
        old_content="",
        new_content="# 记忆\n- {{char}} 向 {{user}} 问起了樱花树。",
        summary="新增记忆",
        max_chars=4000,
        card_name="荒须朱音",
    )
    assert ok is True
    assert "{{user}}" not in cleaned
    assert "{{char}}" not in cleaned
    assert "荒须朱音 向 用户 问起了樱花树。" in cleaned
    assert any("模板占位符" in w for w in warns)


