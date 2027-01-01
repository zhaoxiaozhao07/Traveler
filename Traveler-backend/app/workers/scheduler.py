"""SQLite 持久化空闲守护调度循环与 Heartbeat 主动消息调度器（IdleScheduler）。

职责：
1. 基于 SQLite scheduled_jobs 表实现重启不丢任务的持久化调度循环：
   - 启动时调用 recover_stale_running_jobs() 恢复崩溃僵尸任务，并幂等补齐所有卡片的 dream / heartbeat 任务；
   - 停机时置 draining 标记，唤醒并等待在途任务自然收口，防止 WAL 损坏。
2. 统一分发 memory_extract / compact / dream / heartbeat 四类后台作业：
   - memory_extract：对话后双视角增量记忆提取；
   - compact：实时止损上下文压缩；
   - dream：每日凌晨 2:00 离线记忆沉淀，支持 15 分钟活跃礼让顺延与 croniter 次日重排；
   - heartbeat：严格执行 3 道代码级门禁（启用与空闲时长、跨午夜勿扰时段、连续未读熔断），
     全通过后持单卡锁唤醒 BackAgent 决策，按需经 MediaWorker 配图（遵循冷却），
     再由 ProactiveTurnRunner 落库推送，无论 SKIP/SEND 均在随机区间重排下次倒计时。
3. 瞬态异常支持最多 3 次指数退避重试（payload 记录 retry_count），超限记 failed（Cron 任务推至下一周期）。
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import random
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, tzinfo
from typing import Any, Literal, Protocol

from croniter import croniter

from app.config import Settings
from app.db.models import (
    CardRecord,
    HeartbeatConfig,
    ScheduledJobRecord,
    TurnRecord,
    has_effective_reference_image,
    now_ts,
)
from app.db.repositories import Repository
from app.engine.context_assembler import select_preferred_image_tool
from app.sandbox.image_schema import (
    ensure_required_negative_prompt,
    strip_managed_reference_image_params,
)
from app.sandbox.vfs import CardVFS
from app.transport.ws_manager import WSManager
from app.workers.compactor import ContextCompactor
from app.workers.dreamer import MemoryDreamer, oldest_unarchived_past_daily_date
from app.workers.media_worker import MediaWorker
from app.workers.memory_extractor import CardRuntimeProtocol, MemoryExtractor

logger = logging.getLogger(__name__)

# 瞬态异常最多热重试次数与阶梯退避秒数（1 分钟 / 5 分钟 / 15 分钟）
MAX_JOB_RETRIES = 3
RETRY_BACKOFF_SECONDS: tuple[int, ...] = (60, 300, 900)
MAX_ERROR_HISTORY_ENTRIES = 20
# 周期性清理过期终态任务的默认间隔（1 小时）
PRUNE_TERMINAL_JOBS_INTERVAL_SECONDS = 3600
# Heartbeat 配图动态匹配 MCP 工具提示词参数名的优先候选序列
_IMAGE_PROMPT_PARAM_CANDIDATES: tuple[str, ...] = (
    "prompt",
    "image_prompt",
    "description",
    "caption",
    "text",
    "query",
    "input",
)


def build_image_tool_arguments(tool: Any, image_prompt: str) -> dict[str, Any]:
    """根据 MCP 生图工具的 input_schema 动态匹配提示词参数名，并补齐必填反向提示词。"""
    raw_schema = getattr(tool, "input_schema", None)
    schema = (
        strip_managed_reference_image_params(raw_schema)
        if isinstance(raw_schema, dict)
        else raw_schema
    )
    matched: dict[str, Any] = {"prompt": image_prompt}
    if isinstance(schema, dict):
        props = schema.get("properties")
        if isinstance(props, dict) and props:
            # 1. 优先匹配常见提示词字段名（保留 schema 原始大小写）
            lower_to_orig = {str(k).lower(): str(k) for k in props.keys()}
            found = False
            for candidate in _IMAGE_PROMPT_PARAM_CANDIDATES:
                if candidate in lower_to_orig:
                    matched = {lower_to_orig[candidate]: image_prompt}
                    found = True
                    break

            # 2. 次优匹配 required 中的首个字符串字段
            if not found:
                required = schema.get("required")
                if isinstance(required, list):
                    for req_key in required:
                        if isinstance(req_key, str) and req_key in props:
                            spec = props.get(req_key)
                            if isinstance(spec, dict) and spec.get("type") in (None, "string"):
                                matched = {req_key: image_prompt}
                                found = True
                                break

            # 3. 兜底匹配任意首个字符串类型字段
            if not found:
                for prop_name, spec in props.items():
                    if isinstance(spec, dict) and spec.get("type") == "string":
                        matched = {str(prop_name): image_prompt}
                        break

    return ensure_required_negative_prompt(raw_schema if isinstance(raw_schema, dict) else None, matched)


def _supports_kwarg(fn: Callable[..., Any], kwarg_name: str) -> bool:
    """检查可调用对象是否支持指定关键字参数或 **kwargs。"""
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return True
        if param.name == kwarg_name and param.kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        ):
            return True
    return False


def _append_error_history(
    payload: dict[str, Any],
    *,
    attempt: int,
    now: int,
    error_type: str,
    message: str,
) -> dict[str, Any]:
    """向任务 payload 追加结构化失败审计记录（保留最近 MAX_ERROR_HISTORY_ENTRIES 条）。"""
    raw_hist = payload.get("error_history")
    history = [dict(item) for item in raw_hist if isinstance(item, dict)] if isinstance(raw_hist, list) else []
    history.append(
        {
            "attempt": attempt,
            "at": now,
            "error_type": error_type,
            "message": message[:500],
        }
    )
    if len(history) > MAX_ERROR_HISTORY_ENTRIES:
        history = history[-MAX_ERROR_HISTORY_ENTRIES:]

    total_failures = int(payload.get("total_failures", 0) or 0) + 1
    return {
        **payload,
        "error_history": history,
        "total_failures": total_failures,
        "last_failed_at": now,
    }


class HeartbeatDeciderProtocol(Protocol):
    """Heartbeat 主动消息导演决策协作者协议（由应用层注入 BackAgentExecutor）。"""

    async def run_heartbeat_decision(
        self,
        card: CardRecord,
        vfs: CardVFS,
        active_turns: list[TurnRecord],
        *,
        allow_image: bool = False,
    ) -> Any:
        """执行 Heartbeat 决策，返回包含 action/note/request_image/image_prompt/model_used 属性的对象。"""
        ...


class ProactiveTurnRunnerProtocol(Protocol):
    """主动消息回合执行协作者协议（由应用层注入 TurnOrchestrator）。"""

    async def run_proactive_turn(
        self,
        card_id: str,
        *,
        director_note: str,
        model_used_back: str | None = None,
        media_id: str | None = None,
        lock_held: bool = False,
    ) -> TurnRecord:
        """执行主动消息回合落库、更新未读计数并推送同步事件。"""
        ...


def _parse_hhmm(value: str) -> tuple[int, int]:
    """解析 'HH:MM' 时间字符串并返回 (hour, minute)，非法格式抛出 ValueError。"""
    raw = (value or "").strip()
    parts = raw.split(":")
    if len(parts) != 2:
        raise ValueError(f"非法时间格式（期望 HH:MM）: {value!r}")
    hour = int(parts[0])
    minute = int(parts[1])
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        raise ValueError(f"时间超出有效范围（00:00–23:59）: {value!r}")
    return hour, minute


def is_in_quiet_hours(dt: datetime, quiet_start: str, quiet_end: str) -> bool:
    """判断给定时刻 dt 是否落在勿扰时段 [quiet_start, quiet_end) 内。

    同时支持常规当日时段（如 01:00-06:00）与跨午夜时段（如 23:00-08:00）；
    起止时间相同时视为关闭勿扰，返回 False。
    """
    start_h, start_m = _parse_hhmm(quiet_start)
    end_h, end_m = _parse_hhmm(quiet_end)
    start_min = start_h * 60 + start_m
    end_min = end_h * 60 + end_m
    if start_min == end_min:
        return False

    cur_min = dt.hour * 60 + dt.minute
    if start_min < end_min:
        return start_min <= cur_min < end_min
    # 跨午夜区间：当日 >= quiet_start 或次日 < quiet_end
    return cur_min >= start_min or cur_min < end_min


def next_quiet_end_timestamp(dt: datetime, quiet_start: str, quiet_end: str) -> int:
    """计算从给定时刻 dt 起下一次勿扰结束（quiet_end）的 Unix 时间戳（秒）。"""
    _parse_hhmm(quiet_start)
    end_h, end_m = _parse_hhmm(quiet_end)

    candidate = dt.replace(hour=end_h, minute=end_m, second=0, microsecond=0)
    if candidate <= dt:
        candidate += timedelta(days=1)
    return int(candidate.timestamp())


def _next_cron_timestamp(cron_expr: str, base_epoch: int, tz: tzinfo | None = None) -> int:
    """使用 croniter 计算严格晚于 base_epoch 的下一次 Cron 执行时间戳（秒）。"""
    base_dt = (
        datetime.fromtimestamp(base_epoch, tz=tz)
        if tz is not None
        else datetime.fromtimestamp(base_epoch)
    )
    itr = croniter(cron_expr, base_dt)
    next_dt = itr.get_next(datetime)
    return int(next_dt.timestamp())


class IdleScheduler:
    """SQLite 持久化空闲后台调度循环与 Heartbeat 主动消息控制器。"""

    def __init__(
        self,
        settings: Settings,
        repo: Repository,
        runtime: CardRuntimeProtocol,
        memory_extractor: MemoryExtractor,
        compactor: ContextCompactor,
        dreamer: MemoryDreamer,
        media_worker: MediaWorker | None,
        ws_manager: WSManager,
        heartbeat_decider: HeartbeatDeciderProtocol | None = None,
        proactive_runner: ProactiveTurnRunnerProtocol | None = None,
        *,
        tz: tzinfo | None = None,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.runtime = runtime
        self.memory_extractor = memory_extractor
        self.compactor = compactor
        self.dreamer = dreamer
        self.media_worker = media_worker
        self.ws_manager = ws_manager
        self.heartbeat_decider = heartbeat_decider
        self.proactive_runner = proactive_runner
        self._tz = tz

        self._running = False
        self._draining = False
        self._loop_task: asyncio.Task[None] | None = None
        self._wakeup_event = asyncio.Event()
        self._in_flight_tasks: set[asyncio.Task[Any]] = set()
        self._card_dispatch_locks: dict[str, asyncio.Lock] = {}
        self._last_prune_at: int = 0
        self._prune_interval_seconds: int = PRUNE_TERMINAL_JOBS_INTERVAL_SECONDS

    @property
    def is_running(self) -> bool:
        """返回调度循环当前是否处于活跃运行态。"""
        return self._running and not self._draining

    def _epoch_to_datetime(self, epoch: int) -> datetime:
        if self._tz is not None:
            return datetime.fromtimestamp(epoch, tz=self._tz)
        return datetime.fromtimestamp(epoch)

    @staticmethod
    def _sample_idle_seconds(cfg: HeartbeatConfig) -> int:
        """在 [min_idle_min, max_idle_min] 区间内随机采样下一次空闲等待秒数。"""
        min_sec = max(60, cfg.min_idle_min * 60)
        max_sec = max(min_sec, cfg.max_idle_min * 60)
        return random.randint(min_sec, max_sec)

    async def start(self) -> None:
        """启动调度器：先恢复崩溃僵尸任务，补齐各卡守护任务，再启动后台轮询循环。"""
        if self._running:
            return
        self._draining = False
        self._wakeup_event.clear()

        recovered = await self.repo.recover_stale_running_jobs()
        if recovered:
            logger.info("调度器启动：已恢复 %d 条上次异常退出的 running 僵尸任务", recovered)

        cards = await self.repo.list_cards()
        for card in cards:
            await self.ensure_dream_job(card.id)
            await self.ensure_heartbeat_job(card)

        await self._recover_critical_gaps(cards)
        await self._maybe_prune_terminal_jobs(now_ts())

        self._running = True
        self._loop_task = asyncio.create_task(self._poll_loop(), name="idle-scheduler-loop")

    async def _find_missed_dream_window_oldest_date(self, card: CardRecord, now: int) -> Any:
        """检查角色卡是否存在已错过其预定首次 Cron 做梦窗口（超出 5 分钟以上）的跨天未归档旧日志。"""
        if not card.dream_config.enabled:
            return None
        try:
            card_dir = self.runtime.get_card_vfs(card.id).card_dir
            now_dt = self._epoch_to_datetime(now)
            today_date = now_dt.date()
            oldest_date = await asyncio.to_thread(oldest_unarchived_past_daily_date, card_dir, today_date)
        except Exception:
            return None
        if oldest_date is None:
            return None

        effective_cron = (
            (card.dream_config.cron_expr or "").strip()
            or (self.settings.default_dream_cron or "").strip()
            or "0 2 * * *"
        )
        oldest_end_dt = datetime(
            oldest_date.year,
            oldest_date.month,
            oldest_date.day,
            23,
            59,
            59,
            tzinfo=self._tz,
        )
        expected_dream_ts = _next_cron_timestamp(
            effective_cron,
            int(oldest_end_dt.timestamp()),
            tz=self._tz,
        )
        if now < expected_dream_ts + 300:
            return None
        return oldest_date

    async def _maybe_promote_dream_catchup(
        self,
        card: CardRecord,
        *,
        now: int,
        delay_seconds: int = 45,
    ) -> ScheduledJobRecord | None:
        """若桌面非常驻场景错过了凌晨 Cron 窗口且磁盘遗留了跨天未归档旧 daily 日志，自动安排静默补做梦。"""
        oldest_date = await self._find_missed_dream_window_oldest_date(card, now)
        if oldest_date is None:
            return None

        await self.ensure_dream_job(card.id, now_epoch=now)
        dream_jobs = await self.repo.list_jobs(card_id=card.id, job_type="dream")
        if any(j.status == "running" for j in dream_jobs):
            return None

        pending_jobs = [j for j in dream_jobs if j.status == "pending"]
        if not pending_jobs:
            return None
        dj = pending_jobs[0]
        target_run_at = now + max(5, int(delay_seconds))
        already_desktop_catchup = bool(dj.payload.get("desktop_catchup", False))
        if already_desktop_catchup and dj.run_at <= target_run_at + 15:
            return dj

        new_payload = {**dj.payload, "needs_catchup": True, "desktop_catchup": True}
        next_run_at = min(dj.run_at, target_run_at)
        await self._reschedule_with_payload(
            dj.id,
            next_run_at,
            payload=new_payload,
            last_error=dj.last_error,
            cron_expr=dj.cron_expr,
        )
        logger.info(
            "检测到角色卡 %s 存在错过定时窗口的跨天未归档日志（最早 %s），已安排 %ds 后静默补做梦（job_id=%s）",
            card.id,
            oldest_date.isoformat(),
            max(0, next_run_at - now),
            dj.id,
        )
        return await self.repo.get_job(dj.id)

    async def _recover_critical_gaps(self, cards: list[CardRecord]) -> None:
        """启动时巡检关键任务（做梦 / 跨天未归档旧日志 / 上下文压缩）是否存在遗漏或断档，自动安排续跑。"""
        now = now_ts()
        for card in cards:
            # 1. 若卡片存在待补跑（needs_catchup）的定时做梦任务，或磁盘遗留跨天未归档旧日志，自动提前补跑
            if card.dream_config.enabled:
                promoted = await self._maybe_promote_dream_catchup(card, now=now, delay_seconds=45)
                if promoted is None:
                    dream_jobs = await self.repo.list_jobs(card_id=card.id, job_type="dream", status="pending")
                    for dj in dream_jobs:
                        if dj.payload.get("needs_catchup") and dj.run_at > now + 60:
                            await self._reschedule_with_payload(
                                dj.id,
                                now + 60,
                                payload=dict(dj.payload),
                                last_error=dj.last_error,
                                cron_expr=dj.cron_expr,
                            )
                            logger.info("调度器启动巡检：检测到卡片 %s 有待补跑的做梦任务 %s，已提前至 60s 后补跑", card.id, dj.id)

            # 2. 若卡片存在失败的上下文压缩任务且当前仍超阈值、且无在途/待执行压缩任务，自动补排新任务不断档
            compact_jobs = await self.repo.list_jobs(card_id=card.id, job_type="compact")
            has_active_compact = any(j.status in ("pending", "running") for j in compact_jobs)
            has_failed_compact = any(j.status == "failed" for j in compact_jobs)
            if has_failed_compact and not has_active_compact:
                try:
                    needs_compact, est_tokens, threshold = await self.compactor.should_compact(card.id)
                except Exception:
                    needs_compact, est_tokens, threshold = False, 0, 0
                if needs_compact:
                    await self.repo.create_job(
                        ScheduledJobRecord(
                            card_id=card.id,
                            job_type="compact",
                            run_at=now + 30,
                            status="pending",
                            payload={
                                "auto_gap_recovery": True,
                                "estimated_tokens": est_tokens,
                                "threshold": threshold,
                                "retry_count": 0,
                            },
                        )
                    )
                    logger.info("调度器启动巡检：检测到卡片 %s 上下文仍超阈值且此前压缩失败，已自动补排续跑任务", card.id)

    async def stop(self, *, timeout: float = 10.0) -> None:
        """优雅停机：置 draining 停止领新任务，等待在途任务收口，防止 WAL 损坏。"""
        self._draining = True
        self._running = False
        self._wakeup_event.set()

        loop_task = self._loop_task
        self._loop_task = None
        if loop_task is not None and not loop_task.done():
            try:
                await asyncio.wait_for(loop_task, timeout=timeout)
            except TimeoutError:
                logger.warning("调度器主循环在 %.1fs 内未退出，主动取消", timeout)
                loop_task.cancel()
                try:
                    await loop_task
                except BaseException:
                    pass
            except asyncio.CancelledError:
                pass

        # 确保任何外派在途协程也完全退出后再释放控制权
        pending = [t for t in list(self._in_flight_tasks) if not t.done()]
        if pending:
            done, still_pending = await asyncio.wait(pending, timeout=timeout)
            _ = done
            for task in still_pending:
                task.cancel()
            if still_pending:
                await asyncio.gather(*still_pending, return_exceptions=True)

    async def _poll_loop(self) -> None:
        """后台轮询主循环：周期检查到期任务，支持新任务入队时提前唤醒。"""
        interval = max(0.05, float(self.settings.scheduler_poll_interval_seconds))
        while self._running and not self._draining:
            try:
                await self.tick_once()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.exception("调度器轮询周期发生未预期异常: %s", exc)

            if self._draining or not self._running:
                break

            try:
                await asyncio.wait_for(self._wakeup_event.wait(), timeout=interval)
            except TimeoutError:
                pass
            finally:
                self._wakeup_event.clear()

    # =========================================================================
    # 便捷入队与守护任务维护接口
    # =========================================================================

    async def schedule_post_turn_jobs(
        self,
        card_id: str,
        turn_id: str,
        *,
        now_epoch: int | None = None,
    ) -> dict[str, Any]:
        """前台对话完成后调用：入队记忆提取、按阈值入队压缩、重置 Heartbeat 随机倒计时。"""
        now = now_epoch if now_epoch is not None else now_ts()
        generation = self.runtime.get_card_generation(card_id)
        turn = await self.repo.get_turn(turn_id)

        mem_job = await self.repo.create_job(
            ScheduledJobRecord(
                card_id=card_id,
                job_type="memory_extract",
                run_at=now,
                status="pending",
                payload={
                    "turn_id": turn_id,
                    "generation": generation,
                    "source_commit": turn.post_turn_commit if turn else None,
                    "retry_count": 0,
                },
            )
        )

        compact_job_id: str | None = None
        needs_compact, est_tokens, threshold = await self.compactor.should_compact(card_id)
        if needs_compact:
            existing_compact = [
                j
                for j in await self.repo.list_jobs(card_id=card_id, job_type="compact")
                if j.status in ("pending", "running")
            ]
            if not existing_compact:
                compact_job = await self.repo.create_job(
                    ScheduledJobRecord(
                        card_id=card_id,
                        job_type="compact",
                        run_at=now,
                        status="pending",
                        payload={
                            "trigger_turn_id": turn_id,
                            "estimated_tokens": est_tokens,
                            "threshold": threshold,
                            "retry_count": 0,
                        },
                    )
                )
                compact_job_id = compact_job.id

        heartbeat_job_id: str | None = None
        card = await self.repo.get_card(card_id)
        # 主动发送由当前心跳任务自己重排，不能额外创建重复心跳。
        if card is not None and (not turn or turn.origin != "proactive"):
            hb_job = await self.ensure_heartbeat_job(card, reset_existing=True, now_epoch=now)
            heartbeat_job_id = hb_job.id if hb_job is not None else None
        if card is not None and card.dream_config.enabled:
            await self._maybe_promote_dream_catchup(card, now=now, delay_seconds=45)

        self._wakeup_event.set()
        return {
            "memory_job_id": mem_job.id,
            "compact_job_id": compact_job_id,
            "heartbeat_job_id": heartbeat_job_id,
            "needs_compact": needs_compact,
            "estimated_tokens": est_tokens,
            "threshold_tokens": threshold,
        }

    async def ensure_dream_job(
        self,
        card_id: str,
        cron_expr: str | None = None,
        *,
        now_epoch: int | None = None,
    ) -> ScheduledJobRecord | None:
        """确保角色卡存在按 croniter 排期的每日 Dreamer 任务（关闭开关时自动取消 pending 任务）。"""
        card = await self.repo.get_card(card_id)
        if card is not None and not card.dream_config.enabled:
            await self.repo.cancel_pending_jobs(card_id, job_types=["dream"])
            return None

        arg_cron = (cron_expr or "").strip() if cron_expr is not None else ""
        card_cron = (card.dream_config.cron_expr or "").strip() if card is not None else ""
        default_cron = (self.settings.default_dream_cron or "").strip()
        effective_cron = arg_cron or card_cron or default_cron or "0 2 * * *"

        existing = await self.repo.list_jobs(card_id=card_id, job_type="dream")
        active = [j for j in existing if j.status in ("pending", "running")]

        if active:
            pending_active = [j for j in active if j.status == "pending"]
            if pending_active:
                current = pending_active[0]
                if current.cron_expr == effective_cron:
                    return current
                await self.repo.cancel_pending_jobs(card_id, job_types=["dream"])
            else:
                # 仅有正在执行中的任务时，同步更新其 cron_expr，待其执行完毕按新周期重排
                current = active[0]
                if current.cron_expr != effective_cron:
                    await self._update_job_cron_expr(current.id, effective_cron)
                    current = current.model_copy(update={"cron_expr": effective_cron})
                return current

        base_now = now_epoch if now_epoch is not None else now_ts()
        next_run_at = _next_cron_timestamp(effective_cron, base_now, tz=self._tz)
        return await self.repo.create_job(
            ScheduledJobRecord(
                card_id=card_id,
                job_type="dream",
                run_at=next_run_at,
                cron_expr=effective_cron,
                status="pending",
                payload={"retry_count": 0},
            )
        )

    async def _is_heartbeat_activated(self, card: CardRecord) -> bool:
        """判定角色卡是否已由用户主动发起过对话；仅建卡/开场白未聊过时不激活主动消息策略。"""
        if card.last_user_activity_at > 0:
            return True
        has_user_turn_fn = getattr(self.repo, "has_user_turn", None)
        if callable(has_user_turn_fn):
            return bool(await has_user_turn_fn(card.id))
        return False

    async def ensure_heartbeat_job(
        self,
        card: CardRecord,
        *,
        reset_existing: bool = False,
        now_epoch: int | None = None,
    ) -> ScheduledJobRecord | None:
        """根据角色卡 heartbeat_config 维护主动消息倒计时任务（未开启或用户从未发起对话时取消旧 pending 任务）。"""
        cfg = card.heartbeat_config
        if not cfg.enabled or not await self._is_heartbeat_activated(card):
            await self.repo.cancel_pending_jobs(card.id, job_types=["heartbeat"])
            return None

        if reset_existing:
            await self.repo.cancel_pending_jobs(card.id, job_types=["heartbeat"])
        else:
            existing = await self.repo.list_jobs(card_id=card.id, job_type="heartbeat")
            active = [j for j in existing if j.status in ("pending", "running")]
            if active:
                return active[0]

        base_now = now_epoch if now_epoch is not None else now_ts()
        delay_sec = self._sample_idle_seconds(cfg)
        return await self.repo.create_job(
            ScheduledJobRecord(
                card_id=card.id,
                job_type="heartbeat",
                run_at=base_now + delay_sec,
                status="pending",
                payload={"retry_count": 0},
            )
        )

    # =========================================================================
    # 单步确定性调度分发（核心执行路径）
    # =========================================================================

    def _get_card_dispatch_lock(self, group_key: str) -> asyncio.Lock:
        """获取按卡片隔离的派发串行锁，保证同卡片任务不并发、不同卡片并行执行。"""
        lock = self._card_dispatch_locks.get(group_key)
        if lock is None:
            lock = asyncio.Lock()
            self._card_dispatch_locks[group_key] = lock
        return lock

    async def _maybe_prune_terminal_jobs(self, now: int) -> int:
        """按周期安全清理过期的终态调度任务，防止 scheduled_jobs 表长期膨胀。"""
        if self._last_prune_at > 0 and (now - self._last_prune_at) < self._prune_interval_seconds:
            return 0
        prune_fn = getattr(self.repo, "prune_terminal_jobs", None)
        if not callable(prune_fn):
            return 0
        self._last_prune_at = now
        try:
            pruned = await prune_fn()
            if pruned:
                logger.info("调度器周期清理：已移除 %d 条过期终态调度任务", pruned)
            return int(pruned or 0)
        except Exception as exc:
            logger.warning("周期清理过期终态调度任务失败（跳过不影响调度）: %s", exc)
            return 0

    def _track_in_flight(self, coro: Awaitable[Any], *, name: str) -> asyncio.Task[Any]:
        """创建并登记在途调度 Task 至 _in_flight_tasks，受 stop() 优雅排空保护。"""
        task: asyncio.Task[Any] = asyncio.create_task(coro, name=name)  # type: ignore[arg-type]
        self._in_flight_tasks.add(task)
        task.add_done_callback(self._in_flight_tasks.discard)
        return task

    async def tick_once(self, *, now_epoch: int | None = None) -> int:
        """原子抢占到期任务并按 card_id 隔离并发派发（同卡串行、异卡并行），受 _in_flight_tasks 追踪。"""
        if self._draining:
            return 0

        explicit_now = now_epoch is not None
        now = now_epoch if now_epoch is not None else now_ts()
        await self._maybe_prune_terminal_jobs(now)

        due_jobs = await self.repo.claim_due_jobs(now)
        if not due_jobs:
            return 0

        # 按 card_id 分组：同卡片严格串行，不同卡片之间并发派发
        grouped: dict[str, list[ScheduledJobRecord]] = {}
        for job in due_jobs:
            group_key = job.card_id if job.card_id else f"__global__:{job.id}"
            grouped.setdefault(group_key, []).append(job)

        async def _run_card_group(group_key: str, jobs: list[ScheduledJobRecord]) -> None:
            dispatch_lock = self._get_card_dispatch_lock(group_key)
            async with dispatch_lock:
                for item in jobs:
                    await self._execute_job(item, now, explicit_now=explicit_now)

        tasks = [
            self._track_in_flight(
                _run_card_group(gkey, jobs),
                name=f"sched-group-{gkey}",
            )
            for gkey, jobs in grouped.items()
        ]
        await asyncio.gather(*tasks)
        return len(due_jobs)

    async def _update_job_cron_expr(self, job_id: str, cron_expr: str) -> None:
        """原地更新任务的 cron_expr 字段。"""
        db = getattr(self.repo, "db", None)
        if db is not None and hasattr(db, "execute_write"):
            await db.execute_write(
                """
                UPDATE scheduled_jobs
                SET cron_expr = ?, updated_at = ?
                WHERE id = ?
                """,
                (cron_expr, now_ts(), job_id),
            )

    async def _reschedule_with_payload(
        self,
        job_id: str,
        next_run_at: int,
        *,
        payload: dict[str, Any],
        last_error: str | None = None,
        cron_expr: str | None = None,
    ) -> None:
        """更新任务的 run_at、payload_json、可选 cron_expr 与 last_error 并重置为 pending。"""
        db = getattr(self.repo, "db", None)
        if db is not None and hasattr(db, "execute_write"):
            if cron_expr is not None:
                await db.execute_write(
                    """
                    UPDATE scheduled_jobs
                    SET status = 'pending',
                        run_at = ?,
                        cron_expr = ?,
                        payload_json = ?,
                        last_error = ?,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        next_run_at,
                        cron_expr,
                        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                        last_error,
                        now_ts(),
                        job_id,
                    ),
                )
            else:
                await db.execute_write(
                    """
                    UPDATE scheduled_jobs
                    SET status = 'pending',
                        run_at = ?,
                        payload_json = ?,
                        last_error = ?,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        next_run_at,
                        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                        last_error,
                        now_ts(),
                        job_id,
                    ),
                )
        else:
            await self.repo.reschedule_job(job_id, next_run_at, last_error=last_error)

    async def _finish_with_payload(
        self,
        job_id: str,
        *,
        status: str = "done",
        payload: dict[str, Any],
        last_error: str | None = None,
    ) -> None:
        """将任务标记为终态（done / cancelled / failed）并保留完整 payload 审计记录。"""
        db = getattr(self.repo, "db", None)
        if db is not None and hasattr(db, "execute_write"):
            await db.execute_write(
                """
                UPDATE scheduled_jobs
                SET status = ?,
                    payload_json = ?,
                    last_error = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    status,
                    json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                    last_error,
                    now_ts(),
                    job_id,
                ),
            )
        else:
            await self.repo.finish_job(job_id, status=status, last_error=last_error)  # type: ignore[arg-type]

    async def _fail_with_payload(
        self,
        job_id: str,
        *,
        payload: dict[str, Any],
        last_error: str,
    ) -> None:
        """将重试超限任务标记为 failed 并落盘最新 payload_json（含 retry_count 与 error_history）。"""
        await self._finish_with_payload(
            job_id,
            status="failed",
            payload=payload,
            last_error=last_error,
        )

    async def enqueue_recovery_job(
        self,
        card_id: str,
        job_type: Literal["dream", "compact", "memory_extract"],
        *,
        error_message: str,
        error_type: str = "RuntimeError",
        extra_payload: dict[str, Any] | None = None,
        delay_seconds: int = 60,
        now_epoch: int | None = None,
    ) -> ScheduledJobRecord:
        """手动或关键操作失败时自动入队持久化补偿重试任务，记录首次失败并保证后续不断不漏。"""
        now = now_epoch if now_epoch is not None else now_ts()
        run_at = now + max(10, int(delay_seconds))
        err_line = f"{error_type}: {error_message}" if error_type and not error_message.startswith(f"{error_type}:") else error_message

        # 若已存在同卡片同类型的待执行补偿任务，合并追加失败历史并提前执行时间
        existing = await self.repo.list_jobs(card_id=card_id, job_type=job_type, status="pending")
        recovery_candidates = [j for j in existing if j.payload.get("manual_recovery") or j.cron_expr is None]
        if recovery_candidates:
            target = recovery_candidates[0]
            updated_payload = _append_error_history(
                {**target.payload, **(extra_payload or {}), "manual_recovery": True, "retry_count": 0},
                attempt=int(target.payload.get("total_failures", 0) or 0) + 1,
                now=now,
                error_type=error_type,
                message=error_message,
            )
            next_run = min(target.run_at, run_at)
            await self._reschedule_with_payload(
                target.id,
                next_run,
                payload=updated_payload,
                last_error=err_line,
            )
            self._wakeup_event.set()
            refreshed = await self.repo.get_job(target.id)
            return refreshed or target

        base_payload: dict[str, Any] = {
            **(extra_payload or {}),
            "manual_recovery": True,
            "retry_count": 0,
        }
        audited_payload = _append_error_history(
            base_payload,
            attempt=1,
            now=now,
            error_type=error_type,
            message=error_message,
        )
        created = await self.repo.create_job(
            ScheduledJobRecord(
                card_id=card_id,
                job_type=job_type,
                run_at=run_at,
                cron_expr=None,
                status="pending",
                payload=audited_payload,
                last_error=err_line,
            )
        )
        self._wakeup_event.set()
        logger.warning(
            "关键任务 %s (card=%s) 执行失败，已自动创建持久化补偿重试任务 %s（%ds 后续跑）: %s",
            job_type,
            card_id,
            created.id,
            max(10, int(delay_seconds)),
            err_line,
        )
        return created

    async def retry_job(
        self,
        job_id: str,
        *,
        run_now: bool = False,
        now_epoch: int | None = None,
    ) -> ScheduledJobRecord:
        """重置指定任务的重试计数并立即重新入队；若 run_now=True 则原子抢占并同步执行一次。"""
        job = await self.repo.get_job(job_id)
        if job is None:
            raise LookupError(f"调度任务不存在: {job_id}")
        if job.status == "running":
            raise RuntimeError(f"任务 {job_id} 正在运行中，请稍候")

        explicit_now = now_epoch is not None
        now = now_epoch if now_epoch is not None else now_ts()
        reset_payload = {**job.payload, "retry_count": 0, "manual_retry_at": now}

        if run_now:
            # 通过数据库事务原子抢占为 running，彻底消除与轮询循环双跑竞态
            claimed = await self.repo.claim_job_for_immediate_retry(
                job.id,
                new_payload=reset_payload,
            )
            if claimed is None:
                refreshed_check = await self.repo.get_job(job.id)
                if refreshed_check is None:
                    raise LookupError(f"调度任务不存在: {job_id}")
                raise RuntimeError(
                    f"任务 {job_id} 当前状态为 {refreshed_check.status}，无法原子抢占立即重试"
                )
            group_key = claimed.card_id if claimed.card_id else f"__global__:{claimed.id}"

            async def _run_immediate() -> None:
                dispatch_lock = self._get_card_dispatch_lock(group_key)
                async with dispatch_lock:
                    await self._execute_job(claimed, now, explicit_now=explicit_now)

            task = self._track_in_flight(_run_immediate(), name=f"sched-retry-{claimed.id}")
            await task
        else:
            await self._reschedule_with_payload(
                job.id,
                now,
                payload=reset_payload,
                last_error=job.last_error,
                cron_expr=job.cron_expr,
            )
            self._wakeup_event.set()

        latest = await self.repo.get_job(job.id)
        assert latest is not None
        return latest

    async def retry_failed_jobs(
        self,
        *,
        card_id: str | None = None,
        job_type: Any = None,
        now_epoch: int | None = None,
    ) -> list[ScheduledJobRecord]:
        """批量唤醒并重置所有失败任务，确保关键任务不断档。"""
        failed_jobs = await self.repo.list_jobs(card_id=card_id, job_type=job_type, status="failed")
        now = now_epoch if now_epoch is not None else now_ts()
        retried: list[ScheduledJobRecord] = []
        for job in failed_jobs:
            reset_payload = {**job.payload, "retry_count": 0, "manual_retry_at": now}
            await self._reschedule_with_payload(
                job.id,
                now,
                payload=reset_payload,
                last_error=job.last_error,
                cron_expr=job.cron_expr,
            )
            refreshed = await self.repo.get_job(job.id)
            if refreshed is not None:
                retried.append(refreshed)
        if retried:
            self._wakeup_event.set()
        return retried

    async def _execute_job(
        self,
        job: ScheduledJobRecord,
        now: int,
        *,
        explicit_now: bool = False,
    ) -> None:
        """分发单个已抢占任务，并统一处理瞬态错误退避重试。"""
        try:
            if job.job_type == "memory_extract":
                await self._run_memory_extract_job(job)
            elif job.job_type == "compact":
                await self._run_compact_job(job)
            elif job.job_type == "dream":
                await self._run_dream_job(job, now)
            elif job.job_type == "heartbeat":
                await self._run_heartbeat_job(job, now, explicit_now=explicit_now)
            else:
                logger.warning("未知的调度任务类型 %s（job_id=%s），直接标记完成", job.job_type, job.id)
                await self.repo.finish_job(job.id, status="done")
        except asyncio.CancelledError:
            # 停机取消时交由启动恢复或直接重抛
            raise
        except Exception as exc:
            await self._handle_job_failure(job, now, exc)

    async def _handle_job_failure(self, job: ScheduledJobRecord, now: int, exc: Exception) -> None:
        """瞬态异常阶梯退避重试（最多 3 次）并记录完整失败审计历史；Cron 周期任务标待补跑后推至下一周期。"""
        err_msg = f"{exc.__class__.__name__}: {exc}"
        retry_count = int(job.payload.get("retry_count", 0))
        audited_payload = _append_error_history(
            dict(job.payload),
            attempt=retry_count + 1,
            now=now,
            error_type=exc.__class__.__name__,
            message=str(exc),
        )

        if retry_count < MAX_JOB_RETRIES:
            backoff = RETRY_BACKOFF_SECONDS[min(retry_count, len(RETRY_BACKOFF_SECONDS) - 1)]
            next_payload = {**audited_payload, "retry_count": retry_count + 1}
            logger.warning(
                "调度任务 %s (%s) 执行失败，第 %d/%d 次退避重试（%ds 后）: %s",
                job.id,
                job.job_type,
                retry_count + 1,
                MAX_JOB_RETRIES,
                backoff,
                err_msg,
            )
            await self._reschedule_with_payload(
                job.id,
                now + backoff,
                payload=next_payload,
                last_error=err_msg,
            )
            return

        # 超过最大重试次数：Cron 周期任务标记待补跑并推至下一周期，其余任务记为 failed（保留完整失败历史供一键续跑）
        if job.cron_expr:
            effective_cron = job.cron_expr
            if job.job_type == "dream" and job.card_id:
                card = await self.repo.get_card(job.card_id)
                if card is None or not card.dream_config.enabled:
                    await self._finish_with_payload(
                        job.id,
                        status="cancelled",
                        payload=audited_payload,
                        last_error=err_msg,
                    )
                    return
                effective_cron = (
                    (card.dream_config.cron_expr or "").strip()
                    or (self.settings.default_dream_cron or "").strip()
                    or job.cron_expr
                    or "0 2 * * *"
                )
            next_run_at = _next_cron_timestamp(effective_cron, now, tz=self._tz)
            missed_runs = int(audited_payload.get("missed_runs", 0) or 0) + 1
            reset_payload = {
                **audited_payload,
                "retry_count": 0,
                "needs_catchup": True,
                "missed_runs": missed_runs,
            }
            logger.error(
                "Cron 任务 %s (%s) 连续失败已达重试上限（累计错失 %d 次），标记待补跑并推至下一周期 %d: %s",
                job.id,
                job.job_type,
                missed_runs,
                next_run_at,
                err_msg,
            )
            await self._reschedule_with_payload(
                job.id,
                next_run_at,
                payload=reset_payload,
                last_error=err_msg,
                cron_expr=effective_cron,
            )
            return

        final_payload = {**audited_payload, "retry_count": retry_count}
        logger.error("调度任务 %s (%s) 达到最大重试上限，标记 failed（保留失败记录供重试）: %s", job.id, job.job_type, err_msg)
        await self._fail_with_payload(job.id, payload=final_payload, last_error=err_msg)

    async def _run_memory_extract_job(self, job: ScheduledJobRecord) -> None:
        if not job.card_id:
            await self.repo.finish_job(job.id, status="done")
            return
        turn_id = job.payload.get("turn_id")
        if not isinstance(turn_id, str) or not turn_id:
            await self.repo.finish_job(job.id, status="done")
            return
        raw_gen = job.payload.get("generation")
        expected_gen = int(raw_gen) if isinstance(raw_gen, int) else None
        if job.payload.get("source_commit"):
            turn = await self.repo.get_turn(turn_id)
            if not turn or turn.post_turn_commit != job.payload["source_commit"]:
                await self.repo.finish_job(job.id, status="cancelled")
                return
            # 重启会清空内存代际；仍是同一轮同一提交时可继续未完成任务。
            if self.runtime.get_card_generation(job.card_id) == 0:
                expected_gen = 0
        await self.memory_extractor.extract_for_turn(
            job.card_id,
            turn_id,
            expected_generation=expected_gen,
        )
        done_payload = {**job.payload, "retry_count": 0, "last_success_at": now_ts()}
        await self._finish_with_payload(job.id, status="done", payload=done_payload, last_error=None)

    async def _run_compact_job(self, job: ScheduledJobRecord) -> None:
        if not job.card_id:
            await self.repo.finish_job(job.id, status="done")
            return
        force = bool(job.payload.get("force", False))
        await self.compactor.compact_card(job.card_id, force=force)
        done_payload = {**job.payload, "retry_count": 0, "last_success_at": now_ts()}
        await self._finish_with_payload(job.id, status="done", payload=done_payload, last_error=None)

    async def _run_dream_job(self, job: ScheduledJobRecord, now: int) -> None:
        if not job.card_id:
            await self.repo.finish_job(job.id, status="done")
            return

        is_manual_recovery = bool(job.payload.get("manual_recovery", False)) and not job.cron_expr
        card = await self.repo.get_card(job.card_id)
        if card is None:
            await self.repo.finish_job(job.id, status="cancelled")
            return
        if not is_manual_recovery and not card.dream_config.enabled:
            await self.repo.finish_job(job.id, status="cancelled")
            return

        is_desktop_catchup = bool(job.payload.get("desktop_catchup", False)) and (
            await self._find_missed_dream_window_oldest_date(card, now) is not None
        )

        if _supports_kwarg(self.dreamer.run_dream, "catchup"):
            result = await self.dreamer.run_dream(
                job.card_id,
                manual=is_manual_recovery,
                catchup=is_desktop_catchup,
                now_epoch=now,
            )
        else:
            result = await self.dreamer.run_dream(job.card_id, manual=is_manual_recovery, now_epoch=now)
        if result.get('rejected') or result.get('status') == 'aborted':
            raise RuntimeError('梦境整理未通过来源或版本校验，已保留日志')
        reset_payload = {**job.payload, "retry_count": 0}
        if not is_manual_recovery and result.get("status") == "skipped" and result.get("reason") == "dream_disabled":
            await self.repo.finish_job(job.id, status="cancelled")
            return
        if result.get("status") == "deferred":
            defer_until = int(result.get("defer_until") or (now + 900))
            await self._reschedule_with_payload(
                job.id,
                defer_until,
                payload=reset_payload,
                last_error=None,
            )
            return

        # 若为单次手动做梦失败后的补偿任务，补跑成功后直接结单 done
        if is_manual_recovery:
            done_payload = {
                **reset_payload,
                "needs_catchup": False,
                "desktop_catchup": False,
                "missed_runs": 0,
                "last_success_at": now,
            }
            await self._finish_with_payload(job.id, status="done", payload=done_payload, last_error=None)
            return

        latest_card = await self.repo.get_card(job.card_id)
        if latest_card is None or not latest_card.dream_config.enabled:
            await self.repo.finish_job(job.id, status="cancelled")
            return

        effective_cron = (
            (latest_card.dream_config.cron_expr or "").strip()
            or (self.settings.default_dream_cron or "").strip()
            or job.cron_expr
            or "0 2 * * *"
        )
        next_run_at = _next_cron_timestamp(effective_cron, now, tz=self._tz)
        success_payload = {
            **reset_payload,
            "needs_catchup": False,
            "desktop_catchup": False,
            "missed_runs": 0,
            "last_success_at": now,
        }
        await self._reschedule_with_payload(
            job.id,
            next_run_at,
            payload=success_payload,
            last_error=None,
            cron_expr=effective_cron,
        )

    def _list_image_tools(self) -> list[Any]:
        """从 MediaWorker 绑定的 MCPHub 收集去重后的已连接生图工具定义列表。"""
        if self.media_worker is None:
            return []
        mcp_hub = getattr(self.media_worker, "mcp_hub", None)
        if mcp_hub is None:
            return []
        seen: set[str] = set()
        tools: list[Any] = []
        for role in ("media_worker", "back", "main"):
            for tool in mcp_hub.list_tools_for_agent(role):
                if getattr(tool, "is_image_tool", False):
                    exp_name = str(getattr(tool, "exposed_name", ""))
                    if exp_name and exp_name not in seen:
                        seen.add(exp_name)
                        tools.append(tool)
        return tools

    def _find_image_tool(self, card: CardRecord | None = None) -> Any | None:
        """从 MediaWorker 绑定的 MCPHub 查找最匹配的已连接生图工具（遵循单卡画风与参考图策略）。"""
        tools = self._list_image_tools()
        if not tools:
            return None
        if card is None:
            return tools[0]
        ref_active = has_effective_reference_image(
            card.image_gen_config,
            avatar_media_id=card.avatar_media_id,
        )
        return select_preferred_image_tool(
            tools,
            card.image_gen_config.preferred_tool,
            prefer_reference_tool=ref_active,
        )

    def _find_image_tool_name(self) -> str | None:
        """从 MediaWorker 绑定的 MCPHub 查找可用的已连接生图工具名称。"""
        tool = self._find_image_tool()
        return str(tool.exposed_name) if tool is not None else None

    async def _dispatch_proactive_send(
        self,
        *,
        card_id: str,
        director_note: str,
        model_used_back: str | None,
        allow_image: bool,
        request_image: bool,
        image_prompt: str,
        log_prefix: str = "Heartbeat",
    ) -> tuple[TurnRecord | None, str | None]:
        """在已持有单卡锁的前提下派发主动消息与可选配图（优先先建 running Turn 再绑定真实 turn_id）。"""
        card = await self.repo.get_card(card_id)
        card_allows_image = card is None or card.image_gen_config.mode != "off"
        should_enqueue_image = (
            request_image
            and allow_image
            and card_allows_image
            and bool(image_prompt)
            and self.media_worker is not None
        )
        img_tool = self._find_image_tool(card) if should_enqueue_image else None

        effective_image_prompt = image_prompt
        if card is not None and img_tool is not None:
            style_prompt = (card.image_gen_config.style_prompt or "").strip()
            if style_prompt and style_prompt not in effective_image_prompt:
                effective_image_prompt = f"{style_prompt}，{effective_image_prompt}"

        if self.proactive_runner is None:
            logger.warning(
                "%s 决策为 SEND 但未注入 proactive_runner，跳过消息发送（card_id=%s）",
                log_prefix,
                card_id,
            )
            return None, None

        media_id_holder: list[str | None] = [None]

        async def _enqueue_for_turn(real_turn_id: str | None) -> str | None:
            if img_tool is None or self.media_worker is None:
                return None
            matched_args = build_image_tool_arguments(img_tool, effective_image_prompt)
            enqueue_res = await self.media_worker.enqueue_image_generation(
                card_id=card_id,
                turn_id=real_turn_id,
                exposed_tool_name=str(img_tool.exposed_name),
                arguments=matched_args,
                prompt_summary=effective_image_prompt,
            )
            if enqueue_res.get("status") == "queued":
                mid = str(enqueue_res.get("media_id") or "") or None
                media_id_holder[0] = mid
                return mid
            logger.info(
                "%s 配图未入队（card_id=%s, status=%s）: %s",
                log_prefix,
                card_id,
                enqueue_res.get("status"),
                enqueue_res.get("message", ""),
            )
            return None

        if _supports_kwarg(self.proactive_runner.run_proactive_turn, "on_turn_created"):
            proactive_turn = await self.proactive_runner.run_proactive_turn(
                card_id,
                director_note=director_note,
                model_used_back=model_used_back,
                media_id=None,
                lock_held=True,
                on_turn_created=_enqueue_for_turn if img_tool is not None else None,  # type: ignore[call-arg]
            )
            return proactive_turn, media_id_holder[0]

        # 向后兼容仅实现旧版 ProactiveTurnRunnerProtocol 的测试桩
        pre_media_id = await _enqueue_for_turn(None) if img_tool is not None else None
        proactive_turn = await self.proactive_runner.run_proactive_turn(
            card_id,
            director_note=director_note,
            model_used_back=model_used_back,
            media_id=pre_media_id,
            lock_held=True,
        )
        if pre_media_id and proactive_turn is not None:
            try:
                await self.repo.update_media_asset(pre_media_id, turn_id=proactive_turn.id)
            except Exception:
                pass
        return proactive_turn, pre_media_id

    async def _run_heartbeat_job(
        self,
        job: ScheduledJobRecord,
        now: int,
        *,
        explicit_now: bool = False,
    ) -> None:
        """执行 Heartbeat 主动消息：严格通过在线查看/空闲/勿扰/未读门禁并在锁内复核最新时钟与配置。"""
        if not job.card_id:
            await self.repo.finish_job(job.id, status="cancelled")
            return

        card = await self.repo.get_card(job.card_id)
        if card is None or not card.heartbeat_config.enabled or not await self._is_heartbeat_activated(card):
            await self.repo.finish_job(job.id, status="cancelled")
            return

        cfg = card.heartbeat_config
        reset_payload = {**job.payload, "retry_count": 0}

        # 门禁 0：WS 在线查看门禁（用户正在浏览该卡时不打扰）
        min_idle_sec = cfg.min_idle_min * 60
        if self.ws_manager.is_card_actively_viewed(card.id):
            await self._reschedule_with_payload(
                job.id,
                now + min(300, max(60, min_idle_sec)),
                payload=reset_payload,
                last_error=None,
            )
            return

        # 门禁 1：空闲时长门禁（及前台持锁礼让）
        if card.last_user_activity_at > 0 and (now - card.last_user_activity_at) < min_idle_sec:
            target = max(now + 1, card.last_user_activity_at + min_idle_sec)
            await self._reschedule_with_payload(job.id, target, payload=reset_payload, last_error=None)
            return

        card_lock = self.runtime.get_card_lock(card.id)
        if card_lock.locked():
            # 前台对话正持锁，主动礼让延后重试，绝不阻塞前台体验
            await self._reschedule_with_payload(
                job.id,
                now + min(300, max(60, min_idle_sec)),
                payload=reset_payload,
                last_error=None,
            )
            return

        # 门禁 2：勿扰时段门禁（支持常规与跨午夜时段）
        dt_now = self._epoch_to_datetime(now)
        if is_in_quiet_hours(dt_now, cfg.quiet_start, cfg.quiet_end):
            quiet_end_ts = next_quiet_end_timestamp(dt_now, cfg.quiet_start, cfg.quiet_end)
            max_jitter = max(60, min(min_idle_sec, 1800))
            jitter = random.randint(60, max_jitter)
            await self._reschedule_with_payload(
                job.id,
                quiet_end_ts + jitter,
                payload=reset_payload,
                last_error=None,
            )
            return

        # 门禁 3：连续未读主动消息熔断门禁
        if card.unread_proactive_count >= cfg.max_unread:
            await self._reschedule_with_payload(
                job.id,
                now + self._sample_idle_seconds(cfg),
                payload=reset_payload,
                last_error=None,
            )
            return

        if self.heartbeat_decider is None:
            logger.warning("Heartbeat 触发但未注入 heartbeat_decider，延后重排（card_id=%s）", card.id)
            await self._reschedule_with_payload(
                job.id,
                now + self._sample_idle_seconds(cfg),
                payload=reset_payload,
                last_error=None,
            )
            return

        # 全部门禁通过 -> 在单卡互斥锁内以最新 now 与最新配置二次复核全部门禁
        latest_cfg = cfg
        locked_now = now
        async with card_lock:
            locked_now = now if explicit_now else now_ts()
            latest_card = await self.repo.get_card(card.id)
            if (
                latest_card is None
                or not latest_card.heartbeat_config.enabled
                or not await self._is_heartbeat_activated(latest_card)
            ):
                await self.repo.finish_job(job.id, status="cancelled")
                return

            latest_cfg = latest_card.heartbeat_config
            latest_min_idle = latest_cfg.min_idle_min * 60

            if self.ws_manager.is_card_actively_viewed(latest_card.id):
                await self._reschedule_with_payload(
                    job.id,
                    locked_now + min(300, max(60, latest_min_idle)),
                    payload=reset_payload,
                    last_error=None,
                )
                return

            if (
                latest_card.last_user_activity_at > 0
                and (locked_now - latest_card.last_user_activity_at) < latest_min_idle
            ):
                target = max(locked_now + 1, latest_card.last_user_activity_at + latest_min_idle)
                await self._reschedule_with_payload(job.id, target, payload=reset_payload, last_error=None)
                return

            dt_locked = self._epoch_to_datetime(locked_now)
            if is_in_quiet_hours(dt_locked, latest_cfg.quiet_start, latest_cfg.quiet_end):
                quiet_end_ts = next_quiet_end_timestamp(
                    dt_locked, latest_cfg.quiet_start, latest_cfg.quiet_end
                )
                max_jitter = max(60, min(latest_min_idle, 1800))
                jitter = random.randint(60, max_jitter)
                await self._reschedule_with_payload(
                    job.id,
                    quiet_end_ts + jitter,
                    payload=reset_payload,
                    last_error=None,
                )
                return

            if latest_card.unread_proactive_count >= latest_cfg.max_unread:
                await self._reschedule_with_payload(
                    job.id,
                    locked_now + self._sample_idle_seconds(latest_cfg),
                    payload=reset_payload,
                    last_error=None,
                )
                return

            vfs = self.runtime.get_card_vfs(latest_card.id)
            active_turns = await self.repo.list_active_turns(latest_card.id)
            decision = await self.heartbeat_decider.run_heartbeat_decision(
                latest_card,
                vfs,
                active_turns,
                allow_image=latest_cfg.allow_image,
            )

            action = str(getattr(decision, "action", "SKIP") or "SKIP").upper()
            if action == "SEND":
                director_note = str(getattr(decision, "note", "") or "").strip()
                model_used_back = getattr(decision, "model_used", None) or None
                request_image = bool(getattr(decision, "request_image", False))
                image_prompt = str(getattr(decision, "image_prompt", "") or "").strip()

                await self._dispatch_proactive_send(
                    card_id=latest_card.id,
                    director_note=director_note,
                    model_used_back=model_used_back,
                    allow_image=latest_cfg.allow_image,
                    request_image=request_image,
                    image_prompt=image_prompt,
                    log_prefix="Heartbeat",
                )

        # 无论 SKIP 还是 SEND，统一基于最新配置与最新时间在 [min_idle_min, max_idle_min] 随机重排
        next_run_at = locked_now + self._sample_idle_seconds(latest_cfg)
        await self._reschedule_with_payload(
            job.id,
            next_run_at,
            payload=reset_payload,
            last_error=None,
        )

    async def trigger_heartbeat_now(self, card_id: str) -> dict[str, Any]:
        """手动立即执行一次 Heartbeat 主动消息决策与可选主动发送（跳过空闲/勿扰/未读门禁）。"""
        card = await self.repo.get_card(card_id)
        if card is None:
            raise LookupError(f"角色卡不存在: {card_id}")
        if self.heartbeat_decider is None:
            raise RuntimeError("主动消息决策器（heartbeat_decider）尚未初始化")

        card_lock = self.runtime.get_card_lock(card.id)
        action = "SKIP"
        director_note = ""
        model_used_back: str | None = None
        request_image = False
        image_prompt = ""
        media_id: str | None = None
        proactive_turn: TurnRecord | None = None

        async with card_lock:
            latest_card = await self.repo.get_card(card.id)
            if latest_card is None:
                raise LookupError(f"角色卡不存在: {card_id}")

            latest_cfg = latest_card.heartbeat_config
            vfs = self.runtime.get_card_vfs(latest_card.id)
            active_turns = await self.repo.list_active_turns(latest_card.id)
            decision = await self.heartbeat_decider.run_heartbeat_decision(
                latest_card,
                vfs,
                active_turns,
                allow_image=latest_cfg.allow_image,
            )

            action = str(getattr(decision, "action", "SKIP") or "SKIP").upper()
            director_note = str(getattr(decision, "note", "") or "").strip()
            model_used_back = getattr(decision, "model_used", None) or None
            request_image = bool(getattr(decision, "request_image", False))
            image_prompt = str(getattr(decision, "image_prompt", "") or "").strip()

            if action == "SEND":
                proactive_turn, media_id = await self._dispatch_proactive_send(
                    card_id=latest_card.id,
                    director_note=director_note,
                    model_used_back=model_used_back,
                    allow_image=latest_cfg.allow_image,
                    request_image=request_image,
                    image_prompt=image_prompt,
                    log_prefix="手动 Heartbeat",
                )

        refreshed_card = await self.repo.get_card(card.id)
        if refreshed_card is not None and refreshed_card.heartbeat_config.enabled:
            await self.ensure_heartbeat_job(refreshed_card, reset_existing=True)

        return {
            "card_id": card_id,
            "action": action,
            "note": director_note,
            "request_image": request_image,
            "image_prompt": image_prompt,
            "media_id": media_id,
            "turn_id": proactive_turn.id if proactive_turn is not None else None,
            "turn_index": proactive_turn.turn_index if proactive_turn is not None else None,
            "model_used_back": model_used_back,
        }


__all__ = [
    "CardRuntimeProtocol",
    "HeartbeatDeciderProtocol",
    "IdleScheduler",
    "MAX_JOB_RETRIES",
    "PRUNE_TERMINAL_JOBS_INTERVAL_SECONDS",
    "ProactiveTurnRunnerProtocol",
    "RETRY_BACKOFF_SECONDS",
    "build_image_tool_arguments",
    "is_in_quiet_hours",
    "next_quiet_end_timestamp",
]
