"""每日离线记忆沉淀影子 Worker（MemoryDreamer）。

职责：
1. 支持每日凌晨 2:00 自动触发与 REST 手动立即触发；自动触发时严格执行 15 分钟活跃礼让（defer 900s）；
2. 彻底隔离分阶段整理 BackAgentWorkSpace 与 MainAgentWorkSpace（严禁把导演日志混入演员上下文）；
3. 主机侧代码级安全护栏：
   - 禁止静默清空（旧非空而新为空直接拒写）；
   - 防内容腰斩（旧长度 >= 100 且新长度 < 50% 且 summary 未显式给出合并/去重/归档理由则拒写）；
   - 字符上限保护（MEMORY.md <= 6000 chars，USER.md <= 3000 chars，超出安全截断）；
   - 强制 VFS AgentRole.SHADOW_DREAMER 最小权限（硬禁修改 SOUL.md/IDENTITY.md/AGENTS.md/Worldbook/，
     且自动经过不可见字符与注入载荷扫描）；
4. 单卡锁内完成落盘 -> Git 快照提交 -> FTS5 全量重建 -> Frozen Prefix 刷新并清零 prefix_dirty ->
   发出 card_updated 同步事件。
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass, field
from typing import Any

from app.config import Settings
from app.db.models import now_ts
from app.db.repositories import Repository
from app.engine.context_assembler import ensure_frozen_system_prompt
from app.llm.registry import LLMRegistry, SlotResolutionError
from app.llm.types import LLMContext, SlotName, StreamOptions, UserMessage
from app.sandbox.vfs import (
    AgentRole,
    CardVFS,
    VFSPathViolationError,
    VFSReadOnlyError,
    VFSThreatDetectedError,
)
from app.transport.ws_manager import WSManager
from app.workers.memory_extractor import (
    TRANSCRIPT_GUARD,
    CardRuntimeProtocol,
    extract_message_text,
)

logger = logging.getLogger(__name__)

# 自动触发活跃礼让阈值（15 分钟 = 900 秒）
DREAM_ACTIVE_YIELD_SECONDS = 900

# 长期记忆与用户画像默认字符上限
DEFAULT_MEMORY_MAX_CHARS = 6000
DEFAULT_USER_MAX_CHARS = 3000

# 防腰斩校验参数
SHRINK_GUARD_MIN_OLD_CHARS = 100
SHRINK_GUARD_RATIO = 0.5

# 识别 summary 中显式给出的合并/去重/归档/精简理由
_EXPLICIT_MERGE_REASON_RE = re.compile(
    r"(合并|去重|归档|精简|整合|淘汰|清理|压缩|删去冗余|移除过时|重复条目"
    r"|merge|dedup|consolidat|archiv|prun|compact|obsolete|redundant|trim)",
    re.IGNORECASE,
)

_CODE_FENCE_RE = re.compile(r"^\s*```(?:json)?\s*(.*?)\s*```\s*$", re.IGNORECASE | re.DOTALL)

DREAM_OUTPUT_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "memory_md": {"type": "string", "description": "整理后的完整 MEMORY.md 正文"},
        "user_md": {"type": "string", "description": "整理后的完整 USER.md 正文"},
        "summary": {"type": "string", "description": "本次整理的简短变更说明（若大幅精简合并必须说明理由）"},
    },
    "required": ["memory_md", "user_md", "summary"],
    "additionalProperties": False,
}

DIRECTOR_DREAM_SYSTEM_PROMPT = (
    "你是角色扮演系统的幕后导演离线记忆整理器（BackAgentWorkSpace）。\n"
    "请通读现有导演侧 MEMORY.md、USER.md 与每日增量日志 daily/*.md，执行保守的离线沉淀整理：\n"
    "1. 将每日增量日志中具备长期剧情价值的因果、伏笔、隐藏设定与世界状态合入 MEMORY.md；\n"
    "2. 将关于用户的长期偏好、边界、习惯合入 USER.md；\n"
    "3. 对重复或同源条目做去重合并，改写为简洁的现在时声明式陈述句（严禁祈使句指令）；\n"
    "4. 严格禁止无中生有编造新事实，严格禁止静默清空或误删仍在生效的长期约定与伏笔；\n"
    "5. 仅输出严格 JSON：{\"memory_md\": \"...\", \"user_md\": \"...\", \"summary\": \"...\"}。\n"
    "若某文件无变动请原样保留其原有内容；若因去重合并导致内容明显缩减，必须在 summary 中明确说明合并理由。"
)

ACTOR_DREAM_SYSTEM_PROMPT = (
    "你是角色主观长期记忆的离线整理器（MainAgentWorkSpace 演员视角）。\n"
    "请仅依据角色自身现有的 MEMORY.md、USER.md 与角色主观每日增量日志 daily/*.md 进行保守整理：\n"
    "1. 将角色亲历的重要事件、关系进展、承诺与情感记忆沉淀至 MEMORY.md；\n"
    "2. 更新角色主观视角下对用户的稳定认知与偏好至 USER.md；\n"
    "3. 对同源重复记忆去重合并，统一写成简洁的声明式陈述句（严禁祈使句）；\n"
    "4. 严格禁止编造未发生事件，严禁静默清空已有有效记忆；\n"
    "5. 仅输出严格 JSON：{\"memory_md\": \"...\", \"user_md\": \"...\", \"summary\": \"...\"}。\n"
    "若某文件无变动请原样保留其原有内容；若因去重合并导致内容明显缩减，必须在 summary 中明确说明合并理由。"
)


@dataclass
class WorkspaceDreamPlan:
    """单个工作区的离线整理结果与待写计划。"""

    workspace: str
    skipped: bool = False
    reason: str | None = None
    summary: str = ""
    daily_files_count: int = 0
    pending_writes: list[tuple[str, str]] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def has_explicit_merge_reason(summary: str) -> bool:
    """判断 summary 是否显式给出了合并、去重或淘汰过时条目的合理说明。"""
    cleaned = summary.strip()
    if len(cleaned) < 4:
        return False
    return bool(_EXPLICIT_MERGE_REASON_RE.search(cleaned))


def _truncate_to_max_chars(text: str, max_chars: int) -> str:
    """按上限安全截断记忆文本，优先在换行处截断并确保结果严格不超过 max_chars。"""
    if len(text) <= max_chars:
        return text
    suffix = "\n[... 超出字符上限已截断保护 ...]"
    if max_chars <= len(suffix) + 10:
        return text[:max_chars]
    budget = max_chars - len(suffix)
    head = text[:budget]
    last_nl = head.rfind("\n")
    if last_nl >= int(budget * 0.7):
        head = head[:last_nl]
    return head.rstrip() + suffix


def validate_dream_file_update(
    *,
    filename: str,
    old_content: str,
    new_content: str,
    summary: str,
    max_chars: int,
) -> tuple[bool, str, list[str]]:
    """执行主机侧代码级安全护栏：防静默清空、防内容腰斩与字符上限截断保护。

    返回 (should_write, final_content, warnings)。
    """
    warnings: list[str] = []
    old_stripped = old_content.strip()
    new_stripped = new_content.strip()

    # 护栏 1：禁止静默清空
    if old_stripped and not new_stripped:
        msg = f"{filename}: 触发防静默清空护栏（旧内容非空但新产出为空），已拒写并保留原文件"
        logger.warning(msg)
        warnings.append(msg)
        return False, old_content, warnings

    # 若原旧内容与新内容均为空，跳过无意义写入
    if not old_stripped and not new_stripped:
        return False, old_content, warnings

    # 护栏 2：防内容腰斩（旧长度 >= 100 且新长度 < 50% 且 summary 未显式给出合并理由）
    if (
        len(old_stripped) >= SHRINK_GUARD_MIN_OLD_CHARS
        and len(new_stripped) < len(old_stripped) * SHRINK_GUARD_RATIO
        and not has_explicit_merge_reason(summary)
    ):
        msg = (
            f"{filename}: 触发防内容腰斩护栏（原 {len(old_stripped)} 字符 -> 新 {len(new_stripped)} 字符，"
            "且 summary 未显式说明合并/去重/归档理由），已拒写并保留原文件"
        )
        logger.warning(msg)
        warnings.append(msg)
        return False, old_content, warnings

    # 护栏 3：字符上限检查与截断保护
    final_body = new_stripped
    if len(final_body) > max_chars:
        final_body = _truncate_to_max_chars(final_body, max_chars)
        msg = f"{filename}: 超出字符上限 {max_chars}（原产出 {len(new_stripped)} 字符），已自动截断保护"
        logger.warning(msg)
        warnings.append(msg)

    if final_body == old_stripped:
        return False, old_content, warnings

    return True, final_body + "\n", warnings


def parse_dream_json(raw_text: str) -> dict[str, str]:
    """容错解析 Dreamer 模型返回的结构化 JSON（支持去除 Markdown 代码块包裹）。"""
    text = raw_text.strip()
    fence_match = _CODE_FENCE_RE.match(text)
    if fence_match:
        text = fence_match.group(1).strip()

    parsed: Any = None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            try:
                parsed = json.loads(text[start : end + 1])
            except json.JSONDecodeError as exc:
                raise ValueError(f"Dreamer 输出无法解析为合法 JSON: {exc}") from exc
        else:
            raise ValueError("Dreamer 输出中未找到有效 JSON 对象") from None

    if not isinstance(parsed, dict):
        raise ValueError(f"Dreamer 输出 JSON 根类型必须为对象，实际为 {type(parsed).__name__}")

    memory_md = parsed.get("memory_md")
    user_md = parsed.get("user_md")
    summary = parsed.get("summary")

    return {
        "memory_md": str(memory_md) if memory_md is not None else "",
        "user_md": str(user_md) if user_md is not None else "",
        "summary": str(summary) if summary is not None else "",
    }


class MemoryDreamer:
    """每日离线记忆整理沉淀影子 Worker。"""

    def __init__(
        self,
        settings: Settings,
        repo: Repository,
        llm_registry: LLMRegistry,
        runtime: CardRuntimeProtocol,
        ws_manager: WSManager,
        *,
        memory_max_chars: int = DEFAULT_MEMORY_MAX_CHARS,
        user_max_chars: int = DEFAULT_USER_MAX_CHARS,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.llm_registry = llm_registry
        self.runtime = runtime
        self.ws_manager = ws_manager
        self.memory_max_chars = memory_max_chars
        self.user_max_chars = user_max_chars

    def _resolve_dream_slot(self, card_id: str) -> SlotName:
        """解析做梦槽位：优先 memory，依次回退 compact -> back。"""
        candidates: tuple[SlotName, ...] = ("memory", "compact", "back")
        last_exc: Exception | None = None
        for slot_name in candidates:
            try:
                self.llm_registry.resolve_slot(card_id, slot_name)
                return slot_name
            except SlotResolutionError as exc:
                last_exc = exc
        raise SlotResolutionError(
            f"角色卡 {card_id} 未配置可用的离线做梦槽位（memory / compact / back）: {last_exc}"
        )

    @staticmethod
    async def _read_optional_file(vfs: CardVFS, rel_path: str) -> str:
        """经 SHADOW_DREAMER 只读读取记忆文件，不存在时返回空字符串。"""
        try:
            return await vfs.read_file(AgentRole.SHADOW_DREAMER, rel_path)
        except FileNotFoundError:
            return ""

    @staticmethod
    async def _read_daily_files(vfs: CardVFS, workspace: str) -> list[tuple[str, str]]:
        """按日期文件名升序读取单个工作区的 Memories/daily/*.md 文件。"""
        daily_dir = f"{workspace}/Memories/daily"
        try:
            entries = await vfs.list_dir(AgentRole.SHADOW_DREAMER, daily_dir)
        except FileNotFoundError:
            return []

        md_entries = sorted(
            (e for e in entries if e.get("type") == "file" and str(e.get("name", "")).lower().endswith(".md")),
            key=lambda e: str(e.get("name", "")),
        )
        results: list[tuple[str, str]] = []
        for entry in md_entries:
            name = str(entry["name"])
            rel_path = str(entry["path"])
            try:
                content = await vfs.read_file(AgentRole.SHADOW_DREAMER, rel_path)
            except FileNotFoundError:
                continue
            if content.strip():
                results.append((name, content.strip()))
        return results

    def _build_workspace_prompt(
        self,
        *,
        workspace: str,
        old_memory: str,
        old_user: str,
        daily_files: list[tuple[str, str]],
    ) -> str:
        """构造单侧工作区隔离整理提示词（绝不混入另一侧工作区的任何内容）。"""
        daily_chunks: list[str] = []
        for filename, content in daily_files:
            daily_chunks.append(f"### {filename}\n{content}")
        daily_section = "\n\n".join(daily_chunks) if daily_chunks else "（无新增每日增量日志）"

        return (
            f"当前整理工作区：{workspace}\n"
            f"长度预算：MEMORY.md 不超过 {self.memory_max_chars} 字符，USER.md 不超过 {self.user_max_chars} 字符。\n\n"
            "<transcript>\n"
            f"## 现有 MEMORY.md\n{old_memory.strip() or '（空）'}\n\n"
            f"## 现有 USER.md\n{old_user.strip() or '（空）'}\n\n"
            f"## 待整理每日增量日志 (Memories/daily/*.md)\n{daily_section}\n"
            "</transcript>\n\n"
            f"{TRANSCRIPT_GUARD}\n\n"
            "请严格返回 JSON 对象，包含 memory_md、user_md、summary 三个字符串字段。"
        )

    async def _consolidate_workspace(
        self,
        *,
        card_id: str,
        vfs: CardVFS,
        workspace: str,
        system_prompt: str,
        manual: bool,
    ) -> WorkspaceDreamPlan:
        """对单个工作区（BackAgentWorkSpace 或 MainAgentWorkSpace）执行隔离整理与护栏校验。"""
        memory_path = f"{workspace}/Memories/MEMORY.md"
        user_path = f"{workspace}/USER.md"

        old_memory = await self._read_optional_file(vfs, memory_path)
        old_user = await self._read_optional_file(vfs, user_path)
        daily_files = await self._read_daily_files(vfs, workspace)

        plan = WorkspaceDreamPlan(workspace=workspace, daily_files_count=len(daily_files))

        # 若无任何每日日志且旧文件均为空，直接跳过
        if not daily_files and not old_memory.strip() and not old_user.strip():
            plan.skipped = True
            plan.reason = "no_content"
            return plan

        # 非强制模式下，若无每日增量日志且现有文件均在字符上限内，跳过 LLM 调用节省开销
        if (
            not manual
            and not daily_files
            and len(old_memory.strip()) <= self.memory_max_chars
            and len(old_user.strip()) <= self.user_max_chars
        ):
            plan.skipped = True
            plan.reason = "no_daily_logs"
            return plan

        slot_name = self._resolve_dream_slot(card_id)
        user_prompt = self._build_workspace_prompt(
            workspace=workspace,
            old_memory=old_memory,
            old_user=old_user,
            daily_files=daily_files,
        )
        ctx = LLMContext(
            system_prompt=system_prompt,
            messages=[UserMessage(content=user_prompt)],
            tools=[],
        )
        opts = StreamOptions(
            temperature=0.2,
            cache_retention="none",
            json_schema=DREAM_OUTPUT_JSON_SCHEMA,
            json_schema_name="dream_consolidation",
        )
        # 内置轻量即时重试：仅对非配置缺失的偶发 JSON 格式异常自动重试一次，降低单次抖动失败率
        parsed: dict[str, str] | None = None
        last_exc: Exception | None = None
        for attempt in range(2):
            reply = await self.llm_registry.complete_for_slot(card_id, slot_name, ctx, opts)
            if reply.stop_reason in ("error", "aborted"):
                raise RuntimeError(
                    f"Dreamer ({workspace}) LLM 调用失败 ({slot_name}, {reply.stop_reason}): {reply.error_message}"
                )
            raw_text = extract_message_text(reply)
            try:
                parsed = parse_dream_json(raw_text)
                break
            except ValueError as exc:
                last_exc = exc
                if attempt == 0:
                    logger.warning(
                        "Dreamer (%s) 首次输出 JSON 解析失败，立即自动重试 1 次: %s",
                        workspace,
                        exc,
                    )
                    continue
                raise
        assert parsed is not None or last_exc is not None
        if parsed is None:
            raise last_exc  # type: ignore[misc]
        plan.summary = parsed["summary"].strip()

        # 对 MEMORY.md 与 USER.md 分别应用主机侧安全护栏
        mem_ok, mem_final, mem_warnings = validate_dream_file_update(
            filename=memory_path,
            old_content=old_memory,
            new_content=parsed["memory_md"],
            summary=plan.summary,
            max_chars=self.memory_max_chars,
        )
        plan.warnings.extend(mem_warnings)
        if mem_ok:
            plan.pending_writes.append((memory_path, mem_final))

        user_ok, user_final, user_warnings = validate_dream_file_update(
            filename=user_path,
            old_content=old_user,
            new_content=parsed["user_md"],
            summary=plan.summary,
            max_chars=self.user_max_chars,
        )
        plan.warnings.extend(user_warnings)
        if user_ok:
            plan.pending_writes.append((user_path, user_final))

        return plan

    async def run_dream(
        self,
        card_id: str,
        *,
        manual: bool = False,
        now_epoch: int | None = None,
    ) -> dict[str, Any]:
        """执行指定角色卡的离线记忆沉淀整理（支持自动 15 分钟活跃礼让与手动强制执行）。"""
        now = now_epoch if now_epoch is not None else now_ts()
        card = await self.repo.get_card(card_id)
        if card is None:
            return {"status": "skipped", "card_id": card_id, "reason": "card_not_found"}

        # 单卡自动做梦开关检查：仅跳过自动定时触发，手动触发（manual=True）不受限制
        if not manual and not card.dream_config.enabled:
            logger.info("角色卡 %s 已关闭自动做梦开关（dream_config.enabled=False），跳过定时执行", card_id)
            return {"status": "skipped", "card_id": card_id, "reason": "dream_disabled"}

        # 自动触发 15 分钟活跃礼让（规格书 8.3 节）
        if (
            not manual
            and card.last_user_activity_at > 0
            and (now - card.last_user_activity_at) < DREAM_ACTIVE_YIELD_SECONDS
        ):
            defer_until = now + DREAM_ACTIVE_YIELD_SECONDS
            logger.info(
                "角色卡 %s 15 分钟内存在用户交互（last_active=%d, now=%d），自动做梦顺延至 %d",
                card_id,
                card.last_user_activity_at,
                now,
                defer_until,
            )
            return {
                "status": "deferred",
                "card_id": card_id,
                "reason": "user_recently_active",
                "defer_until": defer_until,
            }

        baseline_generation = self.runtime.get_card_generation(card_id)
        vfs = self.runtime.get_card_vfs(card_id)
        git_tracker = self.runtime.get_git_tracker(card_id)

        # 双工作区彻底隔离分阶段整理：先导演侧，再演员侧
        back_plan = await self._consolidate_workspace(
            card_id=card_id,
            vfs=vfs,
            workspace="BackAgentWorkSpace",
            system_prompt=DIRECTOR_DREAM_SYSTEM_PROMPT,
            manual=manual,
        )
        main_plan = await self._consolidate_workspace(
            card_id=card_id,
            vfs=vfs,
            workspace="MainAgentWorkSpace",
            system_prompt=ACTOR_DREAM_SYSTEM_PROMPT,
            manual=manual,
        )

        all_warnings = [*back_plan.warnings, *main_plan.warnings]
        all_pending = [*back_plan.pending_writes, *main_plan.pending_writes]
        written_files: list[str] = []
        commit_sha: str | None = None
        fts_indexed_docs = 0

        card_lock = self.runtime.get_card_lock(card_id)
        async with card_lock:
            if self.runtime.get_card_generation(card_id) != baseline_generation:
                logger.info("角色卡 %s 做梦落盘前发生代际漂移，放弃写盘", card_id)
                return {
                    "status": "aborted",
                    "card_id": card_id,
                    "reason": "generation_mismatch",
                }

            # 强制经 AgentRole.SHADOW_DREAMER 写入，代码级锁死最小权限并触发注入扫描
            for rel_path, content in all_pending:
                try:
                    written_path = await vfs.write_file(AgentRole.SHADOW_DREAMER, rel_path, content)
                    written_files.append(written_path)
                except (VFSThreatDetectedError, VFSReadOnlyError, VFSPathViolationError) as exc:
                    msg = f"{rel_path}: VFS 安全护栏拦截写入 ({exc})"
                    logger.warning(msg)
                    all_warnings.append(msg)

            latest_card = await self.repo.get_card(card_id)
            if latest_card is None:
                return {"status": "skipped", "card_id": card_id, "reason": "card_deleted"}

            if written_files:
                commit_sha = await git_tracker.commit_snapshot("chore(dreamer): 离线记忆整理沉淀")

            # 有实际写盘、前缀已脏或手动触发时，统一重建 FTS5、刷新 Frozen Prefix 并同步事件
            should_refresh = bool(written_files) or latest_card.prefix_dirty or manual
            frozen_version = latest_card.frozen_prompt_version
            if should_refresh:
                fts_indexed_docs = await vfs.rebuild_fts_index()
                _, updated_card = await ensure_frozen_system_prompt(
                    repo=self.repo,
                    card=latest_card,
                    vfs=vfs,
                    card_dir=vfs.card_dir,
                    global_skills_dir=self.settings.global_skills_dir,
                    force_rebuild=True,
                )
                frozen_version = updated_card.frozen_prompt_version
                await self.ws_manager.emit_sync_event(
                    self.repo,
                    "card_updated",
                    {
                        "card_id": card_id,
                        "reason": "dreamed",
                        "manual": manual,
                        "written_files": written_files,
                        "commit_sha": commit_sha,
                        "fts_indexed_docs": fts_indexed_docs,
                        "frozen_prompt_version": frozen_version,
                        "prefix_dirty": updated_card.prefix_dirty,
                    },
                    card_id=card_id,
                )

        return {
            "status": "completed",
            "card_id": card_id,
            "manual": manual,
            "written_files": written_files,
            "commit_sha": commit_sha,
            "fts_indexed_docs": fts_indexed_docs,
            "frozen_prompt_version": frozen_version,
            "back_skipped": back_plan.skipped,
            "main_skipped": main_plan.skipped,
            "back_summary": back_plan.summary,
            "main_summary": main_plan.summary,
            "warnings": all_warnings,
        }
