"""实时止损上下文压缩影子 Worker（ContextCompactor）。

职责：
1. 按单卡 compact_ratio（默认 0.90）与可选 compact_max_tokens 取小值精确判定压缩阈值；
2. 折叠最早约 60% 的活跃轮次（严格保留近期活跃尾），拼接素材时彻底剥离
   <director_note> 与 <world_recall> 内部标签，附防注入护栏交由 compact 槽位生成高密度时间线摘要；
3. 在单卡 asyncio.Lock 下复核首尾轮次未被 Rewind 删除，原子写入 compactions 并将原轮次标为
   is_compacted=1（绝不物理删除原轮次）；
4. 搭便车重建 cards.frozen_system_prompt 并清零 prefix_dirty，发出 card_updated 同步事件。
"""

from __future__ import annotations

import logging
import re

from app.config import Settings
from app.db.models import CompactionRecord, TurnRecord
from app.db.repositories import Repository
from app.engine.context_assembler import (
    ensure_frozen_system_prompt,
    estimate_active_context_tokens,
    estimate_tokens,
    extract_plain_text_from_blocks,
)
from app.llm.registry import LLMRegistry, SlotResolutionError
from app.llm.types import LLMContext, SlotName, StreamOptions, UserMessage
from app.transport.ws_manager import WSManager
from app.workers.memory_extractor import (
    TRANSCRIPT_GUARD,
    CardRuntimeProtocol,
    extract_message_text,
)

logger = logging.getLogger(__name__)

# 未配置 main 槽位时的默认上下文窗口兜底值
DEFAULT_CONTEXT_WINDOW = 128000

# 严格清洗待压缩历史中的内部系统标签
_DIRECTOR_NOTE_RE = re.compile(r"<director_note\b[^>]*>.*?</director_note>", re.IGNORECASE | re.DOTALL)
_WORLD_RECALL_RE = re.compile(r"<world_recall\b[^>]*>.*?</world_recall>", re.IGNORECASE | re.DOTALL)
_USER_INPUT_RE = re.compile(r"<user_input>\s*(.*?)\s*</user_input>", re.IGNORECASE | re.DOTALL)
_MULTI_NEWLINE_RE = re.compile(r"\n{3,}")

COMPACT_SYSTEM_PROMPT = (
    "你是角色扮演会话的上下文压缩摘要专家（Context Compactor）。\n"
    "请将给定的历史对话轮次压缩为一份高密度、按时间线组织的中文客观摘要，供后续对话承接记忆。\n"
    "核心保留要求：\n"
    "1. 关键剧情推进与事件因果顺序；\n"
    "2. 人物关系变化、情感转折与双方达成的明确约定或禁忌；\n"
    "3. 重要物品、地点、时间节点或关键事实状态；\n"
    "4. 极少数不可替代的用户硬约束或关键原话。\n"
    "压缩禁令：\n"
    "- 剥离日常寒暄、重复修辞与无长期价值的过渡细节；\n"
    "- 严禁编造对话中未曾发生的剧情或心理活动；\n"
    "- 直接输出紧凑清晰的时间线摘要正文，不要输出多余寒暄或元说明。"
)


def strip_internal_tags(text: str) -> str:
    """剥离历史文本中可能残留的 <director_note>、<world_recall> 内部标签与 <user_input> 外壳。"""
    if not text:
        return ""
    cleaned = _DIRECTOR_NOTE_RE.sub("", text)
    cleaned = _WORLD_RECALL_RE.sub("", cleaned)
    cleaned = _USER_INPUT_RE.sub(r"\1", cleaned)
    cleaned = _MULTI_NEWLINE_RE.sub("\n\n", cleaned)
    return cleaned.strip()


