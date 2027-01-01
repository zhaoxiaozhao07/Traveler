"""双 Agent 核心编排引擎（TurnOrchestrator）：Turn 状态机、单卡锁、Abort、双模式重生成、Rewind 与 Rescan。"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
import shutil
import stat
from collections.abc import Awaitable, Callable, Sequence
from contextlib import nullcontext
from pathlib import Path
from typing import Any, Literal

import yaml

from app.config import Settings
from app.db.models import (
    CardRecord,
    DirectorTier,
    JobType,
    SlotName,
    TurnRecord,
    card_settings_from_yaml,
    has_effective_reference_image,
    parse_optional_bool,
)
from app.db.repositories import Repository
from app.engine.back_agent import BackAgentExecutor, save_director_ledger
from app.engine.context_assembler import (
    CONTINUE_SCENE_INTERNAL_PROMPT,
    assemble_main_context,
    build_image_gen_directive_text,
    detect_narrative_image_promise,
    detect_user_image_request,
    ensure_frozen_system_prompt,
    extract_plain_text_from_blocks,
    select_preferred_image_tool,
)
from app.engine.git_tracker import GitTracker
from app.engine.main_agent import MainAgentExecutor
from app.engine.trigger import evaluate_back_trigger, sample_next_threshold
from app.llm.registry import LLMRegistry, SlotResolutionError
from app.llm.types import ApiType, LLMContext, StreamOptions, TextBlock, UserMessage
from app.llm.utils import AbortError, parse_json_with_repair
from app.narrative import RoleSnapshot, prose_error, role_fields
from app.sandbox.image_schema import (
    detect_image_input_params,
    ensure_required_negative_prompt,
    strip_managed_reference_image_params,
)
from app.sandbox.mcp_hub import MCPExposedTool, MCPHub
from app.sandbox.script_runner import ScriptRunner
from app.sandbox.skill_loader import sync_shared_symlinks
from app.sandbox.vfs import AgentRole, CardVFS
from app.state.ownership import holders, pending_offers, still_pending
from app.state.schema import (
    STATE_CURRENT_REL_PATH,
    StateCurrent,
    StateSchema,
    filter_state_for_view,
    format_state_for_prompt,
    get_present_characters,
    load_card_state_current,
    load_card_state_schema,
    save_card_state_current,
    validate_role_bindings,
)
from app.state.state_agent import StateAgentExecutor
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MediaWorker, resolve_card_image_cooldown_policy
from app.workers.memory_extractor import MemoryExtractor

logger = logging.getLogger(__name__)

# rescan_cards 扫描时跳过的特殊目录名
_IGNORED_CARD_DIR_NAMES: frozenset[str] = frozenset({"__pycache__", ".git"})
# Rewind 与 full_turn 重生成时仅取消以下任务，严禁取消 dream 定时做梦任务
_REWIND_CANCEL_JOB_TYPES: list[JobType] = ["memory_extract", "compact", "heartbeat"]
# main_only 重生成时取消关联影子任务
_MAIN_ONLY_CANCEL_JOB_TYPES: list[JobType] = ["memory_extract", "compact"]
# 单卡互斥租约锁默认获取超时时间（秒）
DEFAULT_CARD_LOCK_TIMEOUT_SECONDS = 90.0
# 单轮最多保留的重生成候选版本数量（Swipe < 1 / N >）
MAX_TURN_VARIANTS = 10


class OrchestratorError(RuntimeError):
    """编排引擎基础业务异常。"""


class CardNotFoundError(LookupError):
    """指定角色卡不存在时抛出。"""


class TurnNotFoundError(LookupError):
    """指定对话轮次不存在时抛出。"""


class CardLockTimeoutError(TimeoutError):
    """等待单卡互斥租约锁超时时抛出（Fail-Closed）。"""


class CardLeaseLock:
    """带获取超时的 Fail-Closed 单卡互斥异步租约锁封装（兼容 asyncio.Lock 上下文用法）。"""

    def __init__(self, card_id: str, timeout: float = DEFAULT_CARD_LOCK_TIMEOUT_SECONDS) -> None:
        self.card_id = card_id
        self.timeout = max(0.01, float(timeout))
        self._lock = asyncio.Lock()

    def locked(self) -> bool:
        """返回当前锁是否已被持有。"""
        return self._lock.locked()

    async def acquire(self, timeout: float | None = None) -> bool:
        """在超时窗口内尝试获取互斥锁，超时即 Fail-Closed 抛出 CardLockTimeoutError。"""
        effective_timeout = self.timeout if timeout is None else max(0.01, float(timeout))
        try:
            await asyncio.wait_for(self._lock.acquire(), timeout=effective_timeout)
            return True
        except TimeoutError as exc:
            raise CardLockTimeoutError(
                f"获取角色卡 {self.card_id} 单卡互斥锁超时（>{effective_timeout:.1f}s），拒绝并发进入"
            ) from exc

    def release(self) -> None:
        """释放单卡互斥锁。"""
        self._lock.release()

    async def __aenter__(self) -> CardLeaseLock:
        await self.acquire()
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        _ = (exc_type, exc, tb)
        self.release()


def _validate_card_id(card_id: str) -> str:
    """校验角色卡目录名合法性，阻断路径分隔符与目录穿越。"""
    cleaned = (card_id or "").strip()
    if not cleaned or cleaned in (".", "..") or "/" in cleaned or "\\" in cleaned or ":" in cleaned:
        raise ValueError(f"非法的角色卡标识: {card_id!r}")
    return cleaned


def _normalize_user_content(
    user_content: str | list[dict[str, Any]],
    *,
    continue_scene: bool = False,
) -> list[dict[str, Any]]:
    """将纯文本或 ContentBlocks 列表统一规范化为可落库的 JSON 块列表；免输入续写时归一化为空列表。"""
    if isinstance(user_content, str):
        if continue_scene and not user_content.strip():
            return []
        return [{"type": "text", "text": user_content}]
    normalized: list[dict[str, Any]] = []
    for item in user_content:
        if isinstance(item, dict):
            normalized.append(dict(item))
        elif hasattr(item, "model_dump") and callable(item.model_dump):
            normalized.append(dict(item.model_dump()))
    if continue_scene:
        has_non_empty = any(
            (b.get("type") == "text" and str(b.get("text", "")).strip())
            or b.get("type") in ("image", "media_ref")
            for b in normalized
        )
        if not has_non_empty:
            return []
    return normalized


def _extract_turn_variant_snapshot(turn: TurnRecord) -> dict[str, Any]:
    """提取已完成对话轮次的完整可回溯版本快照（含回复块、导演决策、Git 快照 SHA 与状态补丁）。"""
    return {
        "assistant_content": [dict(b) for b in (turn.assistant_content or []) if isinstance(b, dict)],
        "director_tier": turn.director_tier,
        "director_note": turn.director_note,
        "tool_trace": [dict(t) for t in (turn.tool_trace or []) if isinstance(t, dict)],
        "pre_turn_commit": turn.pre_turn_commit,
        "post_back_commit": turn.post_back_commit,
        "post_turn_commit": turn.post_turn_commit,
        "status": turn.status,
        "model_used_main": turn.model_used_main,
        "api_type_used_main": turn.api_type_used_main,
        "model_used_back": turn.model_used_back,
        "usage": dict(turn.usage or {}),
        "state_patches": [dict(p) for p in (turn.state_patches or []) if isinstance(p, dict)],
        "role_snapshot": turn.role_snapshot.model_dump() if turn.role_snapshot is not None else None,
        "created_at": turn.created_at,
    }


def _prepare_inherited_variants(turn: TurnRecord) -> list[dict[str, Any]]:
    """重生成前收集历史候选版本列表：首次对已完成轮次重生成时将原回复固化为第 1 版。"""
    has_text = bool(extract_plain_text_from_blocks(turn.assistant_content or []).strip())
    if turn.variants:
        copied = [dict(v) for v in turn.variants if isinstance(v, dict)]
        if (
            turn.status == "completed"
            and has_text
            and 0 <= turn.active_variant_index < len(copied)
        ):
            copied[turn.active_variant_index] = _extract_turn_variant_snapshot(turn)
        return copied[-MAX_TURN_VARIANTS:]
    if turn.status == "completed" and has_text:
        return [_extract_turn_variant_snapshot(turn)]
    return []


def _combine_usage(
    main_usage: dict[str, Any] | None,
    back_usage: dict[str, Any] | None,
    state_usage: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """合并 MainAgent、BackAgent 与 StateAgent 的 Token 消耗统计，保留顶层汇总与分角色明细。"""
    m = dict(main_usage or {})
    b = dict(back_usage or {})
    s = dict(state_usage or {})
    keys = ("input", "output", "cache_read", "cache_write", "cache_write_1h", "reasoning", "total_tokens")
    combined: dict[str, Any] = {}
    for key in keys:
        combined[key] = (
            int(m.get(key, 0) or 0)
            + int(b.get(key, 0) or 0)
            + int(s.get(key, 0) or 0)
        )
    combined["cost"] = round(
        float(m.get("cost", 0.0) or 0.0)
        + float(b.get("cost", 0.0) or 0.0)
        + float(s.get("cost", 0.0) or 0.0),
        8,
    )
    if m:
        combined["main"] = m
    if b:
        combined["back"] = b
    if s:
        combined["state"] = s
    return combined


def _remove_tree_safe_sync(target_dir: Path, *, global_skills_dir: Path | None = None) -> bool:
    """安全删除目录树：先剥离指向全局共享技能的软链接/联接，并兼容 Windows .git 只读文件删除。"""
    if not target_dir.exists():
        return False
    resolved_global = global_skills_dir.resolve() if global_skills_dir is not None else None

    # 优先移除双工作区 Skills 下的软链接/目录联接，绝对保护全局共享技能目录
    if resolved_global is not None:
        for ws_name in ("BackAgentWorkSpace", "MainAgentWorkSpace"):
            skills_dir = target_dir / ws_name / "Skills"
            if skills_dir.is_dir():
                for child in list(skills_dir.iterdir()):
                    is_junc = callable(getattr(child, "is_junction", None)) and child.is_junction()
                    if child.is_symlink() or is_junc:
                        try:
                            if is_junc and not child.is_symlink():
                                child.rmdir()
                            else:
                                child.unlink()
                        except OSError:
                            pass

    def _handle_remove_readonly(func: Any, path: str, _exc: Any) -> None:
        try:
            os.chmod(path, stat.S_IWRITE)
            func(path)
        except OSError:
            pass

    shutil.rmtree(target_dir, onexc=_handle_remove_readonly)
    return True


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
    """合并数据库本轮已被异步 MediaWorker 写入的 media_backfill 与 media_error 条目，防止覆盖丢失。"""
    if not db_trace:
        return assembled_trace
    preserved_types = ("media_backfill", "media_error")
    existing_keys = {
        (str(item.get("type")), str(item.get("media_id")))
        for item in assembled_trace
        if isinstance(item, dict)
        and item.get("type") in preserved_types
        and item.get("media_id")
    }
    merged = list(assembled_trace)
    for item in db_trace:
        if isinstance(item, dict) and item.get("type") in preserved_types:
            mid = str(item.get("media_id") or "")
            key = (str(item.get("type")), mid)
            if mid and key not in existing_keys:
                existing_keys.add(key)
                merged.append(item)
    return merged


def _merge_db_media_ref_statuses(
    assistant_content: list[dict[str, Any]],
    db_assistant_content: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    """若异步 MediaWorker 已在数据库中将 media_ref 推进为 ready/failed，保留其终态防被覆盖回 pending。"""
    if not db_assistant_content:
        return assistant_content
    terminal_by_id: dict[str, dict[str, Any]] = {}
    for item in db_assistant_content:
        if (
            isinstance(item, dict)
            and item.get("type") == "media_ref"
            and item.get("media_id")
            and item.get("status") in ("ready", "failed")
        ):
            terminal_by_id[str(item["media_id"])] = item
    if not terminal_by_id:
        return assistant_content

    merged: list[dict[str, Any]] = []
    for item in assistant_content:
        if (
            isinstance(item, dict)
            and item.get("type") == "media_ref"
            and str(item.get("media_id") or "") in terminal_by_id
            and item.get("status") == "pending"
        ):
            updated = dict(item)
            updated["status"] = terminal_by_id[str(item["media_id"])]["status"]
            merged.append(updated)
        else:
            merged.append(item)
    return merged


def _format_state_degraded_message(error: str | None) -> str:
    """将状态师内部降级错误码转换为面向用户的中文简短说明。"""
    code = (error or "").strip()
    if code == "timeout":
        return "状态师结算超时，未更新本轮状态"
    if code == "invalid_json_output":
        return "状态师输出格式解析失败，未更新本轮状态"
    if code:
        return f"状态师结算异常（{code[:80]}），未更新本轮状态"
    return "状态师结算异常，未更新本轮状态"


def _extract_preserved_agent_usage(
    usage: dict[str, Any] | None,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """从已有轮次 usage 字典中提取保留的 main 与 back 用量明细。"""
    if not isinstance(usage, dict) or not usage:
        return None, None
    main_u = dict(usage["main"]) if isinstance(usage.get("main"), dict) else None
    back_u = dict(usage["back"]) if isinstance(usage.get("back"), dict) else None
    if main_u is None and back_u is None and not isinstance(usage.get("state"), dict):
        # 兼容未分角色嵌套（如早期无状态结算的 proactive 轮次）的顶层主模型用量
        main_u = {k: v for k, v in usage.items() if k not in ("main", "back", "state")}
    return main_u, back_u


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
        state_agent: StateAgentExecutor | None = None,
        on_turn_completed: Callable[[str, str], Awaitable[None]] | None = None,
        on_card_rewound: Callable[[str], Awaitable[None]] | None = None,
        card_lock_timeout: float | None = None,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.llm_registry = llm_registry
        self.mcp_hub = mcp_hub
        self.media_worker = media_worker
        self.ws_manager = ws_manager
        self.script_runner = script_runner
        self.on_turn_completed = on_turn_completed
        self.on_card_rewound = on_card_rewound
        self._card_lock_timeout = (
            float(card_lock_timeout)
            if card_lock_timeout is not None
            else float(getattr(settings, "card_lock_timeout_seconds", DEFAULT_CARD_LOCK_TIMEOUT_SECONDS))
        )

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
        self.state_agent = state_agent or StateAgentExecutor(
            llm_registry=llm_registry,
            timeout_seconds=float(getattr(settings, "state_agent_timeout_seconds", 120.0)),
        )

        # 单卡运行时状态缓存
        self._card_locks: dict[str, CardLeaseLock] = {}
        self._card_generations: dict[str, int] = {}
        self._card_vfs_cache: dict[str, CardVFS] = {}
        self._git_trackers: dict[str, GitTracker] = {}
        self._abort_events: dict[str, asyncio.Event] = {}
        self._active_stage_tasks: dict[str, asyncio.Task[Any]] = {}
        self._active_turn_tasks: dict[str, asyncio.Task[Any]] = {}
        self._fallback_media_tasks: dict[str, set[asyncio.Task[None]]] = {}

        # 自动向 MediaWorker 绑定单卡锁提供器，确保异步回写 turns.assistant_content 互斥安全
        lock_binder = getattr(self.media_worker, "set_card_lock_provider", None)
        if callable(lock_binder):
            lock_binder(self.get_card_lock)

    # =========================================================================
    # 单卡并发控制与运行态对象管理（供 Workers 与 REST API 复用）
    # =========================================================================

    def get_card_lock(self, card_id: str) -> CardLeaseLock:
        """获取指定角色卡的 Fail-Closed 超时互斥租约锁（懒创建）。"""
        cid = _validate_card_id(card_id)
        lock = self._card_locks.get(cid)
        if lock is None:
            lock = CardLeaseLock(cid, timeout=self._card_lock_timeout)
            self._card_locks[cid] = lock
        return lock

    def get_card_generation(self, card_id: str) -> int:
        """获取指定角色卡当前的时空代际号（Rewind / 重生成递增，供影子任务防陈旧写盘）。"""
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
        """触发指定角色卡当前运行中 Turn 的中断信号并主动取消阻塞阶段任务，不等待单卡锁。"""
        cid = _validate_card_id(card_id)
        ev = self._abort_events.get(cid)
        stage_task = self._active_stage_tasks.get(cid)
        triggered = False
        if ev is not None:
            ev.set()
            triggered = True
        if stage_task is not None and not stage_task.done():
            stage_task.cancel()
            triggered = True
        return triggered

    async def _run_tracked_stage(
        self,
        card_id: str,
        abort_event: asyncio.Event,
        coro: Awaitable[Any],
    ) -> Any:
        """在可取消子任务中运行单卡推理/工具阶段，使 abort_turn 能即时打断阻塞调用。"""
        stage_task: asyncio.Task[Any] = asyncio.create_task(coro, name=f"turn-stage-{card_id}")  # type: ignore[arg-type]
        self._active_stage_tasks[card_id] = stage_task
        try:
            return await stage_task
        except asyncio.CancelledError:
            if not stage_task.done():
                stage_task.cancel()
                await asyncio.gather(stage_task, return_exceptions=True)
            # 若仅因 abort_turn 取消了内部阶段任务（外层任务自身未被取消），转换为 AbortError 走优雅落库
            current = asyncio.current_task()
            outer_cancelling = current is not None and current.cancelling() > 0
            if abort_event.is_set() and not outer_cancelling:
                raise AbortError("生成已被用户中断") from None
            raise
        finally:
            if self._active_stage_tasks.get(card_id) is stage_task:
                self._active_stage_tasks.pop(card_id, None)

    async def drain_active_turns(self, timeout: float = 10.0) -> int:
        """服务停机排空：等待所有活跃对话轮次自然结束，超时后触发中断并等待安全落库。"""
        current = asyncio.current_task()
        active_items = [
            (cid, task)
            for cid, task in list(self._active_turn_tasks.items())
            if not task.done() and task is not current
        ]
        if not active_items:
            return 0

        tasks = [task for _, task in active_items]
        done, pending = await asyncio.wait(tasks, timeout=max(0.05, float(timeout)))
        _ = done
        if pending:
            logger.warning("停机排空等待 %.1fs 后仍有 %d 个活跃回合，触发中断收口", timeout, len(pending))
            for cid, task in active_items:
                if task in pending:
                    self.abort_turn(cid)
            grace = min(2.0, max(0.2, float(timeout) * 0.25))
            _, still_pending = await asyncio.wait(pending, timeout=grace)
            for task in still_pending:
                task.cancel()
            if still_pending:
                await asyncio.gather(*still_pending, return_exceptions=True)
        return len(active_items)

    def has_main_image_tools(self) -> bool:
        """判断当前 MCPHub 是否已向 MainAgent 暴露至少一个异步生图工具。"""
        if self.mcp_hub is None:
            return False
        try:
            return any(
                bool(getattr(tool, "is_image_tool", False))
                for tool in self.mcp_hub.list_tools_for_agent("main")
            )
        except Exception:
            return False

    def _list_online_main_image_tools(self) -> list[MCPExposedTool]:
        """获取当前实时在线且暴露给 MainAgent 的生图 MCP 工具列表。"""
        if self.mcp_hub is None:
            return []
        try:
            return [
                tool
                for tool in self.mcp_hub.list_tools_for_agent("main")
                if bool(getattr(tool, "is_image_tool", False))
            ]
        except Exception:
            return []

    async def _prepare_turn_image_gen(
        self,
        card: CardRecord,
        *,
        user_text: str = "",
    ) -> tuple[list[MCPExposedTool], bool, str]:
        """在主对话装配前准备本轮生图可用性：必要时短超时唤醒待机服务、校验冷却并生成尾部指令。"""
        img_cfg = card.image_gen_config
        if img_cfg.mode == "off" or self.mcp_hub is None:
            return [], False, ""

        user_requested_image = detect_user_image_request(user_text)
        if img_cfg.mode == "every_turn" or user_requested_image:
            probe_fn = getattr(self.mcp_hub, "probe_standby_image_servers_if_stale", None)
            if callable(probe_fn):
                try:
                    await probe_fn(min_gap_seconds=15.0, wait_timeout=1.2)
                except Exception as exc:
                    logger.debug("对话前快速探测待机生图 MCP 异常（忽略继续纯文对话）: %s", exc)

        online_tools = self._list_online_main_image_tools()
        if not online_tools:
            return [], False, ""

        bypass_cd, override_turns = resolve_card_image_cooldown_policy(img_cfg)
        cooldown_allowed = True
        # 玩家当轮显式点名求图时自动豁免轮次冷却
        if not bypass_cd and not user_requested_image:
            check_fn = getattr(self.media_worker, "check_cooldown", None)
            if callable(check_fn):
                try:
                    if inspect.signature(check_fn).parameters.get("override_min_turns") is not None:
                        cooldown_allowed, _ = await check_fn(
                            card.id,
                            override_min_turns=override_turns,
                        )
                    else:
                        cooldown_allowed, _ = await check_fn(card.id)
                except Exception:
                    cooldown_allowed = True

        directive = build_image_gen_directive_text(
            config=img_cfg,
            available_image_tools=online_tools,
            cooldown_allowed=cooldown_allowed,
            avatar_media_id=card.avatar_media_id,
            user_requested_image=user_requested_image,
        )
        return online_tools, cooldown_allowed, directive

    async def _cancel_fallback_image_tasks(self, card_id: str) -> None:
        """取消指定角色卡尚未完成的后台补图兜底协程。"""
        bucket = self._fallback_media_tasks.pop(card_id, None)
        if not bucket:
            return
        tasks = list(bucket)
        for t in tasks:
            if not t.done():
                t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    @staticmethod
    def _pick_image_prompt_field(input_schema: dict[str, Any]) -> tuple[str, list[str]]:
        """解析生图 MCP 工具的输入 Schema，返回 (主提示词字段名, 其他必填字段列表)。"""
        props = input_schema.get("properties") if isinstance(input_schema, dict) else None
        props_dict = props if isinstance(props, dict) else {}
        required_raw = input_schema.get("required") if isinstance(input_schema, dict) else None
        required = [str(k) for k in required_raw] if isinstance(required_raw, list) else []

        prompt_field = "prompt"
        for candidate in ("prompt", "image_prompt", "description", "caption", "text"):
            if candidate in props_dict:
                prompt_field = candidate
                break
        else:
            for key, meta in props_dict.items():
                if isinstance(meta, dict) and meta.get("type") == "string":
                    prompt_field = str(key)
                    break

        other_required = [k for k in required if k != prompt_field]
        return prompt_field, other_required

    @staticmethod
    def _clean_extracted_prompt_text(raw_text: str) -> str:
        """清洗补图提炼模型输出，剥离 Markdown 代码块围栏与多余包裹引号。"""
        cleaned = (raw_text or "").strip()
        if cleaned.startswith("```"):
            lines = cleaned.splitlines()
            if len(lines) >= 2 and lines[-1].strip().startswith("```"):
                cleaned = "\n".join(lines[1:-1]).strip()
            else:
                cleaned = cleaned.lstrip("`").strip()
        return cleaned.strip().strip("\"'`").strip()

    @staticmethod
    def _format_fallback_recent_context(recent_turns: Sequence[TurnRecord] | None) -> str:
        """抽取最近 2 轮已完成对话的简明前情片段，为补图模型提供连贯场景过渡上下文。"""
        if not recent_turns:
            return ""
        completed = [t for t in recent_turns if t.status == "completed"][-2:]
        if not completed:
            return ""
        blocks: list[str] = []
        for t in completed:
            u_txt = extract_plain_text_from_blocks(t.user_content).strip()
            a_txt = extract_plain_text_from_blocks(t.assistant_content).strip()
            parts: list[str] = []
            if u_txt:
                parts.append(f"玩家：{u_txt[:260]}")
            if a_txt:
                parts.append(f"剧情：{a_txt[:360]}")
            if parts:
                blocks.append(f"[第 {t.turn_index} 轮]\n" + "\n".join(parts))
        return "\n\n".join(blocks)

    async def _build_fallback_image_arguments(
        self,
        *,
        card: CardRecord,
        vfs: CardVFS,
        assistant_text: str,
        target_tool: MCPExposedTool,
        user_text: str = "",
        director_note: str | None = None,
        state_schema: StateSchema | None = None,
        state_current: StateCurrent | None = None,
        recent_turns: Sequence[TurnRecord] | None = None,
    ) -> tuple[dict[str, Any], str] | None:
        """调用独立视觉导演模型结合完整剧情上下文提炼生图 MCP 入参；所有模型槽位不可用时返回 None（严禁直发原文）。"""
        ref_active = has_effective_reference_image(
            card.image_gen_config,
            avatar_media_id=card.avatar_media_id,
        )
        tool_uses_managed_ref = ref_active and bool(
            detect_image_input_params(target_tool.input_schema)
            or (card.image_gen_config.reference_image_param or "").strip()
        )
        effective_schema = (
            strip_managed_reference_image_params(
                target_tool.input_schema,
                explicit_param=card.image_gen_config.reference_image_param,
            )
            if tool_uses_managed_ref
            else target_tool.input_schema
        )

        prompt_field, other_required = self._pick_image_prompt_field(effective_schema)
        non_neg_other_required = [
            k for k in other_required if k.strip().lower() != "negative_prompt"
        ]
        style_prompt = (card.image_gen_config.style_prompt or "").strip()
        scene_excerpt = assistant_text.strip()
        if len(scene_excerpt) > 2400:
            scene_excerpt = f"{scene_excerpt[:900].rstrip()}\n...\n{scene_excerpt[-1450:].lstrip()}"

        # 1. 收集完整角色外貌档案（最多 3000 字）与角色人称契约/玩家外貌简述
        identity_excerpt = ""
        try:
            raw_identity = (await vfs.read_file(AgentRole.MAIN, "IDENTITY.md")).strip()
            if len(raw_identity) > 3000:
                identity_excerpt = (
                    f"{raw_identity[:2300].rstrip()}\n...\n{raw_identity[-650:].lstrip()}"
                )
            else:
                identity_excerpt = raw_identity
        except Exception:
            pass

        player_brief = ""
        try:
            raw_yaml = await vfs.read_file(AgentRole.ADMIN, "card.yaml")
            meta = yaml.safe_load(raw_yaml)
            if isinstance(meta, dict):
                player_brief = str(meta.get("player_brief") or "").strip()[:300]
        except Exception:
            pass

        # 组装角色人称对应说明，防止第一/第二人称“我/你”人物画反
        contract = card.role_contract
        cast_names = [c.name for c in contract.cast if c.name]
        player_name = contract.player.name or "玩家"
        narrative_mode = contract.narrative.mode
        perspective_desc = (
            f"叙事模式：{narrative_mode}；主角/登场角色：{'、'.join(cast_names) or card.name}；"
            f"玩家称谓：{player_name}（<user_input> 中的“我”通常指玩家“{player_name}”，"
            f"角色回复中的“你”通常指玩家“{player_name}”）。"
        )
        if player_brief:
            perspective_desc += f"\n玩家外貌/身份简述：{player_brief}"

        # 2. 注入本轮最新客观状态快照（地点、时间、在场人物、当前着装与姿势状态）
        eff_schema = state_schema
        eff_current = state_current
        if eff_schema is None or eff_current is None:
            try:
                loaded_schema = await asyncio.to_thread(load_card_state_schema, vfs.card_dir)
                if loaded_schema is not None:
                    loaded_current = await asyncio.to_thread(
                        load_card_state_current, vfs.card_dir, loaded_schema
                    )
                    eff_schema = loaded_schema
                    eff_current = loaded_current
            except Exception:
                pass

        state_summary = ""
        if eff_schema is not None and eff_current is not None:
            try:
                state_summary = format_state_for_prompt(
                    eff_schema,
                    eff_current,
                    include_hidden=False,
                    main_only=True,
                    include_recent_patches=False,
                ).strip()[:1200]
            except Exception as exc:
                logger.warning(
                    "后台补图格式化角色状态快照失败 (card=%s): %s",
                    card.id,
                    exc,
                )

        # 3. 组装最近前情回顾
        recent_context = self._format_fallback_recent_context(recent_turns)

        # 4. 收集候选可用模型槽位（按 provider+model 去重，防止重复撞同一故障源）
        candidate_slots: list[tuple[SlotName, Any]] = []
        seen_model_keys: set[tuple[str, str]] = set()
        for slot_candidate in ("player", "state", "memory", "main"):
            try:
                resolved = self.llm_registry.resolve_slot(card.id, slot_candidate)  # type: ignore[arg-type]
            except Exception:
                continue
            mkey = (resolved.provider.id, resolved.model.id)
            if mkey not in seen_model_keys:
                seen_model_keys.add(mkey)
                candidate_slots.append((slot_candidate, resolved))  # type: ignore[arg-type]

        if not candidate_slots:
            logger.warning(
                "后台补图提示词提炼无可用模型槽位 (card=%s)，已跳过补图以避免直发原文",
                card.id,
            )
            return None

        ref_hint = (
            "固定参考图说明：系统已在后台自动绑定角色外观与画风参考图，无需在入参中填写图片链接或 Base64；"
            "请在提示词中保持参考图的角色形象与画风质感一致，重点描绘当下场景的新动作、神态、衣着状态、环境道具与光线构图。\n"
            if tool_uses_managed_ref
            else ""
        )
        cleaned_user_text = (user_text or "").strip()[:800]
        cleaned_director = (director_note or "").strip()[:400]

        context_sections: list[str] = [
            f"固定画风要求：{style_prompt or '贴合当前剧情氛围的高质量场景插画'}",
            f"<role_perspective>\n{perspective_desc}\n</role_perspective>",
        ]
        if ref_hint:
            context_sections.append(ref_hint.strip())
        if identity_excerpt:
            context_sections.append(f"<character_identity>\n{identity_excerpt}\n</character_identity>")
        if state_summary:
            context_sections.append(f"<current_state>\n{state_summary}\n</current_state>")
        if recent_context:
            context_sections.append(f"<recent_context>\n{recent_context}\n</recent_context>")
        if cleaned_director:
            context_sections.append(f"<director_note>\n{cleaned_director}\n</director_note>")
        if cleaned_user_text:
            context_sections.append(f"<user_input>\n{cleaned_user_text}\n</user_input>")
        context_sections.append(f"<current_scene_prose>\n{scene_excerpt}\n</current_scene_prose>")
        context_body = "\n\n".join(context_sections)

        if other_required:
            sys_prompt = (
                "你是场景插画提示词提炼器（AI 视觉导演）。请结合角色身份外貌、当前客观状态、前情对话与本轮最新剧情，"
                "构造符合目标生图工具 JSON Schema 的入参对象。\n"
                "核心铁律：\n"
                "1. 若 <user_input> 明确指定了想看的画面/动作/自拍视角，优先满足玩家指定的视觉焦点；否则选取本轮最具定格画面感与情绪张力的核心瞬间。\n"
                "2. 纯视觉化转译：`prompt` 必须是 100~260 字可直接用于 AI 绘图的纯画面描述（景别构图、在场人物具体外貌特征与当前衣着状态、"
                "肢体动作与眼神微表情、环境空间陈设道具、时间光线与色彩氛围、指定画风）。\n"
                "3. 严禁照抄任何人物对白台词、金额数字、心理独白抽象句或小说旁白套话。\n"
                "4. 仅输出严格 JSON 对象，不要附加任何解释或 Markdown 代码块。"
            )
            user_prompt = (
                f"目标工具：{target_tool.exposed_name}\n"
                f"参数 Schema：{json.dumps(effective_schema, ensure_ascii=False)[:1400]}\n\n"
                f"{context_body}\n\n"
                f"请输出 JSON 对象，确保 `{prompt_field}` 为高质量纯视觉画面描述词"
                + ("，并填写简洁准确的 `negative_prompt`。" if "negative_prompt" in other_required else "。")
            )
        else:
            sys_prompt = (
                "你是场景插画提示词提炼器（AI 视觉导演）。请结合角色身份外貌、当前客观状态、前情对话与本轮最新剧情，"
                "提炼一段可直接用于 AI 绘图的纯视觉画面描述词（100~260 字）。\n"
                "核心铁律：\n"
                "1. 若 <user_input> 明确指定了想看的画面/动作/自拍视角，优先满足玩家指定的视觉焦点；否则选取本轮最具定格画面感与情绪张力的核心瞬间。\n"
                "2. 必须写清：景别构图、在场人物具体外貌特征与当前衣着状态、具体动作姿态与眼神微表情、环境陈设道具、时间光线与色彩氛围、指定画风。\n"
                "3. 严禁照抄任何人物对白台词、金额数字、心理独白抽象句或小说旁白套话；严禁添加任何前缀、引号、标题或解释，直接输出画面描述词正文。"
            )
            user_prompt = f"{context_body}\n\n请直接输出本轮场景的纯视觉画面描述词正文："

        for slot_name, resolved in candidate_slots:
            model_ceiling = max(512, int(getattr(resolved.model, "max_output_tokens", 8192) or 8192))
            supports_reasoning = bool(getattr(resolved.model, "supports_reasoning", False))
            # 为推理模型预留充裕的思考链预算（写完画面词即自然 EOS 停止，防止思考耗尽截断正文）
            eff_max_tokens = (
                min(6144, model_ceiling)
                if supports_reasoning
                else min(1200, model_ceiling)
            )

            try:
                reply = await asyncio.wait_for(
                    self.llm_registry.complete_for_slot(
                        card.id,
                        slot_name,
                        LLMContext(
                            system_prompt=sys_prompt,
                            messages=[UserMessage(content=user_prompt)],
                            tools=[],
                        ),
                        StreamOptions(
                            temperature=0.6,
                            max_tokens=eff_max_tokens,
                            thinking_level="off",
                            cache_retention="none",
                            apply_pinned_prompt=False,
                            timeout=60.0,
                            max_retries=1,
                            session_id=f"{card.id}:fallback_image",
                        ),
                    ),
                    timeout=65.0,
                )
            except Exception as exc:
                logger.warning(
                    "后台补图模型提炼异常 (card=%s, slot=%s, model=%s): %s",
                    card.id,
                    slot_name,
                    resolved.model.id,
                    exc,
                )
                continue

            raw_text = "\n".join(
                b.text for b in reply.content if isinstance(b, TextBlock) and b.text
            ).strip()
            if reply.stop_reason in ("error", "aborted") or not raw_text:
                logger.warning(
                    "后台补图模型未返回有效文本 (card=%s, slot=%s, model=%s, stop_reason=%s, error=%s)",
                    card.id,
                    slot_name,
                    resolved.model.id,
                    reply.stop_reason,
                    (reply.error_message or "")[:200],
                )
                continue

            cleaned_text = self._clean_extracted_prompt_text(raw_text)
            if not cleaned_text:
                continue

            if other_required:
                try:
                    parsed = parse_json_with_repair(cleaned_text)
                except Exception:
                    parsed = None
                if isinstance(parsed, dict):
                    prompt_val = str(parsed.get(prompt_field) or "").strip()
                    if prompt_val:
                        if style_prompt and style_prompt not in prompt_val:
                            prompt_val = f"{style_prompt}，{prompt_val}"
                        parsed[prompt_field] = prompt_val[:800]
                        return (
                            ensure_required_negative_prompt(effective_schema, parsed),
                            prompt_val[:500],
                        )
                # 关键容错：若模型直接输出纯画面描述词而非 JSON，且其余必填项仅是可兜底的 negative_prompt，则直接采用模型产出
                if not non_neg_other_required and not cleaned_text.startswith(("{", "[")):
                    prompt_val = cleaned_text
                    if style_prompt and style_prompt not in prompt_val:
                        prompt_val = f"{style_prompt}，{prompt_val}"
                    prompt_val = prompt_val[:800]
                    return (
                        ensure_required_negative_prompt(
                            effective_schema,
                            {prompt_field: prompt_val},
                        ),
                        prompt_val[:500],
                    )
                logger.warning(
                    "后台补图模型 JSON 结构解析未命中必填字段 (card=%s, slot=%s, snippet=%s)",
                    card.id,
                    slot_name,
                    cleaned_text[:120],
                )
                continue

            # other_required 为空：若模型习惯性包了一层 JSON 对象也自动解包提取 prompt
            final_prompt = cleaned_text
            if cleaned_text.startswith("{") and cleaned_text.endswith("}"):
                try:
                    maybe_obj = parse_json_with_repair(cleaned_text)
                except Exception:
                    maybe_obj = None
                if isinstance(maybe_obj, dict) and str(maybe_obj.get(prompt_field) or "").strip():
                    final_prompt = str(maybe_obj[prompt_field]).strip()
            if style_prompt and style_prompt not in final_prompt:
                final_prompt = f"{style_prompt}，{final_prompt}"
            final_prompt = final_prompt[:800]
            return (
                ensure_required_negative_prompt(
                    effective_schema,
                    {prompt_field: final_prompt},
                ),
                final_prompt[:500],
            )

        logger.warning(
            "后台补图所有候选模型槽位均未能提炼有效画面提示词 (card=%s)，已跳过生图以杜绝直发小说原文",
            card.id,
        )
        return None

    def _maybe_schedule_fallback_image_generation(
        self,
        *,
        card: CardRecord,
        vfs: CardVFS,
        turn_id: str,
        assistant_content_dicts: list[dict[str, Any]],
        main_tool_trace: list[dict[str, Any]],
        online_image_tools: Sequence[MCPExposedTool],
        cooldown_allowed: bool,
        user_text: str = "",
        director_note: str | None = None,
        state_schema: StateSchema | None = None,
        state_current: StateCurrent | None = None,
        recent_turns: Sequence[TurnRecord] | None = None,
    ) -> asyncio.Task[None] | None:
        """检测 every_turn 或 auto 显式求图场景下主模型漏调生图工具，并调度后台独立视觉模型异步补图。"""
        img_cfg = card.image_gen_config
        if img_cfg.mode == "off" or not img_cfg.enforce_fallback:
            return None
        if not online_image_tools:
            return None
        if any(isinstance(e, dict) and e.get("is_image_tool") for e in main_tool_trace):
            return None
        assistant_text = extract_plain_text_from_blocks(assistant_content_dicts).strip()
        if not assistant_text:
            return None

        explicit_user_req = detect_user_image_request(user_text)
        narrative_promise = detect_narrative_image_promise(assistant_text)
        if img_cfg.mode == "every_turn":
            if not cooldown_allowed and not explicit_user_req:
                return None
        elif img_cfg.mode == "auto":
            if not explicit_user_req and not (cooldown_allowed and narrative_promise):
                return None
        else:
            return None

        ref_active = has_effective_reference_image(
            img_cfg,
            avatar_media_id=card.avatar_media_id,
        )
        target_tool = select_preferred_image_tool(
            online_image_tools,
            img_cfg.preferred_tool,
            prefer_reference_tool=ref_active,
        )
        if target_tool is None:
            return None

        expected_generation = self.get_card_generation(card.id)
        card_id = card.id
        recent_snapshot = list(recent_turns[-4:]) if recent_turns else None

        async def _run_fallback() -> None:
            try:
                built = await self._build_fallback_image_arguments(
                    card=card,
                    vfs=vfs,
                    assistant_text=assistant_text,
                    target_tool=target_tool,
                    user_text=user_text,
                    director_note=director_note,
                    state_schema=state_schema,
                    state_current=state_current,
                    recent_turns=recent_snapshot,
                )
                if built is None:
                    return
                args, prompt_summary = built
                # 二次检查时空代际与工具实时在线状态，防 Rewind/删卡/服务关停后误提交
                if self.get_card_generation(card_id) != expected_generation:
                    return
                if self.mcp_hub is None or self.mcp_hub.get_exposed_tool(target_tool.exposed_name) is None:
                    return
                latest_card = await self.repo.get_card(card_id)
                if latest_card is None or latest_card.image_gen_config.mode == "off":
                    return

                trace_entry = {
                    "agent": "main",
                    "tool_call_id": f"fallback_img_{turn_id}",
                    "tool_name": target_tool.exposed_name,
                    "arguments": args,
                    "is_error": False,
                    "is_image_tool": True,
                    "media_status": "queued",
                    "fallback_generated": True,
                    "result_preview": f"自动补图兜底已入队：{prompt_summary[:200]}",
                }
                enqueue_kwargs: dict[str, Any] = {
                    "card_id": card_id,
                    "turn_id": turn_id,
                    "exposed_tool_name": target_tool.exposed_name,
                    "arguments": args,
                    "prompt_summary": prompt_summary,
                    "bypass_cooldown": True,
                }
                sig = inspect.signature(self.media_worker.enqueue_image_generation)
                if "attach_to_turn" in sig.parameters:
                    enqueue_kwargs["attach_to_turn"] = True
                if "fallback_trace_entry" in sig.parameters:
                    enqueue_kwargs["fallback_trace_entry"] = trace_entry
                await self.media_worker.enqueue_image_generation(**enqueue_kwargs)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning(
                    "角色卡 %s 第 %s 轮后台自动补图兜底失败（已静默忽略）: %s",
                    card_id,
                    turn_id,
                    exc,
                )

        task = asyncio.create_task(_run_fallback(), name=f"fallback-img-{card_id}-{turn_id}")
        bucket = self._fallback_media_tasks.setdefault(card_id, set())
        bucket.add(task)

        def _cleanup(done_task: asyncio.Task[None]) -> None:
            b = self._fallback_media_tasks.get(card_id)
            if b is not None:
                b.discard(done_task)
                if not b:
                    self._fallback_media_tasks.pop(card_id, None)

        task.add_done_callback(_cleanup)
        return task

    async def delete_card(self, card_id: str) -> dict[str, Any]:
        """彻底删除指定角色卡：中断活跃任务、清理 DB 级联数据/FTS5/槽位/事件，并安全移除磁盘工作区与媒体目录。"""
        cid = _validate_card_id(card_id)
        existing = await self.repo.get_card(cid)
        card_dir = (self.settings.cards_dir / cid).resolve()
        media_card_dir = (self.settings.media_dir / cid).resolve()
        # 路径边界防御校验
        card_dir.relative_to(self.settings.cards_dir.resolve())
        media_card_dir.relative_to(self.settings.media_dir.resolve())

        if existing is None and not card_dir.exists():
            raise CardNotFoundError(f"角色卡不存在: {cid}")

        # 1. 中断可能正在进行的对话与后台任务
        self.abort_turn(cid)
        self.bump_card_generation(cid)

        async with self.get_card_lock(cid):
            # 2. 取消该卡全部待执行调度任务、补图兜底任务与在途异步生图任务
            await self._cancel_fallback_image_tasks(cid)
            cancelled_jobs = await self.repo.cancel_pending_jobs(cid)
            cancel_media_fn = getattr(self.media_worker, "cancel_card_tasks", None)
            if callable(cancel_media_fn):
                maybe_res = cancel_media_fn(cid)
                if inspect.isawaitable(maybe_res):
                    await maybe_res

            # 3. 若活跃构建师会话关联了该卡，将其清空防止遗留悬挂引用
            active_arch = await self.repo.get_active_architect_session()
            if active_arch is not None and active_arch.target_card_id == cid:
                await self.repo.delete_all_architect_sessions()

            # 4. 清理数据库记录（级联删 turns/compactions/scheduled_jobs/media_assets + fts_docs/model_slots/sync_events）
            db_deleted = await self.repo.delete_card(cid)

            # 5. 安全移除磁盘工作区与该卡媒体目录
            disk_removed = await asyncio.to_thread(
                _remove_tree_safe_sync,
                card_dir,
                global_skills_dir=self.settings.global_skills_dir,
            )
            media_removed = await asyncio.to_thread(
                _remove_tree_safe_sync,
                media_card_dir,
            )

            # 6. 清理编排器与注册表内存对象缓存
            self._card_vfs_cache.pop(cid, None)
            self._git_trackers.pop(cid, None)
            self._abort_events.pop(cid, None)
            self._active_stage_tasks.pop(cid, None)
            self._active_turn_tasks.pop(cid, None)
            self._card_generations.pop(cid, None)
            self.llm_registry.remove_card_pinned_prompts_flag(cid)

        self._card_locks.pop(cid, None)

        await self.ws_manager.emit_sync_event(
            self.repo,
            "card_updated",
            {"card_id": cid, "reason": "deleted"},
            card_id=None,
        )
        return {
            "deleted": True,
            "card_id": cid,
            "db_deleted": db_deleted,
            "disk_removed": disk_removed,
            "media_removed": media_removed,
            "cancelled_jobs": cancelled_jobs,
        }

    async def rebuild_card_frozen_prefix(
        self,
        card_id: str,
        *,
        lock_held: bool = False,
        reason: str = "prefix_rebuilt",
    ) -> CardRecord:
        """立即重建指定角色卡的 Frozen System Prompt（供人工编辑文件或导入技能后即时刷新）。"""
        cid = _validate_card_id(card_id)

        async def _do_rebuild() -> CardRecord:
            card = await self.repo.get_card(cid)
            if card is None:
                raise CardNotFoundError(f"角色卡不存在: {cid}")
            vfs = self.get_card_vfs(cid)
            _, updated_card = await ensure_frozen_system_prompt(
                repo=self.repo,
                card=card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                force_rebuild=True,
                has_image_tools=self.has_main_image_tools(),
            )
            await self.ws_manager.emit_sync_event(
                self.repo,
                "card_updated",
                {
                    "card_id": cid,
                    "reason": reason,
                    "frozen_prompt_version": updated_card.frozen_prompt_version,
                    "prefix_dirty": updated_card.prefix_dirty,
                },
                card_id=cid,
            )
            return updated_card

        if lock_held:
            return await _do_rebuild()
        async with self.get_card_lock(cid):
            return await _do_rebuild()

    # =========================================================================
    # 角色卡扫描与初始化（POST /cards/rescan）
    # =========================================================================

    async def read_role_fields(
        self, card_id: str, meta: dict[str, Any] | None = None, *, rules: str | None = None,
    ) -> dict[str, Any]:
        """在写入前检查合成的 YAML、角色契约、前台规则与状态归属；快照恢复也走同一入口。"""
        vfs = self.get_card_vfs(card_id)
        if meta is None:
            try:
                meta = yaml.safe_load(await vfs.read_file(AgentRole.ADMIN, "card.yaml"))
            except (FileNotFoundError, yaml.YAMLError) as exc:
                raise ValueError(f"无法读取 card.yaml：{exc}") from exc
        if not isinstance(meta, dict):
            raise ValueError("card.yaml 不是对象")
        if rules is None:
            try:
                rules = await vfs.read_file(AgentRole.MAIN, "AGENTS.md")
            except FileNotFoundError:
                rules = ""
        previous = await self.repo.get_card(card_id)
        fields = role_fields(meta, rules=rules)
        contract = fields["role_contract"]
        if contract.focus:
            try:
                identity = await vfs.read_file(AgentRole.MAIN, 'IDENTITY.md')
            except FileNotFoundError:
                identity = ''
            if contract.focus.name not in identity:
                raise ValueError(f'IDENTITY.md 未写入视角人物 {contract.focus.name}，请同时修订阵容和身份档案')
        for member in contract.cast:
            if member.worldbook:
                try:
                    await vfs.read_file(AgentRole.MAIN, f'Worldbook/{member.worldbook}')
                except FileNotFoundError as exc:
                    raise ValueError(f'缺少 {member.name} 的公开档案 {member.worldbook}') from exc
        for member in contract.hidden_cast:
            if member.worldbook:
                found_hidden_wb = False
                for role_check, wb_rel in (
                    (AgentRole.BACK, f"BackAgentWorkSpace/Worldbook/{member.worldbook}"),
                    (AgentRole.MAIN, f"Worldbook/{member.worldbook}"),
                ):
                    try:
                        await vfs.read_file(role_check, wb_rel)
                        found_hidden_wb = True
                        break
                    except FileNotFoundError:
                        continue
                if not found_hidden_wb:
                    raise ValueError(f"缺少幕后人物 {member.name} 的档案 {member.worldbook}")
        error = prose_error(str(meta.get("initial_greeting") or ""), contract, user_text='')
        if error:
            raise ValueError(f"开场白：{error}")
        schema = await asyncio.to_thread(load_card_state_schema, vfs.card_dir) or StateSchema()
        current = await asyncio.to_thread(load_card_state_current, vfs.card_dir, schema)
        validate_role_bindings(schema, contract, current)
        fields.update(card_settings_from_yaml(meta, previous))
        trig = fields.get('trigger_config')
        if trig and (not previous or previous.trigger_config != trig):
            fields['next_back_threshold'] = sample_next_threshold(trig)
        return fields

    async def initial_snapshot(self, card: CardRecord) -> RoleSnapshot:
        """开场白不经过模型装配，也要保存开局人物。"""
        directory = self.get_card_vfs(card.id).card_dir
        names: list[str] = []
        if card.state_config.enabled:
            schema = await asyncio.to_thread(load_card_state_schema, directory)
            if schema:
                current = await asyncio.to_thread(load_card_state_current, directory, schema)
                names = get_present_characters(schema, current)
        return RoleSnapshot(contract=card.role_contract, present_before=names, present_after=names, structured=True)

    @staticmethod
    def _finish_snapshot(snapshot: RoleSnapshot, schema: StateSchema | None, current: StateCurrent | None) -> RoleSnapshot:
        if schema is None or current is None:
            return snapshot
        return snapshot.model_copy(update={"present_after": get_present_characters(schema, current)})

    async def restore_card_metadata(self, card_id: str) -> CardRecord:
        """磁盘已回档，废弃此前版本的身份和长期记忆缓存；调用方持有卡锁。"""
        fields = await self.read_role_fields(card_id)
        updated = await self.repo.update_card_fields(
            card_id, **fields, frozen_system_prompt=None, prefix_dirty=True, last_dream_at=0,
        )
        if updated is None:
            raise CardNotFoundError(card_id)
        return updated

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
                baseline = await git_tracker.ensure_repo()

                # 4. Upsert cards 表（已存在卡片保留其运行态指针与用户配置）
                existing = await self.repo.get_card(card_id)
                try:
                    fields = await self.read_role_fields(card_id)
                except ValueError as exc:
                    logger.warning("跳过叙事契约无效的卡 %s，保留原数据：%s", card_id, exc)
                    continue
                if existing is not None:
                    if any(getattr(existing, key) != val for key, val in fields.items()):
                        self.bump_card_generation(card_id)
                        await self.repo.update_card_fields(card_id, **fields, frozen_system_prompt=None)
                    # 扫描也是显式的外部文件同步点：人设文件可能独立于 YAML 被修改。
                    record = await self.rebuild_card_frozen_prefix(card_id, lock_held=True, reason="rescan")
                else:
                    # 新卡未在 card.yaml 显式指定 compact_ratio 时存 None，真正继承全局默认压缩比例
                    compact_ratio: float | None = None
                    if isinstance(meta.get("compact_ratio"), (int, float)):
                        val = float(meta["compact_ratio"])
                        if 0.0 < val <= 1.0:
                            compact_ratio = val

                    compact_max_tokens: int | None = None
                    if isinstance(meta.get("compact_max_tokens"), int) and meta["compact_max_tokens"] > 0:
                        compact_max_tokens = meta["compact_max_tokens"]

                    retain_notes = parse_optional_bool(meta.get("retain_director_notes"), default=True)
                    use_pinned = parse_optional_bool(meta.get("use_pinned_system_prompts"), default=True)
                    record = await self.repo.upsert_card(
                        CardRecord(
                            id=card_id,
                            **fields,
                            compact_ratio=compact_ratio,
                            compact_max_tokens=compact_max_tokens,
                            retain_director_notes=retain_notes,
                            use_pinned_system_prompts=use_pinned,
                            turns_since_back=0,
                        )
                    )
                    # 从备份目录首次扫描结构化卡时，与构建师新建保持一致。重扫不重复插入开场。
                    greeting = meta.get('initial_greeting')
                    if isinstance(greeting, str) and greeting.strip():
                        await self.repo.create_turn(TurnRecord(
                            card_id=card_id, turn_index=1, origin='proactive', status='completed',
                            assistant_content=[{'type': 'text', 'text': greeting.strip()}],
                            pre_turn_commit=baseline, post_back_commit=baseline, post_turn_commit=baseline,
                            role_snapshot=await self.initial_snapshot(record),
                        ))
                    record = await self.rebuild_card_frozen_prefix(card_id, lock_held=True, reason='rescan')

                # 5. 全量重建该卡 FTS5 索引并同步置顶提示词开关
                self.llm_registry.set_card_pinned_prompts_enabled(
                    record.id,
                    record.use_pinned_system_prompts,
                )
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

    def _resolve_main_context_window(self, card_id: str) -> int | None:
        """尝试解析该卡 main 槽位的上下文窗口大小，用于确定性摘要预算衰减。"""
        try:
            resolved = self.llm_registry.resolve_slot(card_id, "main")
            return max(1, int(resolved.model.context_window))
        except Exception:
            return None

    def _is_main_thinking_active(self, card_id: str) -> bool:
        """判定当前卡片 main 槽位是否处于启用推理/思考链状态。"""
        try:
            resolved = self.llm_registry.resolve_slot(card_id, "main")
            return bool(resolved.model.supports_reasoning and resolved.thinking_level != "off")
        except Exception:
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

    async def _invoke_card_rewound_hook(self, card_id: str) -> None:
        """在 Rewind 释放单卡锁后触发可选回调（供调度器按需重排 heartbeat 等任务）。"""
        if self.on_card_rewound is None:
            return
        try:
            maybe_coro = self.on_card_rewound(card_id)
            if inspect.isawaitable(maybe_coro):
                await maybe_coro
        except Exception as exc:
            logger.warning("执行 on_card_rewound 回调失败 (card=%s): %s", card_id, exc)

    async def _safe_emit_turn_completed(
        self,
        turn: TurnRecord | None,
        *,
        extra_payload: dict[str, Any] | None = None,
    ) -> None:
        """容错补发 turn_completed 同步事件，确保异常分支也不会吞掉主异常或卡死前端状态。"""
        if turn is None:
            return
        try:
            await self._emit_turn_completed(turn, extra_payload=extra_payload)
        except Exception as exc:
            logger.warning("补发 turn_completed 事件失败 (turn=%s): %s", turn.id, exc)

    async def _rollback_dirty_workspace(
        self,
        *,
        git_tracker: GitTracker,
        vfs: CardVFS,
        target_commit: str,
    ) -> bool:
        """若工作区存在未提交改动则强制硬回滚至锚点并重建 FTS5，确保零写盘副作用。"""
        if not await git_tracker.has_changes():
            return False
        await git_tracker.reset_hard(target_commit)
        await vfs.rebuild_fts_index()
        return True

    async def _ensure_card_git_ready(self, card_id: str) -> GitTracker:
        """确保角色卡隐式 Git 仓库已初始化完毕。"""
        tracker = self.get_git_tracker(card_id)
        if not (tracker.card_dir / ".git").exists():
            await tracker.ensure_repo()
        return tracker

    @staticmethod
    def _build_recent_state_history(
        active_turns: list[TurnRecord],
        *,
        limit: int = 3,
    ) -> list[dict[str, Any]]:
        """汇总最近若干已完成轮次的精简状态补丁历史，供 StateAgent 进行累计类判断。"""
        items: list[dict[str, Any]] = []
        for t in reversed(active_turns):
            if t.status != "completed" or not t.state_patches:
                continue
            compact_patches = [
                {
                    "key": p.get("key"),
                    "before": p.get("before"),
                    "after": p.get("after"),
                    "reason": p.get("reason", ""),
                }
                for p in t.state_patches
                if isinstance(p, dict)
            ]
            if compact_patches:
                items.append({"turn_index": t.turn_index, "patches": compact_patches})
            if len(items) >= limit:
                break
        items.reverse()
        return items

    async def _compute_trigger_state_context(
        self,
        card: CardRecord,
        vfs: CardVFS,
        active_turns_before: list[TurnRecord],
    ) -> tuple[int | None, list[dict[str, Any]], dict[str, Any] | None]:
        """计算触发器所需的 turns_since_event、上轮补丁列表与当前状态快照值。"""
        completed_user_turns = [
            t for t in active_turns_before if t.status == "completed" and t.origin == "user"
        ]
        turns_since_event: int | None = None
        if completed_user_turns:
            count = 0
            found = False
            for t in reversed(completed_user_turns):
                if t.director_tier in ("NUDGE", "STATE_SHIFT"):
                    found = True
                    break
                count += 1
            if found:
                turns_since_event = count

        last_state_patches: list[dict[str, Any]] = []
        for t in reversed(active_turns_before):
            if t.status == "completed":
                last_state_patches = list(t.state_patches or [])
                break

        current_values: dict[str, Any] | None = None
        if card.state_config.enabled:
            schema = await asyncio.to_thread(load_card_state_schema, vfs.card_dir)
            if schema is not None:
                cur = await asyncio.to_thread(load_card_state_current, vfs.card_dir, schema)
                current_values = dict(cur.values)
        return turns_since_event, last_state_patches, current_values

    async def _get_effective_fts_recall_max_tokens(self) -> int:
        """读取持久化运行时召回 Token 预算（app_settings 优先，未配置时回退 settings 默认值）。"""
        getter = getattr(self.repo, "get_fts_recall_max_tokens", None)
        if callable(getter):
            try:
                val = await getter(default=self.settings.fts_recall_max_tokens)
                if isinstance(val, int) and val > 0:
                    return val
            except Exception:
                pass
        return int(self.settings.fts_recall_max_tokens)

    async def _run_state_settlement_if_enabled(
        self,
        *,
        card: CardRecord,
        vfs: CardVFS,
        turn_index: int,
        origin: str,
        user_text: str,
        assistant_text: str,
        snapshot: RoleSnapshot,
        director_note: str | None = None,
        recent_state_history: list[dict[str, Any]] | None = None,
        hint: str | None = None,
        abort_event: asyncio.Event | None = None,
        turn_id: str | None = None,
        emit_phase: bool = False,
    ) -> tuple[
        StateSchema | None,
        StateCurrent | None,
        list[dict[str, Any]],
        dict[str, Any] | None,
        bool,
        str | None,
    ]:
        """在开启状态引擎且存在合法 State/schema.json 时执行状态结算并原子落盘，异常严格软降级。"""
        can_emit_phase = bool(
            emit_phase
            and turn_id
            and (abort_event is None or not abort_event.is_set())
        )
        if not card.state_config.enabled:
            if can_emit_phase:
                await self.ws_manager.broadcast_transient(
                    "phase",
                    {"phase": "main_completed", "turn_id": turn_id},
                    card_id=card.id,
                )
            return None, None, [], None, False, None

        schema = await asyncio.to_thread(load_card_state_schema, vfs.card_dir)
        if schema is None:
            if can_emit_phase:
                await self.ws_manager.broadcast_transient(
                    "phase",
                    {"phase": "main_completed", "turn_id": turn_id},
                    card_id=card.id,
                )
            return None, None, [], None, False, None

        current = await asyncio.to_thread(load_card_state_current, vfs.card_dir, schema)
        snapshot.pending_offers = still_pending(snapshot.pending_offers, assistant_text)

        # 主模型正文已定稿：有待结算状态且存在可用槽位时广播 state_settling，否则广播 main_completed，
        # 让客户端无需等待状态师或 git commit 即可在 0ms 内精准跳转至本轮正文开头
        if can_emit_phase:
            if schema.fields and self.state_agent.resolve_state_slot(card.id) is not None:
                await self.ws_manager.broadcast_transient(
                    "phase",
                    {"phase": "state_settling", "turn_id": turn_id},
                    card_id=card.id,
                )
            else:
                await self.ws_manager.broadcast_transient(
                    "phase",
                    {"phase": "main_completed", "turn_id": turn_id},
                    card_id=card.id,
                )

        try:
            settlement = await self.state_agent.settle_turn(
                card_id=card.id,
                schema=schema,
                current=current,
                turn_index=turn_index,
                origin=origin,
                user_text=user_text,
                assistant_text=assistant_text,
                roles=card.role_contract,
                structured=True,
                pending_offers=snapshot.pending_offers,
                director_note=director_note,
                recent_state_history=recent_state_history,
                hint=hint,
                apply_pinned_prompt=card.use_pinned_system_prompts,
                abort_event=abort_event,
            )
        except Exception as exc:
            logger.warning(
                "角色卡 %s 第 %d 轮状态结算执行器抛出未预期异常，已软降级为空补丁: %s",
                card.id,
                turn_index,
                exc,
            )
            return schema, current, [], None, False, _format_state_degraded_message(str(exc))

        degraded_error: str | None = None
        if settlement.degraded and settlement.error not in ("aborted", "no_available_slot"):
            degraded_error = _format_state_degraded_message(settlement.error)

        applied_patches = list(settlement.patches)
        state_usage = dict(settlement.usage) if settlement.usage else None
        wrote_file = False
        if applied_patches:
            try:
                await asyncio.to_thread(save_card_state_current, vfs.card_dir, settlement.current)
                wrote_file = True
            except Exception as exc:
                logger.warning(
                    "角色卡 %s 第 %d 轮原子写入 State/current.json 失败，已软降级为空补丁: %s",
                    card.id,
                    turn_index,
                    exc,
                )
                return (
                    schema,
                    current,
                    [],
                    state_usage,
                    False,
                    _format_state_degraded_message(f"状态文件写入失败: {exc}"),
                )

        return schema, settlement.current, applied_patches, state_usage, wrote_file, degraded_error

    async def _emit_state_updated(
        self,
        *,
        card_id: str,
        turn_id: str | None,
        turn_index: int,
        schema: StateSchema,
        current: StateCurrent,
        applied_patches: list[dict[str, Any]],
        extra_payload: dict[str, Any] | None = None,
    ) -> None:
        """向全端广播 state_updated 同步事件，严格仅携带公开字段 values、visible_patches 与 has_hidden_changes。"""
        _, filtered_current = filter_state_for_view(schema, current, debug=False)
        visible_patches = [
            dict(p)
            for p in applied_patches
            if isinstance(p, dict) and not bool(p.get("hidden", False))
        ]
        has_hidden_changes = any(
            isinstance(p, dict) and bool(p.get("hidden", False))
            for p in applied_patches
        )
        payload: dict[str, Any] = {
            "card_id": card_id,
            "turn_id": turn_id,
            "turn_index": turn_index,
            "values": filtered_current.values,
            "visible_patches": visible_patches,
            "has_hidden_changes": has_hidden_changes,
        }
        if extra_payload:
            payload.update(extra_payload)
        await self.ws_manager.emit_sync_event(
            self.repo,
            "state_updated",
            payload,
            card_id=card_id,
        )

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
        continue_scene: bool = False,
    ) -> TurnRecord:
        """提交一轮用户消息（或免输入继续剧情）并执行完整的 Trigger -> BackAgent -> Context -> MainAgent -> Git 闭环。"""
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
                continue_scene=continue_scene,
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
        continue_scene: bool = False,
        inherited_variants: list[dict[str, Any]] | None = None,
    ) -> TurnRecord:
        """在已持有单卡互斥锁的前提下执行完整用户回合状态机（供 submit 与 full_turn 重生成复用）。"""
        card = await self.repo.get_card(card_id)
        if card is None:
            raise CardNotFoundError(f"角色卡不存在: {card_id}")

        user_blocks = _normalize_user_content(user_content, continue_scene=continue_scene)
        user_text = extract_plain_text_from_blocks(user_blocks)
        is_continue_mode = bool(continue_scene and not user_blocks)
        director_eval_user_text = CONTINUE_SCENE_INTERNAL_PROMPT if is_continue_mode else user_text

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
        current_task = asyncio.current_task()
        if current_task is not None:
            self._active_turn_tasks[card_id] = current_task

        director_tier: DirectorTier | None = None
        director_note: str | None = None
        forced_worldbook_paths: list[str] = []
        model_used_back: str | None = None
        back_usage: dict[str, Any] = {}
        back_tool_trace: list[dict[str, Any]] = []
        post_back_commit = pre_turn_commit
        in_back_stage = False

        async def _cleanup_and_mark_aborted(*, rollback_back: bool, trace: list[dict[str, Any]]) -> TurnRecord | None:
            nonlocal post_back_commit
            if rollback_back:
                await self._rollback_dirty_workspace(
                    git_tracker=git_tracker,
                    vfs=vfs,
                    target_commit=pre_turn_commit,
                )
                post_back_commit = pre_turn_commit
                final_commit = pre_turn_commit
            else:
                final_commit = await git_tracker.commit_snapshot(f"chore(turn): turn {turn_index} aborted")
            aborted = await self.repo.update_turn(
                turn.id,
                director_tier=director_tier,
                director_note=director_note,
                assistant_content=[],
                tool_trace=trace,
                post_back_commit=post_back_commit,
                post_turn_commit=final_commit,
                status="aborted",
                model_used_back=model_used_back,
                usage=_combine_usage(None, back_usage),
            )
            await self._safe_emit_turn_completed(aborted)
            return aborted

        try:
            # 4. 评估多维 BackAgent 触发器（含状态跃迁检测与事件冷却门禁）并持久化新计数器状态
            turns_since_event, last_state_patches, current_state_values = (
                await self._compute_trigger_state_context(card, vfs, active_turns_before)
            )
            trigger_decision = evaluate_back_trigger(
                user_text=director_eval_user_text,
                config=card.trigger_config,
                turns_since_back=card.turns_since_back,
                next_back_threshold=card.next_back_threshold,
                force_director=force_director,
                turns_since_event=turns_since_event,
                last_state_patches=last_state_patches,
                current_state_values=current_state_values,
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
                merged_hint_parts = [
                    p.strip()
                    for p in (trigger_decision.watcher_hint, hint or "")
                    if p and p.strip()
                ]
                effective_hint = "\n".join(merged_hint_parts) if merged_hint_parts else None
                in_back_stage = True
                decision = await self._run_tracked_stage(
                    card_id,
                    abort_event,
                    self.back_agent.run_director_turn(
                        card,
                        vfs,
                        director_eval_user_text,
                        active_turns_before,
                        trigger_reason=trigger_decision.reason,
                        hint=effective_hint,
                        turn_id=turn.id,
                        in_cooldown=trigger_decision.in_cooldown,
                        abort_event=abort_event,
                    ),
                )
                in_back_stage = False
                director_tier = decision.tier
                director_note = decision.note if (decision.tier != "PASS" and decision.note) else None
                model_used_back = decision.model_used or None
                back_usage = decision.usage
                back_tool_trace = list(decision.tool_trace)
                for p in (*decision.unlocked_worldbooks, *decision.pin_worldbooks):
                    if p and p not in forced_worldbook_paths:
                        forced_worldbook_paths.append(p)

                # 仅显式 STATE_SHIFT 允许解封；其他档位先清除任何非法工作区改动，再由主机安全代写导演排期账本
                if decision.tier != "STATE_SHIFT":
                    rolled_back = await self._rollback_dirty_workspace(
                        git_tracker=git_tracker,
                        vfs=vfs,
                        target_commit=pre_turn_commit,
                    )
                    if rolled_back:
                        logger.warning(
                            "角色卡 %s 第 %d 轮导演档位为 %s 但检测到工作区写入，已强制回滚至 pre_turn_commit",
                            card_id,
                            turn_index,
                            decision.tier,
                        )
                    if decision.ledger_update:
                        await asyncio.to_thread(
                            save_director_ledger,
                            vfs.card_dir,
                            decision.ledger_update,
                            turn_index,
                        )
                        post_back_commit = await git_tracker.commit_snapshot(
                            f"chore(back): turn {turn_index} 更新导演排期账本"
                        )
                    else:
                        post_back_commit = pre_turn_commit
                else:
                    if decision.ledger_update:
                        await asyncio.to_thread(
                            save_director_ledger,
                            vfs.card_dir,
                            decision.ledger_update,
                            turn_index,
                        )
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

            # 7. 拼装 MainAgent 上下文（排除当前 running turn 本身，透传 P0 必达世界书、滑动去重与动态尾部生图指令）
            online_image_tools, image_cooldown_allowed, image_gen_directive = (
                await self._prepare_turn_image_gen(card, user_text=user_text)
            )
            allow_image_tools = card.image_gen_config.mode != "off"
            effective_recall_tokens = await self._get_effective_fts_recall_max_tokens()
            effective_preset = await self.repo.resolve_effective_style_preset(card)
            assembled = await assemble_main_context(
                repo=self.repo,
                card=card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                current_user_blocks=user_blocks,
                director_note=director_note,
                tools=self.main_agent.build_tool_defs(
                    vfs=vfs,
                    allow_image_tools=allow_image_tools,
                    card=card,
                ),
                provider_api_map=self._build_provider_api_map(),
                max_recall_tokens=effective_recall_tokens,
                recall_top_k=self.settings.fts_recall_top_k,
                recall_dedup_window_turns=self.settings.fts_recall_dedup_window_turns,
                forced_worldbook_paths=forced_worldbook_paths,
                force_rebuild_prefix=force_rebuild_prefix,
                exclude_turn_id=turn.id,
                media_dir=self.settings.media_dir,
                context_window=self._resolve_main_context_window(card_id),
                has_image_tools=bool(online_image_tools) and allow_image_tools,
                image_gen_directive=image_gen_directive or None,
                model_thinking_active=self._is_main_thinking_active(card_id),
                style_preset=effective_preset,
                continue_scene=is_continue_mode,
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
                aborted_turn = await _cleanup_and_mark_aborted(
                    rollback_back=director_tier != "STATE_SHIFT",
                    trace=base_trace,
                )
                assert aborted_turn is not None
                return aborted_turn

            main_result = await self._run_tracked_stage(
                card_id,
                abort_event,
                self.main_agent.run_turn(
                    card=card,
                    vfs=vfs,
                    context=assembled.llm_context,
                    turn_id=turn.id,
                    pending_offers=assembled.role_snapshot.pending_offers,
                    user_text=user_text,
                    style_preset=effective_preset,
                    abort_event=abort_event,
                ),
            )

            # 9. 合并工具追踪（保留异步 MediaWorker 已回填的 media_backfill 与 media_error）与用量
            combined_trace = [*base_trace, *main_result.tool_trace]
            if main_result.status == "error" and main_result.error_message:
                combined_trace.append({"type": "error", "message": main_result.error_message})

            db_turn_snapshot = await self.repo.get_turn(turn.id)
            merged_trace = _merge_db_media_backfills(
                combined_trace,
                db_turn_snapshot.tool_trace if db_turn_snapshot is not None else None,
            )
            merged_assistant_content = _merge_db_media_ref_statuses(
                main_result.assistant_content_dicts,
                db_turn_snapshot.assistant_content if db_turn_snapshot is not None else None,
            )

            # 9.5 若 MainAgent 正常完成且开启状态追踪，在 post_turn_commit 之前执行 StateAgent 结算
            state_schema: StateSchema | None = None
            state_current: StateCurrent | None = None
            applied_state_patches: list[dict[str, Any]] = []
            state_usage: dict[str, Any] | None = None
            state_degraded_error: str | None = None
            if main_result.status == "completed":
                # 先将主模型已定稿正文与轨迹预落盘（保持 running 至状态结算与快照收尾），避免等待状态师期间重连丢正文
                await self.repo.update_turn(
                    turn.id,
                    assistant_content=merged_assistant_content,
                    tool_trace=merged_trace,
                    model_used_main=main_result.model_used or None,
                    api_type_used_main=main_result.api_type_used,
                )
                (
                    state_schema,
                    state_current,
                    applied_state_patches,
                    state_usage,
                    _wrote_state,
                    state_degraded_error,
                ) = await self._run_state_settlement_if_enabled(
                    card=card,
                    vfs=vfs,
                    turn_index=turn_index,
                    origin="user",
                    user_text=user_text,
                    snapshot=assembled.role_snapshot,
                    assistant_text=extract_plain_text_from_blocks(merged_assistant_content),
                    director_note=director_note,
                    recent_state_history=self._build_recent_state_history(active_turns_before),
                    abort_event=abort_event,
                    turn_id=turn.id,
                    emit_phase=True,
                )
                if state_degraded_error:
                    merged_trace.append({"type": "state_error", "message": state_degraded_error})

            combined_usage = _combine_usage(main_result.usage, back_usage, state_usage)

            # 10. 锚定 post_turn_commit（包含最新 State/current.json）并更新 turns 表终态
            post_turn_commit = await git_tracker.commit_snapshot(
                f"feat(turn): turn {turn_index} {main_result.status}"
            )
            final_role_snapshot = self._finish_snapshot(
                assembled.role_snapshot, state_schema, state_current
            )
            final_turn = await self.repo.update_turn(
                turn.id,
                director_tier=director_tier,
                director_note=director_note,
                assistant_content=merged_assistant_content,
                tool_trace=merged_trace,
                post_back_commit=post_back_commit,
                post_turn_commit=post_turn_commit,
                status=main_result.status,
                model_used_main=main_result.model_used or None,
                api_type_used_main=main_result.api_type_used,
                model_used_back=model_used_back,
                usage=combined_usage,
                state_patches=applied_state_patches,
                role_snapshot=final_role_snapshot,
            )
            assert final_turn is not None
            if inherited_variants:
                if final_turn.status == "completed" and extract_plain_text_from_blocks(
                    final_turn.assistant_content or []
                ).strip():
                    merged_vars = [*inherited_variants, _extract_turn_variant_snapshot(final_turn)][
                        -MAX_TURN_VARIANTS:
                    ]
                    final_turn = (
                        await self.repo.update_turn(
                            final_turn.id,
                            variants=merged_vars,
                            active_variant_index=len(merged_vars) - 1,
                        )
                        or final_turn
                    )
                else:
                    final_turn = (
                        await self.repo.update_turn(
                            final_turn.id,
                            variants=list(inherited_variants),
                            active_variant_index=max(0, len(inherited_variants) - 1),
                        )
                        or final_turn
                    )

            # 11. 广播 state_updated（仅公开字段）与 turn_completed 持久化同步事件
            if state_schema is not None and state_current is not None and applied_state_patches:
                await self._emit_state_updated(
                    card_id=card_id,
                    turn_id=final_turn.id,
                    turn_index=final_turn.turn_index,
                    schema=state_schema,
                    current=state_current,
                    applied_patches=applied_state_patches,
                )
            await self._emit_turn_completed(final_turn)
            if main_result.status == "completed":
                self._maybe_schedule_fallback_image_generation(
                    card=card,
                    vfs=vfs,
                    turn_id=final_turn.id,
                    assistant_content_dicts=merged_assistant_content,
                    main_tool_trace=main_result.tool_trace,
                    online_image_tools=online_image_tools,
                    cooldown_allowed=image_cooldown_allowed,
                    user_text=user_text,
                    director_note=director_note,
                    state_schema=state_schema,
                    state_current=state_current,
                    recent_turns=active_turns_before,
                )
            return final_turn

        except AbortError:
            aborted_turn = await _cleanup_and_mark_aborted(
                rollback_back=in_back_stage or director_tier != "STATE_SHIFT",
                trace=back_tool_trace,
            )
            assert aborted_turn is not None
            return aborted_turn

        except asyncio.CancelledError:
            await asyncio.shield(
                _cleanup_and_mark_aborted(
                    rollback_back=in_back_stage or director_tier != "STATE_SHIFT",
                    trace=back_tool_trace,
                )
            )
            raise

        except Exception as exc:
            if in_back_stage:
                await self._rollback_dirty_workspace(
                    git_tracker=git_tracker,
                    vfs=vfs,
                    target_commit=pre_turn_commit,
                )
                post_back_commit = pre_turn_commit
            post_turn_commit = await git_tracker.commit_snapshot(f"chore(turn): turn {turn_index} error")
            err_trace = [*back_tool_trace, {"type": "error", "message": str(exc)}]
            err_turn = await self.repo.update_turn(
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
            await self._safe_emit_turn_completed(err_turn)
            raise

        finally:
            if self._abort_events.get(card_id) is abort_event:
                self._abort_events.pop(card_id, None)
            if current_task is not None and self._active_turn_tasks.get(card_id) is current_task:
                self._active_turn_tasks.pop(card_id, None)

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
        on_turn_created: Callable[[str], Awaitable[str | None]] | None = None,
        increment_unread: bool = True,
    ) -> TurnRecord:
        """执行角色空闲主动问候回合，落库并按需递增 unread_proactive_count。

        当调用方（如 IdleScheduler）已持有单卡锁时，必须传入 lock_held=True 以避免重入死锁。
        支持通过 on_turn_created(turn_id) 在创建 running Turn 后再传入真实 turn_id 入队 MediaWorker。
        """
        cid = _validate_card_id(card_id)
        async with nullcontext() if lock_held else self.get_card_lock(cid):
            turn = await self._run_proactive_turn_locked(
                cid,
                director_note=director_note,
                model_used_back=model_used_back,
                media_id=media_id,
                on_turn_created=on_turn_created,
                increment_unread=increment_unread,
            )
        if turn.status == "completed":
            await self._invoke_turn_completed_hook(cid, turn.id)
        return turn

    async def _run_proactive_turn_locked(
        self,
        card_id: str,
        *,
        director_note: str,
        model_used_back: str | None = None,
        media_id: str | None = None,
        on_turn_created: Callable[[str], Awaitable[str | None]] | None = None,
        increment_unread: bool = True,
        inherited_variants: list[dict[str, Any]] | None = None,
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
        current_task = asyncio.current_task()
        if current_task is not None:
            self._active_turn_tasks[card_id] = current_task

        effective_media_id = media_id

        async def _finalize_proactive_aborted() -> TurnRecord | None:
            commit_sha = await git_tracker.commit_snapshot(f"chore(proactive): turn {turn_index} aborted")
            aborted = await self.repo.update_turn(
                turn.id,
                assistant_content=[],
                post_turn_commit=commit_sha,
                status="aborted",
            )
            await self._safe_emit_turn_completed(aborted)
            return aborted

        try:
            # 在创建 running Turn 后再回调入队配图，使 MediaWorker 绑定真实 turn_id
            if effective_media_id is None and on_turn_created is not None:
                maybe_mid = await on_turn_created(turn.id)
                if isinstance(maybe_mid, str) and maybe_mid.strip():
                    effective_media_id = maybe_mid.strip()

            force_rebuild_prefix = await self._check_cross_provider_switch(card_id, previous_model_id)
            if force_rebuild_prefix:
                refreshed = await self.repo.get_card(card_id)
                if refreshed is not None:
                    card = refreshed

            effective_note = director_note.strip()
            if effective_media_id:
                img_hint = "（本次主动问候已安排一张应景配图，请自然地围绕场景打招呼，不要提及任何系统或生图流程。）"
                effective_note = f"{effective_note}\n{img_hint}" if effective_note else img_hint

            effective_recall_tokens_p = await self._get_effective_fts_recall_max_tokens()
            effective_preset_p = await self.repo.resolve_effective_style_preset(card)
            assembled = await assemble_main_context(
                repo=self.repo,
                card=card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                current_user_blocks=proactive_user_blocks,
                director_note=(
                    effective_note
                    or "请严格贴合 <current_state> 中的剧情内时段、地点与在场状态（同场面对面用当面动作与轻声搭话，异地分离用消息联系），自然延续一拍温和互动。"
                ),
                tools=self.main_agent.build_tool_defs(
                    vfs=vfs,
                    allow_image_tools=card.image_gen_config.mode != "off",
                    card=card,
                ),
                provider_api_map=self._build_provider_api_map(),
                max_recall_tokens=effective_recall_tokens_p,
                recall_top_k=self.settings.fts_recall_top_k,
                recall_dedup_window_turns=self.settings.fts_recall_dedup_window_turns,
                force_rebuild_prefix=force_rebuild_prefix,
                exclude_turn_id=turn.id,
                media_dir=self.settings.media_dir,
                context_window=self._resolve_main_context_window(card_id),
                has_image_tools=self.has_main_image_tools(),
                model_thinking_active=self._is_main_thinking_active(card_id),
                style_preset=effective_preset_p,
            )

            main_result = await self._run_tracked_stage(
                card_id,
                abort_event,
                self.main_agent.run_turn(
                    card=card,
                    vfs=vfs,
                    context=assembled.llm_context,
                    turn_id=turn.id,
                    pending_offers=assembled.role_snapshot.pending_offers,
                    style_preset=effective_preset_p,
                    abort_event=abort_event,
                ),
            )

            assistant_blocks = list(main_result.assistant_content_dicts)
            trace: list[dict[str, Any]] = []
            if assembled.world_recall_text:
                trace.append({"type": "world_recall_snapshot", "content": assembled.world_recall_text})
            trace.extend(main_result.tool_trace)

            if effective_media_id:
                asset = await self.repo.get_media_asset(effective_media_id)
                media_status = asset.status if asset is not None else "pending"
                already_referenced = any(
                    isinstance(b, dict)
                    and b.get("type") == "media_ref"
                    and b.get("media_id") == effective_media_id
                    for b in assistant_blocks
                )
                if not already_referenced:
                    assistant_blocks.append(
                        {
                            "type": "media_ref",
                            "media_id": effective_media_id,
                            "status": media_status,
                        }
                    )
                trace.append(
                    {"type": "proactive_media", "media_id": effective_media_id, "status": media_status}
                )

            db_turn_snapshot = await self.repo.get_turn(turn.id)
            merged_trace = _merge_db_media_backfills(
                trace,
                db_turn_snapshot.tool_trace if db_turn_snapshot is not None else None,
            )
            merged_assistant_blocks = _merge_db_media_ref_statuses(
                assistant_blocks,
                db_turn_snapshot.assistant_content if db_turn_snapshot is not None else None,
            )

            # 若主动问候成功完成且开启状态追踪，按 origin="proactive" 执行受限状态结算
            state_schema: StateSchema | None = None
            state_current: StateCurrent | None = None
            applied_state_patches: list[dict[str, Any]] = []
            state_usage: dict[str, Any] | None = None
            state_degraded_error: str | None = None
            if main_result.status == "completed":
                await self.repo.update_turn(
                    turn.id,
                    assistant_content=merged_assistant_blocks,
                    tool_trace=merged_trace,
                    model_used_main=main_result.model_used or None,
                    api_type_used_main=main_result.api_type_used,
                )
                (
                    state_schema,
                    state_current,
                    applied_state_patches,
                    state_usage,
                    _wrote_state,
                    state_degraded_error,
                ) = await self._run_state_settlement_if_enabled(
                    card=card,
                    vfs=vfs,
                    turn_index=turn_index,
                    origin="proactive",
                    user_text="",
                    snapshot=assembled.role_snapshot,
                    assistant_text=extract_plain_text_from_blocks(merged_assistant_blocks),
                    abort_event=abort_event,
                    turn_id=turn.id,
                    emit_phase=True,
                )
                if state_degraded_error:
                    merged_trace.append({"type": "state_error", "message": state_degraded_error})

            proactive_usage = (
                _combine_usage(main_result.usage, None, state_usage)
                if state_usage
                else main_result.usage
            )

            post_turn_commit = await git_tracker.commit_snapshot(
                f"feat(proactive): turn {turn_index} {main_result.status}"
            )
            final_turn = await self.repo.update_turn(
                turn.id,
                assistant_content=merged_assistant_blocks,
                tool_trace=merged_trace,
                post_turn_commit=post_turn_commit,
                status=main_result.status,
                model_used_main=main_result.model_used or None,
                api_type_used_main=main_result.api_type_used,
                model_used_back=model_used_back,
                usage=proactive_usage,
                state_patches=applied_state_patches,
                role_snapshot=self._finish_snapshot(assembled.role_snapshot, state_schema, state_current),
            )
            assert final_turn is not None
            if inherited_variants:
                if final_turn.status == "completed" and extract_plain_text_from_blocks(
                    final_turn.assistant_content or []
                ).strip():
                    merged_vars = [*inherited_variants, _extract_turn_variant_snapshot(final_turn)][
                        -MAX_TURN_VARIANTS:
                    ]
                    final_turn = (
                        await self.repo.update_turn(
                            final_turn.id,
                            variants=merged_vars,
                            active_variant_index=len(merged_vars) - 1,
                        )
                        or final_turn
                    )
                else:
                    final_turn = (
                        await self.repo.update_turn(
                            final_turn.id,
                            variants=list(inherited_variants),
                            active_variant_index=max(0, len(inherited_variants) - 1),
                        )
                        or final_turn
                    )

            if final_turn.status == "completed" and increment_unread:
                await self.repo.increment_unread_proactive(card_id)

            if state_schema is not None and state_current is not None and applied_state_patches:
                await self._emit_state_updated(
                    card_id=card_id,
                    turn_id=final_turn.id,
                    turn_index=final_turn.turn_index,
                    schema=state_schema,
                    current=state_current,
                    applied_patches=applied_state_patches,
                )

            extra = {"media_id": effective_media_id} if effective_media_id else None
            await self._emit_turn_completed(final_turn, extra_payload=extra)
            return final_turn

        except AbortError:
            aborted = await _finalize_proactive_aborted()
            assert aborted is not None
            return aborted

        except asyncio.CancelledError:
            await asyncio.shield(_finalize_proactive_aborted())
            raise

        except Exception as exc:
            post_turn_commit = await git_tracker.commit_snapshot(f"chore(proactive): turn {turn_index} error")
            err_turn = await self.repo.update_turn(
                turn.id,
                tool_trace=[{"type": "error", "message": str(exc)}],
                post_turn_commit=post_turn_commit,
                status="error",
            )
            await self._safe_emit_turn_completed(err_turn)
            raise

        finally:
            if self._abort_events.get(card_id) is abort_event:
                self._abort_events.pop(card_id, None)
            if current_task is not None and self._active_turn_tasks.get(card_id) is current_task:
                self._active_turn_tasks.pop(card_id, None)

    # =========================================================================
    # 多模式重生成（Regenerate：main_only / full_turn / state_only）
    # =========================================================================

    async def regenerate_last_turn(
        self,
        card_id: str,
        *,
        mode: Literal["main_only", "full_turn", "state_only"] = "main_only",
        hint: str | None = None,
    ) -> TurnRecord:
        """执行最新一轮的多模式重生成。

        - main_only：递增代际号并取消排队中的 memory_extract/compact，回档至 post_back_commit，
          保留原 director_note 与 user_content，仅重跑 MainAgent 与 StateAgent；
        - full_turn：递增代际号、取消 memory_extract/compact/heartbeat（绝不取消 dream）、
          回档至 pre_turn_commit、删最后轮次并重建 FTS5，从 BackAgent 完整重跑；
        - state_only：保留本轮已生成的角色回复正文、导演判定与其他工作区文件，
          仅将 State/current.json 还原至 post_back_commit 基线并重新运行 StateAgent 结算状态。
        """
        if mode not in ("main_only", "full_turn", "state_only"):
            raise ValueError(
                f"不支持的重生成模式: {mode!r}（仅支持 'main_only'、'full_turn' 或 'state_only'）"
            )

        cid = _validate_card_id(card_id)
        card = await self.repo.get_card(cid)
        if card is None:
            raise CardNotFoundError(f"角色卡不存在: {cid}")

        async with self.get_card_lock(cid):
            last_turn = await self.repo.get_latest_turn(cid)
            if last_turn is None:
                raise TurnNotFoundError(f"角色卡 {cid} 尚无对话轮次，无法重生成")

            # 严禁对故事开场白轮次执行重生成（开场白取自 card.yaml initial_greeting，非 LLM 对话轮次）
            vfs = self.get_card_vfs(cid)
            is_opening_greeting = (
                last_turn.turn_index == 1
                and last_turn.origin == "proactive"
                and not last_turn.model_used_main
            )
            if not is_opening_greeting and last_turn.turn_index == 1 and last_turn.origin == "proactive":
                try:
                    raw_card_yaml = await vfs.read_file(AgentRole.ADMIN, "card.yaml")
                    card_meta = yaml.safe_load(raw_card_yaml) or {}
                    if isinstance(card_meta, dict) and str(card_meta.get("initial_greeting") or "").strip():
                        is_opening_greeting = True
                except Exception:
                    pass
            if is_opening_greeting:
                raise ValueError(
                    "开场白轮次不支持重新生成；如需更换开局，请在首次聊天前使用开局切换功能"
                )

            # 仅在卡片已有用户主动对话（或重生成的是用户轮次）时刷新活跃时间，避免误激活心跳
            if last_turn.origin == "user" or card.last_user_activity_at > 0:
                await self.repo.record_user_activity(cid)

            git_tracker = await self._ensure_card_git_ready(cid)

            if mode == "state_only":
                return await self._regenerate_state_only_locked(
                    cid,
                    last_turn=last_turn,
                    vfs=vfs,
                    git_tracker=git_tracker,
                    hint=hint,
                )

            inherited_variants = _prepare_inherited_variants(last_turn)

            if mode == "full_turn":
                orig_user_content = list(last_turn.user_content)
                orig_origin = last_turn.origin
                orig_director_note = last_turn.director_note or ""
                orig_model_back = last_turn.model_used_back
                was_continue_scene = orig_origin == "user" and not orig_user_content

                generation = self.bump_card_generation(cid)
                await self.repo.cancel_pending_jobs(
                    cid, job_types=_REWIND_CANCEL_JOB_TYPES,
                    retain_turns_through=last_turn.turn_index - 1, generation=generation,
                )
                await git_tracker.reset_hard(last_turn.pre_turn_commit)
                await self.restore_card_metadata(cid)
                await self.repo.delete_turn(last_turn.id)
                await MemoryExtractor.restore_retained_facts(self.repo, vfs, git_tracker, cid, last_turn.turn_index - 1)
                await vfs.rebuild_fts_index()

                if orig_origin == "proactive":
                    merged_note = orig_director_note.strip()
                    if hint and hint.strip():
                        hint_line = f"额外演出提示：{hint.strip()}"
                        merged_note = f"{merged_note}\n{hint_line}" if merged_note else hint_line
                    final_turn = await self._run_proactive_turn_locked(
                        cid,
                        director_note=merged_note,
                        model_used_back=orig_model_back,
                        increment_unread=False,
                        inherited_variants=inherited_variants,
                    )
                else:
                    final_turn = await self._execute_user_turn_locked(
                        cid,
                        orig_user_content,
                        force_director=True,
                        hint=hint,
                        continue_scene=was_continue_scene,
                        inherited_variants=inherited_variants,
                    )
            else:
                generation = self.bump_card_generation(cid)
                await self.repo.cancel_pending_jobs(
                    cid, job_types=_MAIN_ONLY_CANCEL_JOB_TYPES,
                    retain_turns_through=last_turn.turn_index - 1, generation=generation,
                )
                final_turn = await self._regenerate_main_only_locked(
                    cid,
                    last_turn=last_turn,
                    vfs=vfs,
                    git_tracker=git_tracker,
                    inherited_variants=inherited_variants,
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
        inherited_variants: list[dict[str, Any]] | None = None,
    ) -> TurnRecord:
        """在单卡锁保护下执行 main_only 重生成：仅回滚到 post_back_commit 并重跑 MainAgent。"""
        await git_tracker.reset_hard(last_turn.post_back_commit)
        await self.restore_card_metadata(card_id)
        await MemoryExtractor.restore_retained_facts(self.repo, vfs, git_tracker, card_id, last_turn.turn_index - 1)
        await vfs.rebuild_fts_index()
        await self.repo.restart_turn(last_turn.id)

        abort_event = asyncio.Event()
        self._abort_events[card_id] = abort_event
        current_task = asyncio.current_task()
        if current_task is not None:
            self._active_turn_tasks[card_id] = current_task

        # 记录旧轮次是否存在状态变动，便于重生成后无新变动时亦通知前端同步回档值并清空旧微标
        had_old_state_patches = bool(last_turn.state_patches)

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

        async def _finalize_regen_aborted() -> TurnRecord | None:
            commit_sha = await git_tracker.commit_snapshot(
                f"chore(regen): turn {last_turn.turn_index} main_only aborted"
            )
            aborted = await self.repo.update_turn(
                last_turn.id,
                assistant_content=[],
                tool_trace=preserved_back_trace,
                post_turn_commit=commit_sha,
                status="aborted",
                usage=_combine_usage(None, preserved_back_usage),
                state_patches=[],
            )
            await self._safe_emit_turn_completed(
                aborted,
                extra_payload={"regenerated": True, "mode": "main_only"},
            )
            return aborted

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

            regen_user_text = extract_plain_text_from_blocks(last_turn.user_content)
            was_continue_r = last_turn.origin == "user" and not last_turn.user_content
            online_image_tools_r, image_cooldown_allowed_r, image_gen_directive_r = (
                await self._prepare_turn_image_gen(card, user_text=regen_user_text)
            )
            allow_image_tools_r = card.image_gen_config.mode != "off"
            effective_recall_tokens_r = await self._get_effective_fts_recall_max_tokens()
            # 保留本轮已解封的文件名，确保 main_only 重生成时 P0 必达语义一致
            regen_forced_wbs = [
                str(item["pending_unlock"]).strip()
                for item in preserved_back_trace
                if item.get("pending_unlock") and item.get("wrote_file")
            ]
            effective_preset_r = await self.repo.resolve_effective_style_preset(card)
            assembled = await assemble_main_context(
                repo=self.repo,
                card=card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                current_user_blocks=last_turn.user_content,
                director_note=last_turn.director_note,
                tools=self.main_agent.build_tool_defs(
                    vfs=vfs,
                    allow_image_tools=allow_image_tools_r,
                    card=card,
                ),
                provider_api_map=self._build_provider_api_map(),
                max_recall_tokens=effective_recall_tokens_r,
                recall_top_k=self.settings.fts_recall_top_k,
                recall_dedup_window_turns=self.settings.fts_recall_dedup_window_turns,
                forced_worldbook_paths=regen_forced_wbs,
                force_rebuild_prefix=force_rebuild_prefix,
                exclude_turn_id=last_turn.id,
                media_dir=self.settings.media_dir,
                context_window=self._resolve_main_context_window(card_id),
                has_image_tools=bool(online_image_tools_r) and allow_image_tools_r,
                image_gen_directive=image_gen_directive_r or None,
                model_thinking_active=self._is_main_thinking_active(card_id),
                style_preset=effective_preset_r,
                continue_scene=was_continue_r,
            )

            main_result = await self._run_tracked_stage(
                card_id,
                abort_event,
                self.main_agent.run_turn(
                    card=card,
                    vfs=vfs,
                    context=assembled.llm_context,
                    pending_offers=assembled.role_snapshot.pending_offers,
                    user_text=extract_plain_text_from_blocks(last_turn.user_content),
                    turn_id=last_turn.id,
                    style_preset=effective_preset_r,
                    abort_event=abort_event,
                ),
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
            merged_assistant_content = _merge_db_media_ref_statuses(
                main_result.assistant_content_dicts,
                db_turn_snapshot.assistant_content if db_turn_snapshot is not None else None,
            )

            # main_only 重生成已将磁盘回滚至 post_back_commit；重跑 StateAgent 并强制覆写 state_patches
            state_schema: StateSchema | None = None
            state_current: StateCurrent | None = None
            applied_state_patches: list[dict[str, Any]] = []
            state_usage: dict[str, Any] | None = None
            state_degraded_error: str | None = None
            regen_active_before: list[TurnRecord] = []
            if main_result.status == "completed":
                await self.repo.update_turn(
                    last_turn.id,
                    assistant_content=merged_assistant_content,
                    tool_trace=merged_trace,
                    model_used_main=main_result.model_used or None,
                    api_type_used_main=main_result.api_type_used,
                )
                regen_active_before = [
                    t for t in await self.repo.list_active_turns(card_id) if t.id != last_turn.id
                ]
                (
                    state_schema,
                    state_current,
                    applied_state_patches,
                    state_usage,
                    _wrote_state,
                    state_degraded_error,
                ) = await self._run_state_settlement_if_enabled(
                    card=card,
                    vfs=vfs,
                    turn_index=last_turn.turn_index,
                    origin=last_turn.origin,
                    user_text=extract_plain_text_from_blocks(last_turn.user_content),
                    snapshot=assembled.role_snapshot,
                    assistant_text=extract_plain_text_from_blocks(merged_assistant_content),
                    director_note=last_turn.director_note,
                    recent_state_history=self._build_recent_state_history(regen_active_before),
                    abort_event=abort_event,
                    turn_id=last_turn.id,
                    emit_phase=True,
                )
                if state_degraded_error:
                    merged_trace.append({"type": "state_error", "message": state_degraded_error})
            elif had_old_state_patches and card.state_config.enabled:
                state_schema = await asyncio.to_thread(load_card_state_schema, vfs.card_dir)
                if state_schema is not None:
                    state_current = await asyncio.to_thread(load_card_state_current, vfs.card_dir, state_schema)

            post_turn_commit = await git_tracker.commit_snapshot(
                f"feat(regen): turn {last_turn.turn_index} main_only {main_result.status}"
            )
            updated_turn = await self.repo.update_turn(
                last_turn.id,
                assistant_content=merged_assistant_content,
                tool_trace=merged_trace,
                post_turn_commit=post_turn_commit,
                status=main_result.status,
                model_used_main=main_result.model_used or None,
                api_type_used_main=main_result.api_type_used,
                usage=_combine_usage(main_result.usage, preserved_back_usage, state_usage),
                state_patches=applied_state_patches,
                role_snapshot=self._finish_snapshot(assembled.role_snapshot, state_schema, state_current),
            )
            assert updated_turn is not None
            if inherited_variants:
                if updated_turn.status == "completed" and extract_plain_text_from_blocks(
                    updated_turn.assistant_content or []
                ).strip():
                    merged_vars = [*inherited_variants, _extract_turn_variant_snapshot(updated_turn)][
                        -MAX_TURN_VARIANTS:
                    ]
                    updated_turn = (
                        await self.repo.update_turn(
                            updated_turn.id,
                            variants=merged_vars,
                            active_variant_index=len(merged_vars) - 1,
                        )
                        or updated_turn
                    )
                else:
                    updated_turn = (
                        await self.repo.update_turn(
                            updated_turn.id,
                            variants=list(inherited_variants),
                            active_variant_index=max(0, len(inherited_variants) - 1),
                        )
                        or updated_turn
                    )

            if state_schema is not None and state_current is not None and (
                applied_state_patches or had_old_state_patches
            ):
                await self._emit_state_updated(
                    card_id=card_id,
                    turn_id=updated_turn.id,
                    turn_index=updated_turn.turn_index,
                    schema=state_schema,
                    current=state_current,
                    applied_patches=applied_state_patches,
                    extra_payload={"regenerated": True, "mode": "main_only"},
                )

            await self._emit_turn_completed(
                updated_turn,
                extra_payload={"regenerated": True, "mode": "main_only"},
            )
            if main_result.status == "completed":
                self._maybe_schedule_fallback_image_generation(
                    card=card,
                    vfs=vfs,
                    turn_id=updated_turn.id,
                    assistant_content_dicts=merged_assistant_content,
                    main_tool_trace=main_result.tool_trace,
                    online_image_tools=online_image_tools_r,
                    cooldown_allowed=image_cooldown_allowed_r,
                    user_text=regen_user_text,
                    director_note=last_turn.director_note,
                    state_schema=state_schema,
                    state_current=state_current,
                    recent_turns=regen_active_before,
                )
            return updated_turn

        except AbortError:
            aborted = await _finalize_regen_aborted()
            assert aborted is not None
            return aborted

        except asyncio.CancelledError:
            await asyncio.shield(_finalize_regen_aborted())
            raise

        except Exception as exc:
            post_turn_commit = await git_tracker.commit_snapshot(
                f"chore(regen): turn {last_turn.turn_index} error"
            )
            err_turn = await self.repo.update_turn(
                last_turn.id,
                tool_trace=[*preserved_back_trace, {"type": "error", "message": str(exc)}],
                post_turn_commit=post_turn_commit,
                status="error",
                state_patches=[],
            )
            await self._safe_emit_turn_completed(
                err_turn,
                extra_payload={"regenerated": True, "mode": "main_only"},
            )
            raise

        finally:
            if self._abort_events.get(card_id) is abort_event:
                self._abort_events.pop(card_id, None)
            if current_task is not None and self._active_turn_tasks.get(card_id) is current_task:
                self._active_turn_tasks.pop(card_id, None)

    async def _regenerate_state_only_locked(
        self,
        card_id: str,
        *,
        last_turn: TurnRecord,
        vfs: CardVFS,
        git_tracker: GitTracker,
        hint: str | None = None,
    ) -> TurnRecord:
        """在单卡锁保护下仅重跑 StateAgent：保留正文与其他工作区文件，仅将状态还原至本轮前基线后重新结算。"""
        assistant_text = extract_plain_text_from_blocks(last_turn.assistant_content or [])
        if last_turn.status != "completed" or not assistant_text.strip():
            raise ValueError("当前轮次尚未完成有效回复，无法单独重新结算状态")

        card = await self.repo.get_card(card_id)
        if card is None:
            raise CardNotFoundError(f"角色卡不存在: {card_id}")
        if not card.state_config.enabled:
            raise ValueError("当前角色卡未启用状态追踪")

        schema_check = await asyncio.to_thread(load_card_state_schema, vfs.card_dir)
        if schema_check is None:
            raise ValueError("当前角色卡缺少有效的 State/schema.json 状态模板")

        user_text = extract_plain_text_from_blocks(last_turn.user_content)
        abort_event = asyncio.Event()
        self._abort_events[card_id] = abort_event
        current_task = asyncio.current_task()
        if current_task is not None:
            self._active_turn_tasks[card_id] = current_task

        try:
            # 1. 仅将 State/current.json 恢复至本轮 StateAgent 结算前的 post_back_commit 快照
            await git_tracker.restore_file_from_commit(
                last_turn.post_back_commit,
                STATE_CURRENT_REL_PATH,
            )

            # 2. 基于恢复后的本轮前状态重构角色与交接快照
            regen_active_before = [
                t for t in await self.repo.list_active_turns(card_id) if t.id != last_turn.id
            ]
            pre_current = await asyncio.to_thread(load_card_state_current, vfs.card_dir, schema_check)
            prev_turn = regen_active_before[-1] if regen_active_before else None
            prev_snapshot = prev_turn.role_snapshot if prev_turn is not None else None
            prev_user_text = (
                extract_plain_text_from_blocks(prev_turn.user_content) if prev_turn is not None else ""
            )
            rebuilt_pending = pending_offers(
                holders(schema_check, pre_current, card.role_contract),
                prev_snapshot,
                prev_user_text,
                user_text,
            )
            if last_turn.role_snapshot is not None:
                base_snapshot = last_turn.role_snapshot.model_copy(
                    update={
                        "present_after": list(last_turn.role_snapshot.present_before),
                        "pending_offers": rebuilt_pending,
                    }
                )
            else:
                present_before = get_present_characters(schema_check, pre_current)
                base_snapshot = RoleSnapshot(
                    contract=card.role_contract,
                    present_before=present_before,
                    present_after=list(present_before),
                    pending_offers=rebuilt_pending,
                    structured=True,
                )

            # 3. 执行独立状态结算（支持 abort_turn 中断）
            (
                state_schema,
                state_current,
                applied_state_patches,
                state_usage,
                _wrote_state,
                state_degraded_error,
            ) = await self._run_tracked_stage(
                card_id,
                abort_event,
                self._run_state_settlement_if_enabled(
                    card=card,
                    vfs=vfs,
                    turn_index=last_turn.turn_index,
                    origin=last_turn.origin,
                    user_text=user_text,
                    assistant_text=assistant_text,
                    snapshot=base_snapshot,
                    director_note=last_turn.director_note,
                    recent_state_history=self._build_recent_state_history(regen_active_before),
                    hint=hint,
                    abort_event=abort_event,
                ),
            )

            # 4. 清理旧 state_error 并保留数据库最新异步媒体回填记录
            db_turn_snapshot = await self.repo.get_turn(last_turn.id)
            base_trace = [
                item
                for item in (last_turn.tool_trace or [])
                if not (isinstance(item, dict) and item.get("type") == "state_error")
            ]
            merged_trace = _merge_db_media_backfills(
                base_trace,
                db_turn_snapshot.tool_trace if db_turn_snapshot is not None else None,
            )
            if state_degraded_error:
                merged_trace.append({"type": "state_error", "message": state_degraded_error})

            # 5. 保留原有 main/back 用量并替换本轮 state 用量
            preserved_main_usage, preserved_back_usage = _extract_preserved_agent_usage(last_turn.usage)
            combined_usage = _combine_usage(preserved_main_usage, preserved_back_usage, state_usage)

            # 6. 提交新的 Git 快照并同步重绑该轮已提取的记忆事实 source_commit
            new_post_turn_commit = await git_tracker.commit_snapshot(
                f"feat(regen): turn {last_turn.turn_index} state_only settled"
            )
            if new_post_turn_commit != last_turn.post_turn_commit:
                await self.repo.rebind_turn_facts_commit(
                    last_turn.id,
                    last_turn.post_turn_commit,
                    new_post_turn_commit,
                )

            updated_turn = await self.repo.update_turn(
                last_turn.id,
                tool_trace=merged_trace,
                post_turn_commit=new_post_turn_commit,
                usage=combined_usage,
                state_patches=applied_state_patches,
                role_snapshot=self._finish_snapshot(base_snapshot, state_schema, state_current),
            )
            assert updated_turn is not None
            if updated_turn.variants and 0 <= updated_turn.active_variant_index < len(updated_turn.variants):
                synced_vars = [dict(v) for v in updated_turn.variants]
                synced_vars[updated_turn.active_variant_index] = _extract_turn_variant_snapshot(updated_turn)
                updated_turn = (
                    await self.repo.update_turn(updated_turn.id, variants=synced_vars)
                    or updated_turn
                )

            # 7. 广播最新公开状态与轮次更新同步事件
            if state_schema is not None and state_current is not None:
                await self._emit_state_updated(
                    card_id=card_id,
                    turn_id=updated_turn.id,
                    turn_index=updated_turn.turn_index,
                    schema=state_schema,
                    current=state_current,
                    applied_patches=applied_state_patches,
                    extra_payload={"regenerated": True, "mode": "state_only"},
                )

            await self._emit_turn_completed(
                updated_turn,
                extra_payload={"regenerated": True, "mode": "state_only"},
            )
            return updated_turn

        except AbortError:
            # 用户中途取消时恢复原 State/current.json 保持无损幂等
            await git_tracker.restore_file_from_commit(
                last_turn.post_turn_commit,
                STATE_CURRENT_REL_PATH,
            )
            latest_ref = await self.repo.get_turn(last_turn.id)
            return latest_ref or last_turn

        except asyncio.CancelledError:
            await asyncio.shield(
                git_tracker.restore_file_from_commit(
                    last_turn.post_turn_commit,
                    STATE_CURRENT_REL_PATH,
                )
            )
            raise

        finally:
            if self._abort_events.get(card_id) is abort_event:
                self._abort_events.pop(card_id, None)
            if current_task is not None and self._active_turn_tasks.get(card_id) is current_task:
                self._active_turn_tasks.pop(card_id, None)

    async def select_turn_variant(
        self,
        card_id: str,
        turn_id: str,
        variant_index: int,
    ) -> TurnRecord:
        """在最新一轮的多个重生成候选版本之间无损切换（Swipe < 1 / N >），并经 Git 还原对应状态与世界书快照。"""
        cid = _validate_card_id(card_id)
        card = await self.repo.get_card(cid)
        if card is None:
            raise CardNotFoundError(f"角色卡不存在: {cid}")

        async with self.get_card_lock(cid):
            last_turn = await self.repo.get_latest_turn(cid)
            if last_turn is None or last_turn.id != turn_id:
                raise ValueError("仅支持在当前最新一轮对话上切换重生成版本")
            if last_turn.status == "running":
                raise RuntimeError("当前轮次正在生成中，请待生成完成后再切换版本")
            if not last_turn.variants or len(last_turn.variants) <= 1:
                raise ValueError("当前轮次暂无可切换的候选版本")
            if variant_index < 0 or variant_index >= len(last_turn.variants):
                raise ValueError(f"候选版本序号超出范围: {variant_index}")
            if variant_index == last_turn.active_variant_index:
                return last_turn

            variants_copy = [dict(v) for v in last_turn.variants]
            if (
                last_turn.status == "completed"
                and 0 <= last_turn.active_variant_index < len(variants_copy)
            ):
                variants_copy[last_turn.active_variant_index] = _extract_turn_variant_snapshot(last_turn)

            target = variants_copy[variant_index]
            target_commit = str(target.get("post_turn_commit") or "").strip()
            if not target_commit:
                raise ValueError("目标候选版本缺少有效的 Git 快照标识")

            vfs = self.get_card_vfs(cid)
            git_tracker = await self._ensure_card_git_ready(cid)
            generation = self.bump_card_generation(cid)
            await self.repo.cancel_pending_jobs(
                cid,
                job_types=_MAIN_ONLY_CANCEL_JOB_TYPES,
                retain_turns_through=last_turn.turn_index - 1,
                generation=generation,
            )

            await git_tracker.reset_hard(target_commit)
            await self.restore_card_metadata(cid)
            await self.repo.clear_turn_facts(last_turn.id)
            await MemoryExtractor.restore_retained_facts(
                self.repo, vfs, git_tracker, cid, last_turn.turn_index - 1
            )
            await vfs.rebuild_fts_index()

            raw_snapshot = target.get("role_snapshot")
            restored_snapshot = (
                RoleSnapshot.model_validate(raw_snapshot)
                if isinstance(raw_snapshot, dict)
                else None
            )
            restored_patches = (
                [dict(p) for p in target["state_patches"] if isinstance(p, dict)]
                if isinstance(target.get("state_patches"), list)
                else []
            )
            updated_turn = await self.repo.update_turn(
                last_turn.id,
                director_tier=target.get("director_tier"),
                director_note=target.get("director_note"),
                assistant_content=target.get("assistant_content"),
                tool_trace=target.get("tool_trace") or [],
                pre_turn_commit=str(target.get("pre_turn_commit") or last_turn.pre_turn_commit),
                post_back_commit=str(target.get("post_back_commit") or last_turn.post_back_commit),
                post_turn_commit=target_commit,
                status=str(target.get("status") or "completed"),
                model_used_main=target.get("model_used_main"),
                api_type_used_main=target.get("api_type_used_main"),
                model_used_back=target.get("model_used_back"),
                usage=dict(target.get("usage") or {}),
                state_patches=restored_patches,
                role_snapshot=restored_snapshot,
                variants=variants_copy,
                active_variant_index=variant_index,
            )
            assert updated_turn is not None

            refreshed_card = await self.repo.get_card(cid) or card
            if refreshed_card.state_config.enabled:
                state_schema = await asyncio.to_thread(load_card_state_schema, vfs.card_dir)
                if state_schema is not None:
                    state_current = await asyncio.to_thread(
                        load_card_state_current, vfs.card_dir, state_schema
                    )
                    await self._emit_state_updated(
                        card_id=cid,
                        turn_id=updated_turn.id,
                        turn_index=updated_turn.turn_index,
                        schema=state_schema,
                        current=state_current,
                        applied_patches=restored_patches,
                        extra_payload={
                            "variant_switched": True,
                            "active_variant_index": variant_index,
                        },
                    )

            await self.ws_manager.emit_sync_event(
                self.repo,
                "turn_updated",
                {
                    "card_id": cid,
                    "turn_id": updated_turn.id,
                    "turn_index": updated_turn.turn_index,
                    "reason": "variant_switched",
                    "active_variant_index": variant_index,
                    "variants_count": len(variants_copy),
                },
                card_id=cid,
            )

        if updated_turn.status == "completed":
            await self._invoke_turn_completed_hook(cid, updated_turn.id)
        return updated_turn

    # =========================================================================
    # 时空回退（Rewind 到第 K 轮，支持 K = 0 回到初始空对话状态）
    # =========================================================================

    async def rewind_to_turn(self, card_id: str, target_turn_index: int) -> dict[str, Any]:
        """原子回退指定角色卡的磁盘工作区、SQLite 轮次/压缩、FTS5 索引、在途媒体与排队任务到第 K 轮。"""
        cid = _validate_card_id(card_id)
        if target_turn_index < 0:
            raise ValueError(f"目标回退轮次不能为负数: {target_turn_index}")

        card = await self.repo.get_card(cid)
        if card is None:
            raise CardNotFoundError(f"角色卡不存在: {cid}")

        # 1. 拿锁前立即中断该卡可能运行中的推理或阻塞工具，避免拿锁死等
        self.abort_turn(cid)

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

            # 2. 递增代际号并仅取消 memory_extract / compact / heartbeat，严禁取消 dream 定时任务
            generation = self.bump_card_generation(cid)
            cancelled_jobs = await self.repo.cancel_pending_jobs(
                cid,
                job_types=_REWIND_CANCEL_JOB_TYPES,
                retain_turns_through=target_turn_index,
                generation=generation,
            )

            # 3. 取消该卡补图兜底任务、在途生图任务，并在删除 turns 之前将属于被回退轮次的 pending 媒体置为 failed
            await self._cancel_fallback_image_tasks(cid)
            cancel_media_fn = getattr(self.media_worker, "cancel_card_tasks", None)
            if callable(cancel_media_fn):
                maybe_res = cancel_media_fn(cid)
                if inspect.isawaitable(maybe_res):
                    await maybe_res
            failed_media_records = await self.repo.fail_media_for_rewound_turns(cid, target_turn_index)
            for media_rec in failed_media_records:
                await self.ws_manager.emit_sync_event(
                    self.repo,
                    "media_ready",
                    {
                        "media_id": media_rec.id,
                        "turn_id": media_rec.turn_id,
                        "status": "failed",
                        "error": "所属对话轮次已被时空回退",
                    },
                    card_id=cid,
                )

            # 4. 隐式 Git 原子硬回档并清理未跟踪文件
            commit_sha = await git_tracker.reset_hard(target_commit)
            card = await self.restore_card_metadata(cid)

            # 5. 原子清理后续轮次与失效压缩摘要
            deleted_turns = await self.repo.rewind_turns_and_compactions(cid, target_turn_index)
            await MemoryExtractor.restore_retained_facts(self.repo, vfs, git_tracker, cid, target_turn_index)

            # 5.5 若回退至第 0 轮且 card.yaml 配置了非空 initial_greeting，自动恢复干净的初始开场白轮次
            restored_initial_greeting = False
            if target_turn_index == 0:
                card_meta = await asyncio.to_thread(_read_card_yaml, vfs.card_dir)
                raw_greeting = card_meta.get("initial_greeting")
                if isinstance(raw_greeting, str) and raw_greeting.strip():
                    await self.repo.create_turn(
                        TurnRecord(
                            card_id=cid,
                            turn_index=1,
                            origin="proactive",
                            user_content=[],
                            assistant_content=[{"type": "text", "text": raw_greeting.strip()}],
                            pre_turn_commit=commit_sha,
                            post_back_commit=commit_sha,
                            post_turn_commit=commit_sha,
                            status="completed",
                            role_snapshot=await self.initial_snapshot(card),
                            state_patches=[],
                        )
                    )
                    restored_initial_greeting = True

            # 6. 全量重建该卡 FTS5 索引与回档后的磁盘文件保持严格一致
            reindexed_docs = await vfs.rebuild_fts_index()

            # 7. 回档后立即重建 Frozen System Prompt，并同步重置计数器与未读计数
            refreshed_card = await self.repo.update_card_fields(
                cid,
                turns_since_back=0,
                unread_proactive_count=0,
                ui_unread_proactive_count=0,
            )
            card_for_prefix = refreshed_card or card
            _, updated_card = await ensure_frozen_system_prompt(
                repo=self.repo,
                card=card_for_prefix,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                force_rebuild=True,
                has_image_tools=self.has_main_image_tools(),
            )

            # 7.5 若存在合法 State/schema.json 且开启状态引擎，同步推送回档后的公开状态快照
            if updated_card.state_config.enabled:
                rewound_schema = await asyncio.to_thread(load_card_state_schema, vfs.card_dir)
                if rewound_schema is not None:
                    rewound_current = await asyncio.to_thread(
                        load_card_state_current, vfs.card_dir, rewound_schema
                    )
                    await self._emit_state_updated(
                        card_id=cid,
                        turn_id=None,
                        turn_index=target_turn_index,
                        schema=rewound_schema,
                        current=rewound_current,
                        applied_patches=[],
                        extra_payload={"rewound": True},
                    )

            # 8. 落库并向全端广播 rewound 持久化同步事件
            sync_event = await self.ws_manager.emit_sync_event(
                self.repo,
                "rewound",
                {
                    "card_id": cid,
                    "target_turn_index": target_turn_index,
                    "deleted_turns": deleted_turns,
                    "cancelled_jobs": cancelled_jobs,
                    "failed_media": len(failed_media_records),
                    "commit_sha": commit_sha,
                    "generation": generation,
                    "frozen_prompt_version": updated_card.frozen_prompt_version,
                    "restored_initial_greeting": restored_initial_greeting,
                },
                card_id=cid,
            )

            result = {
                "card_id": cid,
                "target_turn_index": target_turn_index,
                "deleted_turns": deleted_turns,
                "cancelled_jobs": cancelled_jobs,
                "failed_media": len(failed_media_records),
                "reindexed_docs": reindexed_docs,
                "commit_sha": commit_sha,
                "generation": generation,
                "frozen_prompt_version": updated_card.frozen_prompt_version,
                "restored_initial_greeting": restored_initial_greeting,
                "seq_id": sync_event.seq_id,
            }

        # 9. 锁外触发可选回调（供 main.py 注入 scheduler 重排 heartbeat）
        await self._invoke_card_rewound_hook(cid)
        return result
