"""实时止损上下文压缩影子 Worker（ContextCompactor）。

职责：
1. 按单卡 effective compact_ratio（支持可空继承全局默认）与可选 compact_max_tokens 取小值精确判定压缩阈值；
2. 过滤 status=='running' 轮次，折叠最早约 60% 的已稳定活跃轮次，保护待压缩 transcript 不超过 compact 窗口 70%；
3. 升级结构化多级衰减 JSON 输出（importance / p1_detailed / p2_compact / p3_milestone / extracted_facts），
   兼容纯文本回退降级；摘要膨胀 >=85% 自动以更严苛指令重试 1 次，仍膨胀且原文 >=200 tokens 则拒绝提交；
4. 在单卡锁下复核代际与首尾轮次未被 Rewind，兜底通过 SHADOW_MEMORY_EXTRACTOR 将 extracted_facts 写入
   MainAgentWorkSpace/Memories/daily/YYYY-MM-DD.md，再原子写入 compactions 并将原轮次标为 is_compacted=1；
5. 搭便车重建 cards.frozen_system_prompt 并清零 prefix_dirty，发出 card_updated 同步事件。
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from app.config import Settings
from app.db.models import CompactionRecord, TurnRecord
from app.db.repositories import Repository
from app.engine.context_assembler import (
    DEFAULT_SUMMARY_BUDGET_RATIO,
    ensure_frozen_system_prompt,
    estimate_active_context_tokens,
    estimate_tokens,
    extract_plain_text_from_blocks,
)
from app.llm.registry import LLMRegistry, SlotResolutionError
from app.llm.st_preset_parser import compile_effective_preset_blocks
from app.llm.types import LLMContext, SlotName, StreamOptions, UserMessage
from app.llm.utils import parse_json_with_repair
from app.state.ownership import transfer_error
from app.transport.ws_manager import WSManager
from app.workers.facts import FACT_ITEM, FACT_RULES, unsafe_memory, verified_facts
from app.workers.memory_extractor import (
    TRANSCRIPT_GUARD,
    CardRuntimeProtocol,
    MemoryExtractor,
    extract_message_text,
    sanitize_actor_text,
)

logger = logging.getLogger(__name__)

# 未配置模型上下文窗口时的兜底值
DEFAULT_CONTEXT_WINDOW = 128000
# 待压缩文本占 compact 槽位上下文窗口的最大安全比例（70%）
COMPACT_TRANSCRIPT_WINDOW_RATIO = 0.70
# 摘要膨胀判定触发原文最小 token 门槛与膨胀比例上限
EXPANSION_GUARD_MIN_ORIGINAL_TOKENS = 200
EXPANSION_GUARD_MAX_RATIO = 0.85

# 严格清洗待压缩历史中的内部系统标签
_DIRECTOR_NOTE_RE = re.compile(r"<director_note\b[^>]*>.*?</director_note>", re.IGNORECASE | re.DOTALL)
_WORLD_RECALL_RE = re.compile(r"<world_recall\b[^>]*>.*?</world_recall>", re.IGNORECASE | re.DOTALL)
_STYLE_PRESET_POST_RE = re.compile(r"<style_preset_post\b[^>]*>.*?</style_preset_post>", re.IGNORECASE | re.DOTALL)
_USER_INPUT_RE = re.compile(r"<user_input>\s*(.*?)\s*</user_input>", re.IGNORECASE | re.DOTALL)
_MULTI_NEWLINE_RE = re.compile(r"\n{3,}")
_CODE_FENCE_RE = re.compile(r"^\s*```(?:json)?\s*(.*?)\s*```\s*$", re.IGNORECASE | re.DOTALL)

COMPACT_OUTPUT_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "importance": {
            "type": "integer",
            "minimum": 1,
            "maximum": 100,
            "description": "该段对话剧情重要度评分（1-100，普通闲聊 20-40，重要转折/核心约定 75-100）",
        },
        "p1_detailed": {
            "type": "string",
            "description": "高保真详细时间线摘要（保留关键事件因果、情感转折、物品与硬约束）",
        },
        "p2_compact": {
            "type": "string",
            "description": "中度精简摘要（约 p1 篇幅的 40%-60%，聚焦核心脉络与结论）",
        },
        "p3_milestone": {
            "type": "string",
            "description": "极简里程碑锚点（1-3 句高度凝练的关键节点总结）",
        },
        "extracted_facts": {
            "type": "array",
            "items": FACT_ITEM,
            "description": "有直接证据的 public 事实对象（无则返回空数组）",
        },
    },
    "required": ["importance", "p1_detailed", "p2_compact", "p3_milestone", "extracted_facts"],
    "additionalProperties": False,
}

COMPACT_SYSTEM_PROMPT = (
    "你是角色扮演会话的上下文压缩摘要专家（Context Compactor）。\n"
    "请将给定的历史对话轮次压缩为结构化多级衰减中文客观摘要 JSON，供后续对话平滑承接记忆：\n"
    "1. importance（1-100 整数）：评估该段剧情的长期重要度；\n"
    "2. p1_detailed：高密度时间线详细摘要，保留关键事件因果、各角色关系变化、重要物品/地点/时间节点与硬约束；\n"
    "3. p2_compact：精简版摘要（约 p1 的一半篇幅），仅保留核心进展与决定；\n"
    "4. p3_milestone：极简里程碑摘要（1-3 句），用于远期记忆锚点；\n"
    f"5. extracted_facts：仅输出 visibility=public 的事实对象数组，无则 []。{FACT_RULES}\n"
    "压缩禁令：\n"
    "- 主语显式化：摘要与事实中所有卡内人物均须写明具体角色姓名（区分主角与各配角言行，严禁退化为“女生/少女/角色”），玩家统一称为“用户”（或“用户（姓名）”），严禁把用户称为“主角”，严禁输出 `{{user}}` 或 `{{char}}` 占位符；\n"
    "- 剥离日常寒暄、重复修辞与无长期价值的过渡细节；\n"
    "- 严禁编造对话中未曾发生的剧情或心理活动。提议、询价、请求、递出不等于双方达成约定或对方已接收；\n"
    "- 三档摘要一律用具体姓名转述，不复述台词或直接引语，不能含‘我’‘你’‘您’，只有 evidence 可以逐字摘引台词；\n"
    "- 严禁输出多余寒暄或元说明，严格输出符合 Schema 的 JSON 对象。"
)


@dataclass
class ParsedCompactionOutput:
    """解析后的结构化上下文压缩结果（兼容纯文本容错降级）。"""

    summary_text: str
    importance: int = 50
    variants: dict[str, str] = field(default_factory=dict)
    extracted_facts: list[dict[str, Any]] = field(default_factory=list)


def strip_internal_tags(text: str) -> str:
    """剥离历史文本中可能残留的 <director_note>、<world_recall>、<style_preset_post> 内部标签与 <user_input> 外壳。"""
    if not text:
        return ""
    cleaned = _DIRECTOR_NOTE_RE.sub("", sanitize_actor_text(text))
    cleaned = _WORLD_RECALL_RE.sub("", cleaned)
    cleaned = _STYLE_PRESET_POST_RE.sub("", cleaned)
    cleaned = _USER_INPUT_RE.sub(r"\1", cleaned)
    cleaned = _MULTI_NEWLINE_RE.sub("\n\n", cleaned)
    return cleaned.strip()


def _clip_transcript_to_tokens(text: str, max_tokens: int) -> str:
    """在单轮极端超长时按 70% 头部 + 20% 尾部将待压缩文本裁剪至目标 Token 上限以内。"""
    if max_tokens <= 0 or not text:
        return ""
    if estimate_tokens(text) <= max_tokens:
        return text

    marker = "\n\n[... 单轮文本过长，已省略中间片段以保护压缩窗口 ...]\n\n"
    marker_tokens = estimate_tokens(marker)
    budget = max(32, max_tokens - marker_tokens)
    head_budget = int(budget * 0.70)
    tail_budget = max(16, budget - head_budget)

    # 二分裁剪头部与尾部
    low, high = 0, len(text)
    while low < high:
        mid = (low + high + 1) // 2
        if estimate_tokens(text[:mid]) <= head_budget:
            low = mid
        else:
            high = mid - 1
    head_part = text[:low].rstrip()

    low_t, high_t = 0, len(text)
    while low_t < high_t:
        mid = (low_t + high_t + 1) // 2
        if estimate_tokens(text[-mid:]) <= tail_budget:
            low_t = mid
        else:
            high_t = mid - 1
    tail_part = text[-low_t:].lstrip() if low_t > 0 else ""

    return f"{head_part}{marker}{tail_part}".strip()


def _try_extract_json_dict(raw_text: str) -> dict[str, Any] | None:
    """容错尝试从模型输出中提取 JSON 对象，非 JSON 纯文本返回 None。"""
    text = (raw_text or "").strip()
    if not text:
        return None
    fence_match = _CODE_FENCE_RE.match(text)
    if fence_match:
        text = fence_match.group(1).strip()

    candidates: list[str] = []
    if text.startswith("{") and text.endswith("}"):
        candidates.append(text)
    else:
        first_brace = text.find("{")
        last_brace = text.rfind("}")
        if first_brace != -1 and last_brace > first_brace:
            candidates.append(text[first_brace : last_brace + 1])

    for candidate in candidates:
        try:
            loaded = json.loads(candidate)
            if isinstance(loaded, dict):
                return loaded
        except ValueError:
            try:
                repaired = parse_json_with_repair(candidate)
                if isinstance(repaired, dict):
                    return repaired
            except Exception:
                continue
    return None


def parse_compaction_output(raw_text: str) -> ParsedCompactionOutput:
    """解析结构化压缩 JSON（提取 importance / variants / extracted_facts），非 JSON 自动降级纯文本。"""
    parsed = _try_extract_json_dict(raw_text)
    if isinstance(parsed, dict):
        p1 = strip_internal_tags(str(parsed.get("p1_detailed") or parsed.get("summary_text") or ""))
        p2 = strip_internal_tags(str(parsed.get("p2_compact") or ""))
        p3 = strip_internal_tags(str(parsed.get("p3_milestone") or ""))
        primary = p1 or p2 or p3
        if primary:
            raw_imp = parsed.get("importance", 50)
            try:
                importance = max(1, min(100, int(raw_imp)))
            except (TypeError, ValueError):
                importance = 50

            variants: dict[str, str] = {"p1_detailed": primary}
            if p2:
                variants["p2_compact"] = p2
            if p3:
                variants["p3_milestone"] = p3

            raw_facts = parsed.get("extracted_facts")
            facts = [item for item in raw_facts if isinstance(item, dict)] if isinstance(raw_facts, list) else []

            return ParsedCompactionOutput(
                summary_text=primary,
                importance=importance,
                variants=variants,
                extracted_facts=facts,
            )

    # 纯文本容错降级
    plain = strip_internal_tags(raw_text)
    return ParsedCompactionOutput(
        summary_text=plain,
        importance=50,
        variants={},
        extracted_facts=[],
    )


class ContextCompactor:
    """实时止损上下文压缩影子 Worker（支持多级衰减摘要与压缩前事实兜底归档）。"""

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

    async def _resolve_slot_context_window(self, card_id: str, slot_name: SlotName) -> int:
        """解析指定槽位对应模型的物理上下文窗口，缺失时兜底 DEFAULT_CONTEXT_WINDOW。"""
        try:
            resolved = self.llm_registry.resolve_slot(card_id, slot_name)
            return max(1, int(resolved.model.context_window))
        except SlotResolutionError:
            pass

        slot = await self.repo.resolve_model_slot(card_id, slot_name)
        if slot is not None:
            model = await self.repo.get_model(slot.model_id)
            if model is not None and model.context_window > 0:
                return int(model.context_window)

        return DEFAULT_CONTEXT_WINDOW

    async def _resolve_main_context_window(self, card_id: str) -> int:
        """解析该卡 main 槽位对应模型的物理上下文窗口。"""
        return await self._resolve_slot_context_window(card_id, "main")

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
    def _filter_settled_turns(active_turns: list[TurnRecord]) -> list[TurnRecord]:
        """失败、中断和仍在流式输出的片段均不能进入正式记忆。"""
        return [t for t in active_turns if t.status == "completed"]

    @staticmethod
    def _select_turns_to_fold(active_turns: list[TurnRecord]) -> list[TurnRecord]:
        """选出最早约 60% 的已稳定活跃轮次进行折叠，保证活跃尾留有连贯上下文。"""
        settled = ContextCompactor._filter_settled_turns(active_turns)
        total = len(settled)
        if total < 2:
            return []
        min_keep = 2 if total >= 6 else 1
        raw_fold = max(1, int(total * 0.6))
        fold_count = min(raw_fold, total - min_keep)
        if fold_count < 1:
            return []
        return settled[:fold_count]

    @staticmethod
    def _build_compaction_transcript(turns: list[TurnRecord]) -> str:
        """拼接待压缩对话纯文本：严格剥离 <director_note> 与 <world_recall> 内部标签。"""
        segments: list[str] = []
        previous_contract = None
        for turn in turns:
            if turn.status != "completed":
                continue
            snapshot = turn.role_snapshot
            if snapshot and snapshot.contract != previous_contract:
                segments.append(snapshot.contract.render())
                previous_contract = snapshot.contract
            at_scene = f"轮初：{snapshot.present_before}；轮末：{snapshot.present_after}" if snapshot else "无人物快照，不推测代词"
            if snapshot and snapshot.pending_offers:
                at_scene += f"；尚未成交（物品:原持有人ID）：{snapshot.pending_offers}"
            user_raw = extract_plain_text_from_blocks(turn.user_content)
            assistant_raw = extract_plain_text_from_blocks(turn.assistant_content)
            user_clean = strip_internal_tags(user_raw)
            assistant_clean = strip_internal_tags(assistant_raw)

            user_line = user_clean if user_clean else "（主动问候/无用户输入）"
            assistant_line = assistant_clean if assistant_clean else "（无回复内容）"
            segments.append(
                f"[第 {turn.turn_index} 轮] {at_scene}\n"
                f"用户：{user_line}\n"
                f"前台叙事：{assistant_line}"
            )
        return "\n\n".join(segments)

    def _fit_turns_within_compact_budget(
        self,
        turns_to_fold: list[TurnRecord],
        *,
        max_transcript_tokens: int,
    ) -> tuple[list[TurnRecord], str]:
        """保护待压缩 transcript 不超过 compact 模型上下文窗口的 70%。"""
        selected = list(turns_to_fold)
        transcript = self._build_compaction_transcript(selected)
        while len(selected) > 1 and estimate_tokens(transcript) > max_transcript_tokens:
            selected.pop()
            transcript = self._build_compaction_transcript(selected)

        if estimate_tokens(transcript) > max_transcript_tokens:
            logger.warning(
                "单轮待压缩对话（轮次 #%d）超过 compact 窗口 70%% 预算（%d tokens），已执行安全头尾截断",
                selected[0].turn_index,
                max_transcript_tokens,
            )
            transcript = _clip_transcript_to_tokens(transcript, max_transcript_tokens)

        return selected, transcript

    async def _call_compact_llm(
        self,
        *,
        card_id: str,
        slot_name: SlotName,
        user_prompt: str,
        apply_pinned_prompt: bool | None = None,
    ) -> ParsedCompactionOutput:
        """发起单次压缩 LLM 调用（偶发返回空摘要时即时重试 1 次）。"""
        ctx = LLMContext(
            system_prompt=COMPACT_SYSTEM_PROMPT,
            messages=[UserMessage(content=user_prompt)],
            tools=[],
        )
        opts = StreamOptions(
            temperature=0.2,
            cache_retention="none",
            json_schema=COMPACT_OUTPUT_JSON_SCHEMA,
            json_schema_name="context_compaction",
            prompt_agent="compact",
            apply_pinned_prompt=apply_pinned_prompt,
        )
        parsed_output = ParsedCompactionOutput(summary_text="")
        for attempt in range(2):
            reply = await self.llm_registry.complete_for_slot(card_id, slot_name, ctx, opts)
            if reply.stop_reason in ("error", "aborted"):
                raise RuntimeError(
                    f"上下文压缩 LLM 调用失败 ({slot_name}, {reply.stop_reason}): {reply.error_message}"
                )
            parsed_output = parse_compaction_output(extract_message_text(reply))
            if parsed_output.summary_text and not any(
                unsafe_memory(text) or transfer_error({}, text)
                for text in [parsed_output.summary_text, *parsed_output.variants.values()]
            ):
                return parsed_output
            if attempt == 0:
                logger.warning("角色卡 %s 首次压缩为空或存在人称冲突，立即纠正一次", card_id)
                ctx = ctx.model_copy(update={"messages": [UserMessage(content=(
                    user_prompt + "\n【重新校对】上一版摘要为空或人称、持有人数冲突。三档均须有正文。逐件核对转交结果。"
                    "请把所有原话改成简短的第三人称转述，不得出现我、你、您、占位符或内部标签。"
                ))]})
        if not parsed_output.summary_text:
            raise RuntimeError(f"角色卡 {card_id} 上下文压缩摘要为空，拒绝提交")
        raise RuntimeError("压缩重试后仍有人称、内部标签、占位符或持有人数错误，已保留原始轮次")

    async def should_compact(self, card_id: str) -> tuple[bool, int, int]:
        """判定角色卡活跃上下文是否达到压缩阈值，返回 (needs_compact, estimated_tokens, threshold_tokens)。"""
        card = await self.repo.get_card(card_id)
        if card is None:
            return False, 0, 0

        context_window = await self._resolve_main_context_window(card_id)
        effective_ratio = await self.repo.resolve_effective_compact_ratio(card)
        ratio_limit = max(1, int(context_window * effective_ratio))
        if card.compact_max_tokens is not None and card.compact_max_tokens > 0:
            threshold = min(ratio_limit, card.compact_max_tokens)
        else:
            threshold = ratio_limit

        compactions = await self.repo.list_compactions(card_id)
        active_turns = self._filter_settled_turns(await self.repo.list_active_turns(card_id))
        summary_budget = max(256, int(context_window * DEFAULT_SUMMARY_BUDGET_RATIO))
        effective_main_system_prompt = (
            self.llm_registry.apply_pinned_system_prompt(
                "main",
                card.frozen_system_prompt or "",
            )
            if card.use_pinned_system_prompts
            else (card.frozen_system_prompt or "")
        )
        preset_post_tail = ""
        resolver = getattr(self.repo, "resolve_effective_style_preset", None)
        if callable(resolver):
            eff_preset = await resolver(card)
            if eff_preset is not None:
                compiled_p = compile_effective_preset_blocks(eff_preset, card.role_contract)
                if compiled_p is not None:
                    preset_post_tail = compiled_p.post_history_text
        estimated = estimate_active_context_tokens(
            system_prompt=effective_main_system_prompt,
            compactions=compactions,
            active_turns=active_turns,
            current_user_text=preset_post_tail,
            retain_director_notes=card.retain_director_notes,
            summary_token_budget=summary_budget,
        )
        return estimated >= threshold, estimated, threshold

    async def compact_card(self, card_id: str, *, force: bool = False) -> CompactionRecord | None:
        """对指定角色卡执行上下文压缩、事实兜底落盘、原子归档与 Frozen Prefix 搭便车重建。"""
        if not force:
            needs_compact, _, _ = await self.should_compact(card_id)
            if not needs_compact:
                return None

        card = await self.repo.get_card(card_id)
        if card is None:
            return None

        baseline_generation = self.runtime.get_card_generation(card_id)
        active_turns = await self.repo.list_active_turns(card_id)
        initial_turns = self._select_turns_to_fold(active_turns)
        if not initial_turns:
            return None

        slot_name = self._resolve_compact_slot(card_id)
        compact_ctx_window = await self._resolve_slot_context_window(card_id, slot_name)
        max_transcript_tokens = max(256, int(compact_ctx_window * COMPACT_TRANSCRIPT_WINDOW_RATIO))

        turns_to_fold, transcript = self._fit_turns_within_compact_budget(
            initial_turns,
            max_transcript_tokens=max_transcript_tokens,
        )
        first_turn = turns_to_fold[0]
        last_turn = turns_to_fold[-1]
        original_tokens = estimate_tokens(transcript)

        base_user_prompt = (
            f"请按时间线高密度总结以下第 {first_turn.turn_index} 至 {last_turn.turn_index} 轮的历史对话，"
            "并严格按 JSON Schema 输出 importance、p1_detailed、p2_compact、p3_milestone 与 extracted_facts：\n\n"
            f"<transcript>\n{transcript}\n</transcript>\n\n"
            f"{TRANSCRIPT_GUARD}"
        )

        parsed_output = await self._call_compact_llm(
            card_id=card_id,
            slot_name=slot_name,
            user_prompt=base_user_prompt,
            apply_pinned_prompt=card.use_pinned_system_prompts,
        )
        summary_tokens = estimate_tokens(parsed_output.summary_text)

        # 摘要膨胀门禁：若原文 >=200 tokens 且摘要 >=85%，以更严苛压缩指令重试 1 次；仍膨胀则拒交抛错
        expansion_limit = int(original_tokens * EXPANSION_GUARD_MAX_RATIO)
        if original_tokens >= EXPANSION_GUARD_MIN_ORIGINAL_TOKENS and summary_tokens >= expansion_limit:
            target_tokens = max(60, int(original_tokens * 0.45))
            logger.warning(
                "角色卡 %s 首次压缩摘要膨胀（原文 %d tokens -> 摘要 %d tokens，>=85%%），使用严苛压缩指令重试 1 次",
                card_id,
                original_tokens,
                summary_tokens,
            )
            stricter_prompt = (
                f"【严苛压缩重试】你上一版摘要过于冗长（约 {summary_tokens} tokens，未实现有效压缩）。\n"
                f"请将第 {first_turn.turn_index} 至 {last_turn.turn_index} 轮历史对话压缩到不超过约 {target_tokens} tokens：\n"
                "- 彻底删去修辞、寒暄、逐句复述与冗余细节，仅保留核心剧情转折、关键约定与事实状态；\n"
                "- 严格按 JSON Schema 返回更精炼的 p1_detailed、p2_compact、p3_milestone、importance 与 extracted_facts。\n\n"
                f"<transcript>\n{transcript}\n</transcript>\n\n"
                f"{TRANSCRIPT_GUARD}"
            )
            parsed_output = await self._call_compact_llm(
                card_id=card_id,
                slot_name=slot_name,
                user_prompt=stricter_prompt,
                apply_pinned_prompt=card.use_pinned_system_prompts,
            )
            summary_tokens = estimate_tokens(parsed_output.summary_text)
            if summary_tokens >= expansion_limit:
                raise RuntimeError(
                    f"角色卡 {card_id} 上下文压缩摘要重试后仍严重膨胀"
                    f"（原文 {original_tokens} tokens -> 摘要 {summary_tokens} tokens，>=85%），拒绝提交"
                )

        facts = verified_facts(parsed_output.extracted_facts, turns_to_fold, "public")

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
                or cur_first.status != "completed"
                or cur_last.status != "completed"
            ):
                logger.info(
                    "角色卡 %s 压缩区间首尾轮次（%s..%s）已变更或被回退，放弃提交",
                    card_id,
                    first_turn.id,
                    last_turn.id,
                )
                return None

            vfs = self.runtime.get_card_vfs(card_id)
            # 压缩前兜底将提取出的未落盘关键事实安全写入演员侧每日日志并提交 Git 快照
            facts_written = False
            for turn in turns_to_fold:
                entries = [f for f in facts if f.turn_index == turn.turn_index]
                if entries:
                    await self.repo.store_turn_facts(turn, [f.model_dump() for f in entries])
                    lines = [f.markdown() for f in entries]
                    date_str = datetime.fromtimestamp(turn.created_at).strftime("%Y-%m-%d")
                    facts_written |= await MemoryExtractor._append_daily_log(
                        vfs=vfs, rel_path=f"MainAgentWorkSpace/Memories/daily/{date_str}.md",
                        date_str=date_str, turn_index=turn.turn_index, entry_text="\n".join(lines),
                    )
            if facts_written:
                git_tracker = self.runtime.get_git_tracker(card_id)
                await git_tracker.commit_snapshot("chore(compactor): 压缩前兜底归档关键事实")

            compaction = CompactionRecord(
                card_id=card_id,
                from_turn_index=first_turn.turn_index,
                to_turn_index=last_turn.turn_index,
                summary_text=parsed_output.summary_text,
                token_estimate=summary_tokens,
                importance=parsed_output.importance,
                variants=parsed_output.variants,
            )
            saved = await self.repo.create_compaction_and_mark_turns(compaction)

            # 搭便车重建 Frozen System Prompt（吸收积压的记忆/世界书变动并清零 prefix_dirty）
            latest_card = await self.repo.get_card(card_id)
            if latest_card is None:
                return saved

            has_img_fn = getattr(self.runtime, "has_main_image_tools", None)
            has_img_tools = bool(has_img_fn()) if callable(has_img_fn) else False
            _, updated_card = await ensure_frozen_system_prompt(
                repo=self.repo,
                card=latest_card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                force_rebuild=True,
                has_image_tools=has_img_tools,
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
                    "importance": saved.importance,
                    "frozen_prompt_version": updated_card.frozen_prompt_version,
                    "prefix_dirty": updated_card.prefix_dirty,
                },
                card_id=card_id,
            )

            return saved
