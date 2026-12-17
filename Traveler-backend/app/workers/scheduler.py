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
import json
import logging
import random
from datetime import datetime, timedelta, tzinfo
from typing import Any, Protocol

from croniter import croniter

from app.config import Settings
from app.db.models import CardRecord, HeartbeatConfig, ScheduledJobRecord, TurnRecord, now_ts
from app.db.repositories import Repository
from app.sandbox.vfs import CardVFS
from app.transport.ws_manager import WSManager
from app.workers.compactor import ContextCompactor
from app.workers.dreamer import MemoryDreamer
from app.workers.media_worker import MediaWorker
from app.workers.memory_extractor import CardRuntimeProtocol, MemoryExtractor

logger = logging.getLogger(__name__)

# 瞬态异常最多热重试次数与阶梯退避秒数（1 分钟 / 5 分钟 / 15 分钟）
MAX_JOB_RETRIES = 3
RETRY_BACKOFF_SECONDS: tuple[int, ...] = (60, 300, 900)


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

        self._running = True
        self._loop_task = asyncio.create_task(self._poll_loop(), name="idle-scheduler-loop")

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

        mem_job = await self.repo.create_job(
            ScheduledJobRecord(
                card_id=card_id,
                job_type="memory_extract",
                run_at=now,
                status="pending",
                payload={
                    "turn_id": turn_id,
                    "generation": generation,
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
        if card is not None:
            hb_job = await self.ensure_heartbeat_job(card, reset_existing=True, now_epoch=now)
            heartbeat_job_id = hb_job.id if hb_job is not None else None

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
    ) -> ScheduledJobRecord:
        """确保角色卡存在按 croniter 排期的每日 Dreamer 任务（幂等）。"""
        effective_cron = (cron_expr or self.settings.default_dream_cron or "0 2 * * *").strip()
        existing = await self.repo.list_jobs(card_id=card_id, job_type="dream")
        active = [j for j in existing if j.status in ("pending", "running")]

        if active:
            current = active[0]
            if cron_expr is None or current.cron_expr == effective_cron:
                return current
            await self.repo.cancel_pending_jobs(card_id, job_types=["dream"])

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

    async def ensure_heartbeat_job(
        self,
        card: CardRecord,
        *,
        reset_existing: bool = False,
        now_epoch: int | None = None,
    ) -> ScheduledJobRecord | None:
        """根据角色卡 heartbeat_config 维护主动消息倒计时任务（关闭时取消旧 pending 任务）。"""
        cfg = card.heartbeat_config
        if not cfg.enabled:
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

    async def tick_once(self, *, now_epoch: int | None = None) -> int:
        """原子抢占并执行当前全部到期任务，返回本轮处理的任务数量（便于确定性单元测试）。"""
        if self._draining:
            return 0

        now = now_epoch if now_epoch is not None else now_ts()
        due_jobs = await self.repo.claim_due_jobs(now)
        if not due_jobs:
            return 0

        for job in due_jobs:
            await self._execute_job(job, now)
        return len(due_jobs)

    async def _reschedule_with_payload(
        self,
        job_id: str,
        next_run_at: int,
        *,
        payload: dict[str, Any],
        last_error: str | None = None,
    ) -> None:
        """更新任务的 run_at、payload_json 与 last_error 并重置为 pending。"""
        db = getattr(self.repo, "db", None)
        if db is not None and hasattr(db, "execute_write"):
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

    async def _fail_with_payload(
        self,
        job_id: str,
        *,
        payload: dict[str, Any],
        last_error: str,
    ) -> None:
        """将重试超限任务标记为 failed 并落盘最新 payload_json（含 retry_count）。"""
        db = getattr(self.repo, "db", None)
        if db is not None and hasattr(db, "execute_write"):
            await db.execute_write(
                """
                UPDATE scheduled_jobs
                SET status = 'failed',
                    payload_json = ?,
                    last_error = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                    last_error,
                    now_ts(),
                    job_id,
                ),
            )
        else:
            await self.repo.finish_job(job_id, status="failed", last_error=last_error)

    async def _execute_job(self, job: ScheduledJobRecord, now: int) -> None:
        """分发单个已抢占任务，并统一处理瞬态错误退避重试。"""
        try:
            if job.job_type == "memory_extract":
                await self._run_memory_extract_job(job)
            elif job.job_type == "compact":
                await self._run_compact_job(job)
            elif job.job_type == "dream":
                await self._run_dream_job(job, now)
            elif job.job_type == "heartbeat":
                await self._run_heartbeat_job(job, now)
            else:
                logger.warning("未知的调度任务类型 %s（job_id=%s），直接标记完成", job.job_type, job.id)
                await self.repo.finish_job(job.id, status="done")
        except asyncio.CancelledError:
            # 停机取消时交由启动恢复或直接重抛
            raise
        except Exception as exc:
            await self._handle_job_failure(job, now, exc)

    async def _handle_job_failure(self, job: ScheduledJobRecord, now: int, exc: Exception) -> None:
        """瞬态异常阶梯退避重试（最多 3 次）；超限记 failed，Cron 周期任务推至下一周期。"""
        err_msg = f"{exc.__class__.__name__}: {exc}"
        retry_count = int(job.payload.get("retry_count", 0))

        if retry_count < MAX_JOB_RETRIES:
            backoff = RETRY_BACKOFF_SECONDS[min(retry_count, len(RETRY_BACKOFF_SECONDS) - 1)]
            next_payload = {**job.payload, "retry_count": retry_count + 1}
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

        # 超过最大重试次数：Cron 周期任务推至下一周期，其余任务记为 failed
        if job.cron_expr:
            next_run_at = _next_cron_timestamp(job.cron_expr, now, tz=self._tz)
            reset_payload = {**job.payload, "retry_count": 0}
            logger.error(
                "Cron 任务 %s (%s) 连续失败已达重试上限，推至下一周期 %d: %s",
                job.id,
                job.job_type,
                next_run_at,
                err_msg,
            )
            await self._reschedule_with_payload(
                job.id,
                next_run_at,
                payload=reset_payload,
                last_error=err_msg,
            )
            return

        final_payload = {**job.payload, "retry_count": retry_count}
        logger.error("调度任务 %s (%s) 达到最大重试上限，标记 failed: %s", job.id, job.job_type, err_msg)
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
        await self.memory_extractor.extract_for_turn(
            job.card_id,
            turn_id,
            expected_generation=expected_gen,
        )
        await self.repo.finish_job(job.id, status="done")

    async def _run_compact_job(self, job: ScheduledJobRecord) -> None:
        if not job.card_id:
            await self.repo.finish_job(job.id, status="done")
            return
        force = bool(job.payload.get("force", False))
        await self.compactor.compact_card(job.card_id, force=force)
        await self.repo.finish_job(job.id, status="done")

    async def _run_dream_job(self, job: ScheduledJobRecord, now: int) -> None:
        if not job.card_id:
            await self.repo.finish_job(job.id, status="done")
            return

        result = await self.dreamer.run_dream(job.card_id, manual=False, now_epoch=now)
        reset_payload = {**job.payload, "retry_count": 0}
        if result.get("status") == "deferred":
            defer_until = int(result.get("defer_until") or (now + 900))
            await self._reschedule_with_payload(
                job.id,
                defer_until,
                payload=reset_payload,
                last_error=None,
            )
            return

        cron_expr = job.cron_expr or self.settings.default_dream_cron or "0 2 * * *"
        next_run_at = _next_cron_timestamp(cron_expr, now, tz=self._tz)
        await self._reschedule_with_payload(
            job.id,
            next_run_at,
            payload=reset_payload,
            last_error=None,
        )

    def _find_image_tool_name(self) -> str | None:
        """从 MediaWorker 绑定的 MCPHub 查找可用的已连接生图工具名称。"""
        if self.media_worker is None:
            return None
        mcp_hub = getattr(self.media_worker, "mcp_hub", None)
        if mcp_hub is None:
            return None
        for role in ("media_worker", "back", "main"):
            for tool in mcp_hub.list_tools_for_agent(role):
                if getattr(tool, "is_image_tool", False):
                    return str(tool.exposed_name)
        return None

    async def _run_heartbeat_job(self, job: ScheduledJobRecord, now: int) -> None:
        """执行 Heartbeat 主动消息：严格通过 3 道门禁后在单卡锁内唤醒导演并决定 SKIP/SEND。"""
        if not job.card_id:
            await self.repo.finish_job(job.id, status="cancelled")
            return

        card = await self.repo.get_card(job.card_id)
        if card is None or not card.heartbeat_config.enabled:
            await self.repo.finish_job(job.id, status="cancelled")
            return

        cfg = card.heartbeat_config
        reset_payload = {**job.payload, "retry_count": 0}

        # 门禁 1：空闲时长门禁（及前台持锁礼让）
        min_idle_sec = cfg.min_idle_min * 60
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

        # 全部门禁通过 -> 在单卡互斥锁内二次复核并执行统一导演决策
        async with card_lock:
            latest_card = await self.repo.get_card(card.id)
            if latest_card is None or not latest_card.heartbeat_config.enabled:
                await self.repo.finish_job(job.id, status="cancelled")
                return

            latest_cfg = latest_card.heartbeat_config
            latest_min_idle = latest_cfg.min_idle_min * 60
            if (
                latest_card.last_user_activity_at > 0
                and (now - latest_card.last_user_activity_at) < latest_min_idle
            ):
                target = max(now + 1, latest_card.last_user_activity_at + latest_min_idle)
                await self._reschedule_with_payload(job.id, target, payload=reset_payload, last_error=None)
                return
            if latest_card.unread_proactive_count >= latest_cfg.max_unread:
                await self._reschedule_with_payload(
                    job.id,
                    now + self._sample_idle_seconds(latest_cfg),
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

                media_id: str | None = None
                if (
                    request_image
                    and latest_cfg.allow_image
                    and image_prompt
                    and self.media_worker is not None
                ):
                    img_tool_name = self._find_image_tool_name()
                    if img_tool_name is not None:
                        enqueue_res = await self.media_worker.enqueue_image_generation(
                            card_id=latest_card.id,
                            turn_id=None,
                            exposed_tool_name=img_tool_name,
                            arguments={"prompt": image_prompt},
                            prompt_summary=image_prompt,
                        )
                        if enqueue_res.get("status") == "queued":
                            media_id = str(enqueue_res.get("media_id") or "") or None
                        else:
                            logger.info(
                                "Heartbeat 配图未入队（card_id=%s, status=%s）: %s",
                                latest_card.id,
                                enqueue_res.get("status"),
                                enqueue_res.get("message", ""),
                            )

                if self.proactive_runner is not None:
                    await self.proactive_runner.run_proactive_turn(
                        latest_card.id,
                        director_note=director_note,
                        model_used_back=model_used_back,
                        media_id=media_id,
                        lock_held=True,
                    )
                else:
                    logger.warning(
                        "Heartbeat 决策为 SEND 但未注入 proactive_runner，跳过消息发送（card_id=%s）",
                        latest_card.id,
                    )

        # 无论 SKIP 还是 SEND，统一在 [min_idle_min, max_idle_min] 随机重排下一次 Heartbeat
        next_run_at = now + self._sample_idle_seconds(cfg)
        await self._reschedule_with_payload(
            job.id,
            next_run_at,
            payload=reset_payload,
            last_error=None,
        )


__all__ = [
    "CardRuntimeProtocol",
    "HeartbeatDeciderProtocol",
    "IdleScheduler",
    "MAX_JOB_RETRIES",
    "ProactiveTurnRunnerProtocol",
    "RETRY_BACKOFF_SECONDS",
    "is_in_quiet_hours",
    "next_quiet_end_timestamp",
]