class ContextCompactor:
    """实时止损上下文压缩影子 Worker。"""

    def __init__(
        self,
        settings: Settings,
        repo: Repository,
        llm_registry: LLMRegistry,
        runtime: CardRuntimeProtocol,
        ws_manager: WSManager,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.llm_registry = llm_registry
        self.runtime = runtime
        self.ws_manager = ws_manager

    async def _resolve_main_context_window(self, card_id: str) -> int:
        """解析该卡 main 槽位对应模型的物理上下文窗口，缺失时兜底 DEFAULT_CONTEXT_WINDOW。"""
        try:
            resolved = self.llm_registry.resolve_slot(card_id, "main")
            return max(1, int(resolved.model.context_window))
        except SlotResolutionError:
            pass

        slot = await self.repo.resolve_model_slot(card_id, "main")
        if slot is not None:
            model = await self.repo.get_model(slot.model_id)
            if model is not None and model.context_window > 0:
                return int(model.context_window)

        return DEFAULT_CONTEXT_WINDOW

    def _resolve_compact_slot(self, card_id: str) -> SlotName:
        """解析压缩模型槽位：优先 compact，依次回退 memory -> back。"""
        candidates: tuple[SlotName, ...] = ("compact", "memory", "back")
        last_exc: Exception | None = None
        for slot_name in candidates:
            try:
                self.llm_registry.resolve_slot(card_id, slot_name)
                return slot_name
            except SlotResolutionError as exc:
                last_exc = exc
        raise SlotResolutionError(
            f"角色卡 {card_id} 未配置可用的上下文压缩槽位（compact / memory / back）: {last_exc}"
        )

    @staticmethod
    def _select_turns_to_fold(active_turns: list[TurnRecord]) -> list[TurnRecord]:
        """选出最早约 60% 的活跃轮次进行折叠，保证活跃尾留有连贯上下文。"""
        total = len(active_turns)
        if total < 2:
            return []
        min_keep = 2 if total >= 6 else 1
        raw_fold = max(1, int(total * 0.6))
        fold_count = min(raw_fold, total - min_keep)
        if fold_count < 1:
            return []
        return active_turns[:fold_count]

    @staticmethod
    def _build_compaction_transcript(turns: list[TurnRecord]) -> str:
        """拼接待压缩对话纯文本：严格剥离 <director_note> 与 <world_recall> 内部标签。"""
        segments: list[str] = []
        for turn in turns:
            user_raw = extract_plain_text_from_blocks(turn.user_content)
            assistant_raw = extract_plain_text_from_blocks(turn.assistant_content)
            user_clean = strip_internal_tags(user_raw)
            assistant_clean = strip_internal_tags(assistant_raw)

            user_line = user_clean if user_clean else "（主动问候/无用户输入）"
            assistant_line = assistant_clean if assistant_clean else "（无回复内容）"
            segments.append(
                f"[第 {turn.turn_index} 轮]\n"
                f"用户：{user_line}\n"
                f"角色：{assistant_line}"
            )
        return "\n\n".join(segments)

    async def should_compact(self, card_id: str) -> tuple[bool, int, int]:
        """判定角色卡活跃上下文是否达到压缩阈值，返回 (needs_compact, estimated_tokens, threshold_tokens)。"""
        card = await self.repo.get_card(card_id)
        if card is None:
            return False, 0, 0

        context_window = await self._resolve_main_context_window(card_id)
        ratio_limit = max(1, int(context_window * card.compact_ratio))
        if card.compact_max_tokens is not None and card.compact_max_tokens > 0:
            threshold = min(ratio_limit, card.compact_max_tokens)
        else:
            threshold = ratio_limit

        compactions = await self.repo.list_compactions(card_id)
        active_turns = await self.repo.list_active_turns(card_id)
        estimated = estimate_active_context_tokens(
            system_prompt=card.frozen_system_prompt or "",
            compactions=compactions,
            active_turns=active_turns,
        )
        return estimated >= threshold, estimated, threshold

    async def compact_card(self, card_id: str, *, force: bool = False) -> CompactionRecord | None:
        """对指定角色卡执行上下文压缩、原子归档与 Frozen Prefix 搭便车重建。"""
        if not force:
            needs_compact, _, _ = await self.should_compact(card_id)
            if not needs_compact:
                return None

        card = await self.repo.get_card(card_id)
        if card is None:
            return None

        active_turns = await self.repo.list_active_turns(card_id)
        turns_to_fold = self._select_turns_to_fold(active_turns)
        if not turns_to_fold:
            return None

        first_turn = turns_to_fold[0]
        last_turn = turns_to_fold[-1]
        baseline_generation = self.runtime.get_card_generation(card_id)

        transcript = self._build_compaction_transcript(turns_to_fold)
        original_tokens = estimate_tokens(transcript)

        user_prompt = (
            f"请按时间线高密度总结以下第 {first_turn.turn_index} 至 {last_turn.turn_index} 轮的历史对话：\n\n"
            f"<transcript>\n{transcript}\n</transcript>\n\n"
            f"{TRANSCRIPT_GUARD}"
        )

        slot_name = self._resolve_compact_slot(card_id)
        ctx = LLMContext(
            system_prompt=COMPACT_SYSTEM_PROMPT,
            messages=[UserMessage(content=user_prompt)],
            tools=[],
        )
        opts = StreamOptions(
            temperature=0.2,
            cache_retention="none",
        )
        # 若偶发返回空摘要则自动即时重试 1 次，降低单次波动造成的压缩失败
        summary_text = ""
        for attempt in range(2):
            reply = await self.llm_registry.complete_for_slot(card_id, slot_name, ctx, opts)
            if reply.stop_reason in ("error", "aborted"):
                raise RuntimeError(
                    f"上下文压缩 LLM 调用失败 ({slot_name}, {reply.stop_reason}): {reply.error_message}"
                )
            summary_text = strip_internal_tags(extract_message_text(reply))
            if summary_text:
                break
            if attempt == 0:
                logger.warning("角色卡 %s 上下文压缩首次返回空摘要，立即自动重试 1 次", card_id)
        if not summary_text:
            raise RuntimeError(f"角色卡 {card_id} 上下文压缩摘要为空，拒绝提交")

        summary_tokens = estimate_tokens(summary_text)
        # 在非极短输入下监测摘要是否异常膨胀并告警
        if original_tokens >= 200 and summary_tokens >= int(original_tokens * 0.85):
            logger.warning(
                "角色卡 %s 压缩摘要偏长（原片段约 %d tokens，摘要约 %d tokens，轮次 %d-%d）",
                card_id,
                original_tokens,
                summary_tokens,
                first_turn.turn_index,
                last_turn.turn_index,
            )

        card_lock = self.runtime.get_card_lock(card_id)
        async with card_lock:
            if self.runtime.get_card_generation(card_id) != baseline_generation:
                logger.info(
                    "角色卡 %s 压缩落库前检测到代际漂移（expected=%s），放弃提交",
                    card_id,
                    baseline_generation,
                )
                return None

            # 复核首尾轮次未被并发 Rewind 删除或已被其他压缩任务折叠
            cur_first = await self.repo.get_turn(first_turn.id)
            cur_last = await self.repo.get_turn(last_turn.id)
            if (
                cur_first is None
                or cur_last is None
                or cur_first.is_compacted
                or cur_last.is_compacted
            ):
                logger.info(
                    "角色卡 %s 压缩区间首尾轮次（%s..%s）已变更或被回退，放弃提交",
                    card_id,
                    first_turn.id,
                    last_turn.id,
                )
                return None

            compaction = CompactionRecord(
                card_id=card_id,
                from_turn_index=first_turn.turn_index,
                to_turn_index=last_turn.turn_index,
                summary_text=summary_text,
                token_estimate=summary_tokens,
            )
            saved = await self.repo.create_compaction_and_mark_turns(compaction)

            # 搭便车重建 Frozen System Prompt（吸收积压的记忆/世界书变动并清零 prefix_dirty）
            latest_card = await self.repo.get_card(card_id)
            if latest_card is None:
                return saved

            vfs = self.runtime.get_card_vfs(card_id)
            _, updated_card = await ensure_frozen_system_prompt(
                repo=self.repo,
                card=latest_card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                force_rebuild=True,
            )

            await self.ws_manager.emit_sync_event(
                self.repo,
                "card_updated",
                {
                    "card_id": card_id,
                    "reason": "compacted",
                    "compaction_id": saved.id,
                    "from_turn_index": saved.from_turn_index,
                    "to_turn_index": saved.to_turn_index,
                    "frozen_prompt_version": updated_card.frozen_prompt_version,
                    "prefix_dirty": updated_card.prefix_dirty,
                },
                card_id=card_id,
            )

            return saved
