"""双 Agent 核心编排引擎（TurnOrchestrator）：Turn 状态机、单卡锁、Abort、双模式重生成、Rewind 与 Rescan。"""

from __future__ import annotations

import asyncio
import inspect
import logging
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, Literal

import yaml

from app.config import Settings
from app.db.models import (
    CardRecord,
    DirectorTier,
    DreamConfig,
    HeartbeatConfig,
    TriggerConfig,
    TurnRecord,
)
from app.db.repositories import Repository
from app.engine.back_agent import BackAgentExecutor
from app.engine.context_assembler import (
    assemble_main_context,
    extract_plain_text_from_blocks,
)
from app.engine.git_tracker import GitTracker
from app.engine.main_agent import MainAgentExecutor
from app.engine.trigger import evaluate_back_trigger, sample_next_threshold
from app.llm.registry import LLMRegistry, SlotResolutionError
from app.llm.types import ApiType
from app.llm.utils import AbortError
from app.sandbox.mcp_hub import MCPHub
from app.sandbox.script_runner import ScriptRunner
from app.sandbox.skill_loader import sync_shared_symlinks
from app.sandbox.vfs import CardVFS
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MediaWorker

logger = logging.getLogger(__name__)

# rescan_cards 扫描时跳过的特殊目录名
_IGNORED_CARD_DIR_NAMES: frozenset[str] = frozenset({"__pycache__", ".git"})


class OrchestratorError(RuntimeError):
    """编排引擎基础业务异常。"""


class CardNotFoundError(LookupError):
    """指定角色卡不存在时抛出。"""


class TurnNotFoundError(LookupError):
    """指定对话轮次不存在时抛出。"""


def _validate_card_id(card_id: str) -> str:
    """校验角色卡目录名合法性，阻断路径分隔符与目录穿越。"""
    cleaned = (card_id or "").strip()
    if not cleaned or cleaned in (".", "..") or "/" in cleaned or "\\" in cleaned or ":" in cleaned:
        raise ValueError(f"非法的角色卡标识: {card_id!r}")
    return cleaned


def _normalize_user_content(user_content: str | list[dict[str, Any]]) -> list[dict[str, Any]]:
    """将纯文本或 ContentBlocks 列表统一规范化为可落库的 JSON 块列表。"""
    if isinstance(user_content, str):
        return [{"type": "text", "text": user_content}]
    normalized: list[dict[str, Any]] = []
    for item in user_content:
        if isinstance(item, dict):
            normalized.append(dict(item))
        elif hasattr(item, "model_dump") and callable(item.model_dump):
            normalized.append(dict(item.model_dump()))
    return normalized


def _combine_usage(
    main_usage: dict[str, Any] | None,
    back_usage: dict[str, Any] | None,
) -> dict[str, Any]:
    """合并 MainAgent 与 BackAgent 的 Token 消耗统计，保留顶层汇总与分角色明细。"""
    m = dict(main_usage or {})
    b = dict(back_usage or {})
    keys = ("input", "output", "cache_read", "cache_write", "cache_write_1h", "reasoning", "total_tokens")
    combined: dict[str, Any] = {}
    for key in keys:
        combined[key] = int(m.get(key, 0) or 0) + int(b.get(key, 0) or 0)
    combined["cost"] = round(float(m.get("cost", 0.0) or 0.0) + float(b.get("cost", 0.0) or 0.0), 8)
    if m:
        combined["main"] = m
    if b:
        combined["back"] = b
    return combined


def _read_card_yaml(card_dir: Path) -> dict[str, Any]:
    """容错读取角色卡目录下的 card.yaml 静态元信息。"""
    card_yaml = card_dir / "card.yaml"
    if not card_yaml.is_file():
        return {}
    try:
        raw = card_yaml.read_bytes().decode("utf-8-sig")
        loaded = yaml.safe_load(raw)
        return loaded if isinstance(loaded, dict) else {}
    except Exception as exc:
        logger.warning("解析 %s 失败，将回退默认配置: %s", card_yaml, exc)
        return {}


def _merge_db_media_backfills(
    assembled_trace: list[dict[str, Any]],
    db_trace: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    """合并数据库本轮已被异步 MediaWorker 回填的 media_backfill 条目，防止覆盖丢失。"""
    if not db_trace:
        return assembled_trace
    existing_media_ids = {
        str(item.get("media_id"))
        for item in assembled_trace
        if isinstance(item, dict) and item.get("type") == "media_backfill" and item.get("media_id")
    }
    merged = list(assembled_trace)
    for item in db_trace:
        if isinstance(item, dict) and item.get("type") == "media_backfill":
            mid = str(item.get("media_id") or "")
            if mid and mid not in existing_media_ids:
                existing_media_ids.add(mid)
                merged.append(item)
    return merged


class TurnOrchestrator:
    """单用户多工作区双 Agent 编排核心状态机与并发控制中枢。"""

    def __init__(
        self,
        *,
        settings: Settings,
        repo: Repository,
        llm_registry: LLMRegistry,
        mcp_hub: MCPHub | None,
        media_worker: MediaWorker,
        ws_manager: WSManager,
        script_runner: ScriptRunner,
        back_agent: BackAgentExecutor | None = None,
        main_agent: MainAgentExecutor | None = None,
        on_turn_completed: Callable[[str, str], Awaitable[None]] | None = None,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.llm_registry = llm_registry
        self.mcp_hub = mcp_hub
        self.media_worker = media_worker
        self.ws_manager = ws_manager
        self.script_runner = script_runner
        self.on_turn_completed = on_turn_completed

        self.back_agent = back_agent or BackAgentExecutor(
            settings=settings,
            repo=repo,
            llm_registry=llm_registry,
            mcp_hub=mcp_hub,
            script_runner=script_runner,
            ws_manager=ws_manager,
        )
        self.main_agent = main_agent or MainAgentExecutor(
            settings=settings,
            llm_registry=llm_registry,
            mcp_hub=mcp_hub,
            media_worker=media_worker,
            script_runner=script_runner,
            ws_manager=ws_manager,
        )

        # 单卡运行时状态缓存
        self._card_locks: dict[str, asyncio.Lock] = {}
        self._card_generations: dict[str, int] = {}
        self._card_vfs_cache: dict[str, CardVFS] = {}
        self._git_trackers: dict[str, GitTracker] = {}
        self._abort_events: dict[str, asyncio.Event] = {}

    # =========================================================================
    # 单卡并发控制与运行态对象管理（供 Workers 与 REST API 复用）
    # =========================================================================

    def get_card_lock(self, card_id: str) -> asyncio.Lock:
        """获取指定角色卡的独立互斥锁（懒创建）。"""
        cid = _validate_card_id(card_id)
        lock = self._card_locks.get(cid)
        if lock is None:
            lock = asyncio.Lock()
            self._card_locks[cid] = lock
        return lock

    def get_card_generation(self, card_id: str) -> int:
        """获取指定角色卡当前的时空代际号（Rewind / full_turn 重生成递增，供影子任务防陈旧写盘）。"""
        cid = _validate_card_id(card_id)
        return self._card_generations.get(cid, 0)

    def bump_card_generation(self, card_id: str) -> int:
        """递增并返回指定角色卡的新代际号。"""
        cid = _validate_card_id(card_id)
        next_gen = self._card_generations.get(cid, 0) + 1
        self._card_generations[cid] = next_gen
        return next_gen

    def get_card_vfs(self, card_id: str) -> CardVFS:
        """获取指定角色卡的代码级路径监狱 VFS 实例。"""
        cid = _validate_card_id(card_id)
        vfs = self._card_vfs_cache.get(cid)
        if vfs is None:
            card_dir = self.settings.cards_dir / cid
            vfs = CardVFS(
                card_dir=card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                card_id=cid,
                repo=self.repo,
            )
            self._card_vfs_cache[cid] = vfs
        return vfs

    def get_git_tracker(self, card_id: str) -> GitTracker:
        """获取指定角色卡的隐式 Git 仓库追踪器。"""
        cid = _validate_card_id(card_id)
        tracker = self._git_trackers.get(cid)
        if tracker is None:
            card_dir = self.settings.cards_dir / cid
            tracker = GitTracker(card_dir)
            self._git_trackers[cid] = tracker
        return tracker

    def abort_turn(self, card_id: str) -> bool:
        """触发指定角色卡当前运行中 Turn 的中断信号，不阻塞等待单卡锁。"""
        cid = _validate_card_id(card_id)
        ev = self._abort_events.get(cid)
        if ev is None:
            return False
        ev.set()
        return True

    # =========================================================================
    # 角色卡扫描与初始化（POST /cards/rescan）
    # =========================================================================

    async def rescan_cards(self) -> list[CardRecord]:
        """扫描 CharacterCards 目录，初始化双工作区、共享 Skills 软链接、隐式 Git、数据库记录与 FTS5。"""
        self.settings.ensure_workspace_layout()
        cards_root = self.settings.cards_dir
        if not cards_root.exists():
            return []

        subdirs = sorted(
            (
                p
                for p in cards_root.iterdir()
                if p.is_dir() and not p.name.startswith(".") and p.name not in _IGNORED_CARD_DIR_NAMES
            ),
            key=lambda p: p.name,
        )

        scanned: list[CardRecord] = []
        for card_dir in subdirs:
            card_id = card_dir.name
            try:
                _validate_card_id(card_id)
            except ValueError:
                logger.warning("跳过非法目录名的角色卡目录: %s", card_id)
                continue

            async with self.get_card_lock(card_id):
                vfs = self.get_card_vfs(card_id)
                git_tracker = self.get_git_tracker(card_id)
                meta = await asyncio.to_thread(_read_card_yaml, card_dir)

                raw_name = meta.get("name")
                card_name = str(raw_name).strip() if isinstance(raw_name, str) and raw_name.strip() else card_id

                # 1. 确保双工作区骨架与 card.yaml
                await vfs.ensure_card_workspace_scaffold(card_name)

                # 2. 同步全局共享 Skills 软链接至双工作区（保留同名专属技能）
                await asyncio.to_thread(
                    sync_shared_symlinks,
                    self.settings.global_skills_dir,
                    card_dir / "BackAgentWorkSpace" / "Skills",
                )
                await asyncio.to_thread(
                    sync_shared_symlinks,
                    self.settings.global_skills_dir,
                    card_dir / "MainAgentWorkSpace" / "Skills",
                )

                # 3. 初始化隐式 Git 仓库与基线提交
                await git_tracker.ensure_repo()

                # 4. Upsert cards 表（已存在卡片保留其运行态指针与用户配置）
                existing = await self.repo.get_card(card_id)
                if existing is not None:
                    if raw_name and card_name != existing.name:
                        updated = await self.repo.update_card_fields(card_id, name=card_name)
                        record = updated or existing
                    else:
                        record = existing
                else:
                    trigger_cfg = TriggerConfig()
                    if isinstance(meta.get("trigger_config"), dict):
                        try:
                            trigger_cfg = TriggerConfig.model_validate(meta["trigger_config"])
                        except Exception as exc:
                            logger.warning("卡片 %s trigger_config 校验失败，使用默认值: %s", card_id, exc)

                    hb_cfg = HeartbeatConfig()
                    if isinstance(meta.get("heartbeat_config"), dict):
                        try:
                            hb_cfg = HeartbeatConfig.model_validate(meta["heartbeat_config"])
                        except Exception as exc:
                            logger.warning("卡片 %s heartbeat_config 校验失败，使用默认值: %s", card_id, exc)

                    dream_cfg = DreamConfig()
                    if isinstance(meta.get("dream_config"), dict):
                        try:
                            dream_cfg = DreamConfig.model_validate(meta["dream_config"])
                        except Exception as exc:
                            logger.warning("卡片 %s dream_config 校验失败，使用默认值: %s", card_id, exc)

                    default_ratio_raw = await self.repo.get_app_setting("default_compact_ratio", 0.90)
                    compact_ratio = (
                        float(default_ratio_raw)
                        if isinstance(default_ratio_raw, (int, float))
                        and 0.0 < float(default_ratio_raw) <= 1.0
                        else 0.90
                    )
                    if isinstance(meta.get("compact_ratio"), (int, float)):
                        val = float(meta["compact_ratio"])
                        if 0.0 < val <= 1.0:
                            compact_ratio = val

                    compact_max_tokens: int | None = None
                    if isinstance(meta.get("compact_max_tokens"), int) and meta["compact_max_tokens"] > 0:
                        compact_max_tokens = meta["compact_max_tokens"]

                    retain_notes = bool(meta.get("retain_director_notes", True))
                    initial_threshold = sample_next_threshold(trigger_cfg)

                    record = await self.repo.upsert_card(
                        CardRecord(
                            id=card_id,
                            name=card_name,
                            trigger_config=trigger_cfg,
                            heartbeat_config=hb_cfg,
                            dream_config=dream_cfg,
                            compact_ratio=compact_ratio,
                            compact_max_tokens=compact_max_tokens,
                            retain_director_notes=retain_notes,
                            turns_since_back=0,
                            next_back_threshold=initial_threshold,
                        )
                    )

                # 5. 全量重建该卡 FTS5 索引
                await vfs.rebuild_fts_index()
                scanned.append(record)

        return scanned

    # =========================================================================
    # 内部辅助：跨供应商切换检测与后置回调调度
    # =========================================================================

    def _build_provider_api_map(self) -> dict[str, ApiType]:
        """构建当前注册表全部供应商的 provider_id -> api_type 映射。"""
        return {p.id: p.api_type for p in self.llm_registry.list_providers()}

    async def _find_previous_main_model_id(
        self,
        card_id: str,
        *,
        before_turn_index: int | None = None,
        exclude_turn_id: str | None = None,
    ) -> str | None:
        """查找上一条已完成（且记录了主模型）轮次的 model_used_main，用于跨供应商切换检测。"""
        recent_turns = await self.repo.list_turns(
            card_id,
            before_index=before_turn_index,
            limit=20,
        )
        for turn in reversed(recent_turns):
            if exclude_turn_id is not None and turn.id == exclude_turn_id:
                continue
            if turn.status == "completed" and turn.model_used_main:
                return turn.model_used_main
        return None

    async def _check_cross_provider_switch(
        self,
        card_id: str,
        previous_model_id: str | None,
    ) -> bool:
        """检测 main 槽位是否发生跨供应商或跨协议切换；若是则标脏前缀并允许本轮免费重建。"""
        if not previous_model_id:
            return False
        try:
            resolved_main = self.llm_registry.resolve_slot(card_id, "main")
        except SlotResolutionError:
            return False
        if self.llm_registry.is_cross_provider_switch(previous_model_id, resolved_main.model):
            await self.repo.mark_prefix_dirty(card_id)
            return True
        return False

    async def _invoke_turn_completed_hook(self, card_id: str, turn_id: str) -> None:
        """在锁外安全触发 on_turn_completed 后置回调，异常仅记日志不影响前台响应。"""
        if self.on_turn_completed is None:
            return
        try:
            maybe_coro = self.on_turn_completed(card_id, turn_id)
            if inspect.isawaitable(maybe_coro):
                await maybe_coro
        except Exception as exc:
            logger.warning("执行 on_turn_completed 回调失败 (card=%s, turn=%s): %s", card_id, turn_id, exc)

    async def _ensure_card_git_ready(self, card_id: str) -> GitTracker:
        """确保角色卡隐式 Git 仓库已初始化完毕。"""
        tracker = self.get_git_tracker(card_id)
        if not (tracker.card_dir / ".git").exists():
            await tracker.ensure_repo()
        return tracker

    # =========================================================================
    # 前台用户对话 Turn 主状态机
    # =========================================================================

    async def submit_user_turn(
        self,
        card_id: str,
        user_content: str | list[dict[str, Any]],
        *,
        force_director: bool = False,
        hint: str | None = None,
    ) -> TurnRecord:
        """提交一轮用户消息并执行完整的 Trigger -> BackAgent -> Context -> MainAgent -> Git 闭环。"""
        cid = _validate_card_id(card_id)
        existing_card = await self.repo.get_card(cid)
        if existing_card is None:
            raise CardNotFoundError(f"角色卡不存在: {cid}")

        # 在拿锁前立刻刷新用户活跃时间并清零未读主动消息计数，确保后台调度及时礼让
        await self.repo.record_user_activity(cid)

        async with self.get_card_lock(cid):
            final_turn = await self._execute_user_turn_locked(
                cid,
                user_content,
                force_director=force_director,
                hint=hint,
            )

        if final_turn.status == "completed":
            await self._invoke_turn_completed_hook(cid, final_turn.id)
        return final_turn

    async def _execute_user_turn_locked(
        self,
        card_id: str,
        user_content: str | list[dict[str, Any]],
        *,
        force_director: bool = False,
        hint: str | None = None,
    ) -> TurnRecord:
        """在已持有单卡互斥锁的前提下执行完整用户回合状态机（供 submit 与 full_turn 重生成复用）。"""
        card = await self.repo.get_card(card_id)
        if card is None:
            raise CardNotFoundError(f"角色卡不存在: {card_id}")

        user_blocks = _normalize_user_content(user_content)
        user_text = extract_plain_text_from_blocks(user_blocks)

        vfs = self.get_card_vfs(card_id)
        git_tracker = await self._ensure_card_git_ready(card_id)

        # 1. 锚定 pre_turn_commit
        pre_turn_commit = await git_tracker.commit_snapshot("chore(turn): pre-turn baseline")

        # 2. 在写入本轮 running 记录前，读取历史活跃轮次与上一条已完成主模型
        previous_model_id = await self._find_previous_main_model_id(card_id)
        active_turns_before = await self.repo.list_active_turns(card_id)
        turn_index = await self.repo.get_next_turn_index(card_id)

        # 3. 预先写入 status='running' 的 TurnRecord，并注册本卡活跃 abort_event
        turn = await self.repo.create_turn(
            TurnRecord(
                card_id=card_id,
                turn_index=turn_index,
                origin="user",
                user_content=user_blocks,
                pre_turn_commit=pre_turn_commit,
                post_back_commit=pre_turn_commit,
                post_turn_commit=pre_turn_commit,
                status="running",
            )
        )

        abort_event = asyncio.Event()
        self._abort_events[card_id] = abort_event

        director_tier: DirectorTier | None = None
        director_note: str | None = None
        model_used_back: str | None = None
        back_usage: dict[str, Any] = {}
        back_tool_trace: list[dict[str, Any]] = []
        post_back_commit = pre_turn_commit

        try:
            # 4. 评估 BackAgent 强确定性触发器并持久化新计数器状态
            trigger_decision = evaluate_back_trigger(
                user_text=user_text,
                config=card.trigger_config,
                turns_since_back=card.turns_since_back,
                next_back_threshold=card.next_back_threshold,
                force_director=force_director,
            )
            updated_card = await self.repo.update_card_fields(
                card_id,
                turns_since_back=trigger_decision.next_turns_since_back,
                next_back_threshold=trigger_decision.next_back_threshold,
            )
            if updated_card is not None:
                card = updated_card

            # 5. 若命中触发条件，唤醒 BackAgent 执行幕后导演决策与可选工作区解封
            if trigger_decision.should_trigger:
                decision = await self.back_agent.run_director_turn(
                    card,
                    vfs,
                    user_text,
                    active_turns_before,
                    trigger_reason=trigger_decision.reason,
                    hint=hint,
                    turn_id=turn.id,
                    abort_event=abort_event,
                )
                director_tier = decision.tier
                director_note = decision.note if (decision.tier != "PASS" and decision.note) else None
                model_used_back = decision.model_used or None
                back_usage = decision.usage
                back_tool_trace = list(decision.tool_trace)

                workspace_dirty = await git_tracker.has_changes()
                if (decision.state_changed or decision.tier == "STATE_SHIFT" or workspace_dirty) and workspace_dirty:
                    post_back_commit = await git_tracker.commit_snapshot(
                        f"feat(back): turn {turn_index} {decision.tier} 状态更新"
                    )
                    # 严格保活 Prefix Cache：仅标脏，绝不在本轮热刷前缀
                    await self.repo.mark_prefix_dirty(card_id)
                elif decision.state_changed or decision.tier == "STATE_SHIFT":
                    await self.repo.mark_prefix_dirty(card_id)

                # 先落盘导演成果与 post_back_commit，保证即使 MainAgent 中断也可 main_only 重生成
                await self.repo.update_turn(
                    turn.id,
                    director_tier=director_tier,
                    director_note=director_note,
                    post_back_commit=post_back_commit,
                    model_used_back=model_used_back,
                )

            # 重新读取最新卡片状态（反映 prefix_dirty 更新）
            latest_card = await self.repo.get_card(card_id)
            if latest_card is not None:
                card = latest_card

            # 6. 检测跨供应商切换：上游缓存本就失效，趁本次免费重建 Frozen Prefix
            force_rebuild_prefix = await self._check_cross_provider_switch(card_id, previous_model_id)
            if force_rebuild_prefix:
                refreshed = await self.repo.get_card(card_id)
                if refreshed is not None:
                    card = refreshed

            # 7. 拼装 MainAgent 上下文（排除当前 running turn 本身）
            assembled = await assemble_main_context(
                repo=self.repo,
                card=card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                current_user_blocks=user_blocks,
                director_note=director_note,
                tools=self.main_agent.build_tool_defs(),
                provider_api_map=self._build_provider_api_map(),
                max_recall_tokens=self.settings.fts_recall_max_tokens,
                force_rebuild_prefix=force_rebuild_prefix,
                exclude_turn_id=turn.id,
                media_dir=self.settings.media_dir,
            )

            base_trace: list[dict[str, Any]] = []
            if assembled.world_recall_text:
                base_trace.append(
                    {
                        "type": "world_recall_snapshot",
                        "content": assembled.world_recall_text,
                    }
                )
            base_trace.extend(back_tool_trace)

            # 8. 执行 MainAgent 流式生成（若 BackAgent 期间已收到 Abort，直接落 aborted 终态）
            if abort_event.is_set():
                post_turn_commit = await git_tracker.commit_snapshot(f"chore(turn): turn {turn_index} aborted")
                aborted_turn = await self.repo.update_turn(
                    turn.id,
                    director_tier=director_tier,
                    director_note=director_note,
                    assistant_content=[],
                    tool_trace=base_trace,
                    post_back_commit=post_back_commit,
                    post_turn_commit=post_turn_commit,
                    status="aborted",
                    model_used_back=model_used_back,
                    usage=_combine_usage(None, back_usage),
                )
                assert aborted_turn is not None
                await self._emit_turn_completed(aborted_turn)
                return aborted_turn

            main_result = await self.main_agent.run_turn(
                card=card,
                vfs=vfs,
                context=assembled.llm_context,
                turn_id=turn.id,
                abort_event=abort_event,
            )

            # 9. 合并工具追踪（保留异步 MediaWorker 已回填记录）与用量
            combined_trace = [*base_trace, *main_result.tool_trace]
            if main_result.status == "error" and main_result.error_message:
                combined_trace.append({"type": "error", "message": main_result.error_message})

            db_turn_snapshot = await self.repo.get_turn(turn.id)
            merged_trace = _merge_db_media_backfills(
                combined_trace,
                db_turn_snapshot.tool_trace if db_turn_snapshot is not None else None,
            )
            combined_usage = _combine_usage(main_result.usage, back_usage)

            # 10. 锚定 post_turn_commit 并更新 turns 表终态
            post_turn_commit = await git_tracker.commit_snapshot(
                f"feat(turn): turn {turn_index} {main_result.status}"
            )
            final_turn = await self.repo.update_turn(
                turn.id,
                director_tier=director_tier,
                director_note=director_note,
                assistant_content=main_result.assistant_content_dicts,
                tool_trace=merged_trace,
                post_back_commit=post_back_commit,
                post_turn_commit=post_turn_commit,
                status=main_result.status,
                model_used_main=main_result.model_used or None,
                model_used_back=model_used_back,
                usage=combined_usage,
            )
            assert final_turn is not None

            # 11. 落库并广播 turn_completed 持久化同步事件
            await self._emit_turn_completed(final_turn)
            return final_turn

        except AbortError:
            post_turn_commit = await git_tracker.commit_snapshot(f"chore(turn): turn {turn_index} aborted")
            aborted_turn = await self.repo.update_turn(
                turn.id,
                director_tier=director_tier,
                director_note=director_note,
                assistant_content=[],
                tool_trace=back_tool_trace,
                post_back_commit=post_back_commit,
                post_turn_commit=post_turn_commit,
                status="aborted",
                model_used_back=model_used_back,
                usage=_combine_usage(None, back_usage),
            )
            assert aborted_turn is not None
            await self._emit_turn_completed(aborted_turn)
            return aborted_turn

        except asyncio.CancelledError:
            post_turn_commit = await git_tracker.commit_snapshot(f"chore(turn): turn {turn_index} aborted")
            aborted_turn = await self.repo.update_turn(
                turn.id,
                director_tier=director_tier,
                director_note=director_note,
                assistant_content=[],
                tool_trace=back_tool_trace,
                post_back_commit=post_back_commit,
                post_turn_commit=post_turn_commit,
                status="aborted",
                model_used_back=model_used_back,
                usage=_combine_usage(None, back_usage),
            )
            if aborted_turn is not None:
                await self._emit_turn_completed(aborted_turn)
            raise

        except Exception as exc:
            post_turn_commit = await git_tracker.commit_snapshot(f"chore(turn): turn {turn_index} error")
            err_trace = [*back_tool_trace, {"type": "error", "message": str(exc)}]
            await self.repo.update_turn(
                turn.id,
                director_tier=director_tier,
                director_note=director_note,
                tool_trace=err_trace,
                post_back_commit=post_back_commit,
                post_turn_commit=post_turn_commit,
                status="error",
                model_used_back=model_used_back,
                usage=_combine_usage(None, back_usage),
            )
            raise

        finally:
            if self._abort_events.get(card_id) is abort_event:
                self._abort_events.pop(card_id, None)

    async def _emit_turn_completed(
        self,
        turn: TurnRecord,
        *,
        extra_payload: dict[str, Any] | None = None,
    ) -> None:
        """持久化写入并向全端广播 turn_completed 同步事件。"""
        payload: dict[str, Any] = {
            "turn_id": turn.id,
            "turn_index": turn.turn_index,
            "origin": turn.origin,
            "status": turn.status,
            "director_tier": turn.director_tier,
            "model_used_main": turn.model_used_main,
            "model_used_back": turn.model_used_back,
        }
        if extra_payload:
            payload.update(extra_payload)
        await self.ws_manager.emit_sync_event(
            self.repo,
            "turn_completed",
            payload,
            card_id=turn.card_id,
        )

    # =========================================================================
    # 主动消息 Turn（供 M3 Heartbeat 调度器调用）
    # =========================================================================

    async def run_proactive_turn(
        self,
        card_id: str,
        *,
        director_note: str,
        model_used_back: str | None = None,
        media_id: str | None = None,
        lock_held: bool = False,
    ) -> TurnRecord:
        """执行角色空闲主动问候回合，落库并递增 unread_proactive_count。

        当调用方（如 IdleScheduler）已持有单卡锁时，必须传入 lock_held=True 以避免重入死锁。
        """
        cid = _validate_card_id(card_id)
        if lock_held:
            return await self._run_proactive_turn_locked(
                cid,
                director_note=director_note,
                model_used_back=model_used_back,
                media_id=media_id,
            )

        async with self.get_card_lock(cid):
            return await self._run_proactive_turn_locked(
                cid,
                director_note=director_note,
                model_used_back=model_used_back,
                media_id=media_id,
            )

    async def _run_proactive_turn_locked(
        self,
        card_id: str,
        *,
        director_note: str,
        model_used_back: str | None = None,
        media_id: str | None = None,
    ) -> TurnRecord:
        """在单卡锁保护下执行主动消息生成与三点 Git 锚定。"""
        card = await self.repo.get_card(card_id)
        if card is None:
            raise CardNotFoundError(f"角色卡不存在: {card_id}")

        vfs = self.get_card_vfs(card_id)
        git_tracker = await self._ensure_card_git_ready(card_id)
        pre_turn_commit = await git_tracker.commit_snapshot("chore(proactive): pre-turn baseline")

        previous_model_id = await self._find_previous_main_model_id(card_id)
        turn_index = await self.repo.get_next_turn_index(card_id)

        # 主动消息无真实用户发言，user_content 置空列表供前端区分展示
        proactive_user_blocks: list[dict[str, Any]] = []
        turn = await self.repo.create_turn(
            TurnRecord(
                card_id=card_id,
                turn_index=turn_index,
                origin="proactive",
                user_content=proactive_user_blocks,
                director_tier=None,
                director_note=director_note,
                pre_turn_commit=pre_turn_commit,
                post_back_commit=pre_turn_commit,
                post_turn_commit=pre_turn_commit,
                status="running",
                model_used_back=model_used_back,
            )
        )

        abort_event = asyncio.Event()
        self._abort_events[card_id] = abort_event

        try:
            force_rebuild_prefix = await self._check_cross_provider_switch(card_id, previous_model_id)
            if force_rebuild_prefix:
                refreshed = await self.repo.get_card(card_id)
                if refreshed is not None:
                    card = refreshed

            effective_note = director_note.strip()
            if media_id:
                img_hint = "（本次主动问候已安排一张应景配图，请自然地围绕场景打招呼，不要提及任何系统或生图流程。）"
                effective_note = f"{effective_note}\n{img_hint}" if effective_note else img_hint

            assembled = await assemble_main_context(
                repo=self.repo,
                card=card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                current_user_blocks=proactive_user_blocks,
                director_note=effective_note or "请以角色自然口吻主动向用户发起一段轻松问候。",
                tools=self.main_agent.build_tool_defs(),
                provider_api_map=self._build_provider_api_map(),
                max_recall_tokens=self.settings.fts_recall_max_tokens,
                force_rebuild_prefix=force_rebuild_prefix,
                exclude_turn_id=turn.id,
                media_dir=self.settings.media_dir,
            )

            main_result = await self.main_agent.run_turn(
                card=card,
                vfs=vfs,
                context=assembled.llm_context,
                turn_id=turn.id,
                abort_event=abort_event,
            )

            assistant_blocks = list(main_result.assistant_content_dicts)
            trace: list[dict[str, Any]] = []
            if assembled.world_recall_text:
                trace.append({"type": "world_recall_snapshot", "content": assembled.world_recall_text})
            trace.extend(main_result.tool_trace)

            if media_id:
                asset = await self.repo.get_media_asset(media_id)
                media_status = asset.status if asset is not None else "pending"
                already_referenced = any(
                    isinstance(b, dict) and b.get("type") == "media_ref" and b.get("media_id") == media_id
                    for b in assistant_blocks
                )
                if not already_referenced:
                    assistant_blocks.append(
                        {
                            "type": "media_ref",
                            "media_id": media_id,
                            "status": media_status,
                        }
                    )
                trace.append({"type": "proactive_media", "media_id": media_id, "status": media_status})

            db_turn_snapshot = await self.repo.get_turn(turn.id)
            merged_trace = _merge_db_media_backfills(
                trace,
                db_turn_snapshot.tool_trace if db_turn_snapshot is not None else None,
            )

            post_turn_commit = await git_tracker.commit_snapshot(
                f"feat(proactive): turn {turn_index} {main_result.status}"
            )
            final_turn = await self.repo.update_turn(
                turn.id,
                assistant_content=assistant_blocks,
                tool_trace=merged_trace,
                post_turn_commit=post_turn_commit,
                status=main_result.status,
                model_used_main=main_result.model_used or None,
                model_used_back=model_used_back,
                usage=main_result.usage,
            )
            assert final_turn is not None

            if final_turn.status == "completed":
                await self.repo.increment_unread_proactive(card_id)

            extra = {"media_id": media_id} if media_id else None
            await self._emit_turn_completed(final_turn, extra_payload=extra)
            return final_turn

        except Exception as exc:
            post_turn_commit = await git_tracker.commit_snapshot(f"chore(proactive): turn {turn_index} error")
            await self.repo.update_turn(
                turn.id,
                tool_trace=[{"type": "error", "message": str(exc)}],
                post_turn_commit=post_turn_commit,
                status="error",
            )
            raise

        finally:
            if self._abort_events.get(card_id) is abort_event:
                self._abort_events.pop(card_id, None)

    # =========================================================================
    # 双模式重生成（Regenerate：main_only / full_turn）
    # =========================================================================

    async def regenerate_last_turn(
        self,
        card_id: str,
        *,
        mode: Literal["main_only", "full_turn"] = "main_only",
        hint: str | None = None,
    ) -> TurnRecord:
        """按规格书 6.4 节执行最新一轮的双模式重生成。

        - main_only：回档至 post_back_commit，保留原 director_note 与 user_content，仅重跑 MainAgent；
        - full_turn：递增代际号、取消排队影子任务、回档至 pre_turn_commit、删最后轮次并重建 FTS5，
          携带原 user_content 与可选 hint 强制从 BackAgent 完整重跑。
        """
        if mode not in ("main_only", "full_turn"):
            raise ValueError(f"不支持的重生成模式: {mode!r}（仅支持 'main_only' 或 'full_turn'）")

        cid = _validate_card_id(card_id)
        card = await self.repo.get_card(cid)
        if card is None:
            raise CardNotFoundError(f"角色卡不存在: {cid}")

        await self.repo.record_user_activity(cid)

        async with self.get_card_lock(cid):
            last_turn = await self.repo.get_latest_turn(cid)
            if last_turn is None:
                raise TurnNotFoundError(f"角色卡 {cid} 尚无对话轮次，无法重生成")

            vfs = self.get_card_vfs(cid)
            git_tracker = await self._ensure_card_git_ready(cid)

            if mode == "full_turn":
                orig_user_content = list(last_turn.user_content)
                self.bump_card_generation(cid)
                await self.repo.cancel_pending_jobs(cid)
                await git_tracker.reset_hard(last_turn.pre_turn_commit)
                await self.repo.delete_turn(last_turn.id)
                await vfs.rebuild_fts_index()

                final_turn = await self._execute_user_turn_locked(
                    cid,
                    orig_user_content,
                    force_director=True,
                    hint=hint,
                )
            else:
                final_turn = await self._regenerate_main_only_locked(
                    cid,
                    last_turn=last_turn,
                    vfs=vfs,
                    git_tracker=git_tracker,
                )

        if final_turn.status == "completed":
            await self._invoke_turn_completed_hook(cid, final_turn.id)
        return final_turn

    async def _regenerate_main_only_locked(
        self,
        card_id: str,
        *,
        last_turn: TurnRecord,
        vfs: CardVFS,
        git_tracker: GitTracker,
    ) -> TurnRecord:
        """在单卡锁保护下执行 main_only 重生成：仅回滚到 post_back_commit 并重跑 MainAgent。"""
        await git_tracker.reset_hard(last_turn.post_back_commit)
        await vfs.rebuild_fts_index()

        # 先将原轮次置回 running 态
        await self.repo.update_turn(last_turn.id, status="running")

        abort_event = asyncio.Event()
        self._abort_events[card_id] = abort_event

        # 保留原有导演阶段的工具轨迹与用量
        preserved_back_trace = [
            item
            for item in last_turn.tool_trace
            if isinstance(item, dict) and item.get("agent") == "back"
        ]
        preserved_back_usage = (
            dict(last_turn.usage.get("back"))
            if isinstance(last_turn.usage.get("back"), dict)
            else None
        )

        try:
            card = await self.repo.get_card(card_id)
            if card is None:
                raise CardNotFoundError(f"角色卡不存在: {card_id}")

            previous_model_id = await self._find_previous_main_model_id(
                card_id,
                before_turn_index=last_turn.turn_index,
                exclude_turn_id=last_turn.id,
            )
            force_rebuild_prefix = await self._check_cross_provider_switch(card_id, previous_model_id)
            if force_rebuild_prefix:
                refreshed = await self.repo.get_card(card_id)
                if refreshed is not None:
                    card = refreshed

            assembled = await assemble_main_context(
                repo=self.repo,
                card=card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                current_user_blocks=last_turn.user_content,
                director_note=last_turn.director_note,
                tools=self.main_agent.build_tool_defs(),
                provider_api_map=self._build_provider_api_map(),
                max_recall_tokens=self.settings.fts_recall_max_tokens,
                force_rebuild_prefix=force_rebuild_prefix,
                exclude_turn_id=last_turn.id,
                media_dir=self.settings.media_dir,
            )

            main_result = await self.main_agent.run_turn(
                card=card,
                vfs=vfs,
                context=assembled.llm_context,
                turn_id=last_turn.id,
                abort_event=abort_event,
            )

            trace: list[dict[str, Any]] = []
            if assembled.world_recall_text:
                trace.append({"type": "world_recall_snapshot", "content": assembled.world_recall_text})
            trace.extend(preserved_back_trace)
            trace.extend(main_result.tool_trace)
            if main_result.status == "error" and main_result.error_message:
                trace.append({"type": "error", "message": main_result.error_message})

            db_turn_snapshot = await self.repo.get_turn(last_turn.id)
            merged_trace = _merge_db_media_backfills(
                trace,
                db_turn_snapshot.tool_trace if db_turn_snapshot is not None else None,
            )

            post_turn_commit = await git_tracker.commit_snapshot(
                f"feat(regen): turn {last_turn.turn_index} main_only {main_result.status}"
            )
            updated_turn = await self.repo.update_turn(
                last_turn.id,
                assistant_content=main_result.assistant_content_dicts,
                tool_trace=merged_trace,
                post_turn_commit=post_turn_commit,
                status=main_result.status,
                model_used_main=main_result.model_used or None,
                usage=_combine_usage(main_result.usage, preserved_back_usage),
            )
            assert updated_turn is not None

            await self._emit_turn_completed(
                updated_turn,
                extra_payload={"regenerated": True, "mode": "main_only"},
            )
            return updated_turn

        except Exception as exc:
            post_turn_commit = await git_tracker.commit_snapshot(
                f"chore(regen): turn {last_turn.turn_index} error"
            )
            await self.repo.update_turn(
                last_turn.id,
                tool_trace=[*preserved_back_trace, {"type": "error", "message": str(exc)}],
                post_turn_commit=post_turn_commit,
                status="error",
            )
            raise

        finally:
            if self._abort_events.get(card_id) is abort_event:
                self._abort_events.pop(card_id, None)

    # =========================================================================
    # 时空回退（Rewind 到第 K 轮，支持 K = 0 回到初始空对话状态）
    # =========================================================================

    async def rewind_to_turn(self, card_id: str, target_turn_index: int) -> dict[str, Any]:
        """原子回退指定角色卡的磁盘工作区、SQLite 轮次/压缩、FTS5 索引与排队任务到第 K 轮。"""
        cid = _validate_card_id(card_id)
        if target_turn_index < 0:
            raise ValueError(f"目标回退轮次不能为负数: {target_turn_index}")

        card = await self.repo.get_card(cid)
        if card is None:
            raise CardNotFoundError(f"角色卡不存在: {cid}")

        async with self.get_card_lock(cid):
            vfs = self.get_card_vfs(cid)
            git_tracker = await self._ensure_card_git_ready(cid)

            if target_turn_index == 0:
                first_turn = await self.repo.get_turn_by_index(cid, 1)
                if first_turn is None:
                    # 兼容非 1 起始序号的极端情况
                    existing_turns = await self.repo.list_turns(cid, limit=10000)
                    first_turn = existing_turns[0] if existing_turns else None
                target_commit = (
                    first_turn.pre_turn_commit
                    if first_turn is not None
                    else await git_tracker.head_commit()
                )
            else:
                target_turn = await self.repo.get_turn_by_index(cid, target_turn_index)
                if target_turn is None:
                    raise TurnNotFoundError(f"角色卡 {cid} 不存在第 {target_turn_index} 轮记录")
                target_commit = target_turn.post_turn_commit

            # 1. 递增代际号并取消所有排队中的影子/心跳任务，防止旧世界线写盘污染
            generation = self.bump_card_generation(cid)
            cancelled_jobs = await self.repo.cancel_pending_jobs(cid)

            # 2. 隐式 Git 原子硬回档并清理未跟踪文件
            commit_sha = await git_tracker.reset_hard(target_commit)

            # 3. 原子清理后续轮次、失效压缩摘要并置 prefix_dirty = 1
            deleted_turns = await self.repo.rewind_turns_and_compactions(cid, target_turn_index)
            await self.repo.mark_prefix_dirty(cid)

            # 4. 全量重建该卡 FTS5 索引与回档后的磁盘文件保持严格一致
            reindexed_docs = await vfs.rebuild_fts_index()

            # 5. 落库并向全端广播 rewound 持久化同步事件
            sync_event = await self.ws_manager.emit_sync_event(
                self.repo,
                "rewound",
                {
                    "card_id": cid,
                    "target_turn_index": target_turn_index,
                    "deleted_turns": deleted_turns,
                    "cancelled_jobs": cancelled_jobs,
                    "commit_sha": commit_sha,
                    "generation": generation,
                },
                card_id=cid,
            )

            return {
                "card_id": cid,
                "target_turn_index": target_turn_index,
                "deleted_turns": deleted_turns,
                "cancelled_jobs": cancelled_jobs,
                "reindexed_docs": reindexed_docs,
                "commit_sha": commit_sha,
                "generation": generation,
                "seq_id": sync_event.seq_id,
            }
