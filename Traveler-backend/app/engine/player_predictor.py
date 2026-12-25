"""纯玩家视角输入预测与草稿扩写引擎（PlayerPredictorExecutor）。

核心设计原则：
1. 三视角防剧透红线：严禁读取 BackAgentWorkSpace、MainAgentWorkSpace 人设底牌、hidden_cast、
   hidden=True 状态字段、<director_note>、<world_recall>、思考链与工具调用记录；
   仅向模型提供玩家合法已知信息（player_brief 前情背景、player 身份契约、公开 cast、
   玩家可见公开状态栏、去内部标签后的历史摘要与近期对话）；
2. 三段式漏斗上下文：远期 compactions 多级摘要 + 中期未压缩轮次轻量过渡摘录 + 最近 N 轮完整对话
   （第 0 轮全新开局自动注入当前选中开场白），兼顾长线连贯性与 1~2 秒低延迟；
3. 模型槽位优先级：player -> main；命中 player 时尊重其自定义温度与思考档位（未指定思考时默认 off），
   回退 main 时默认关闭深度思考（off）与缓存写入（none），避免干扰主对话前缀并显著加速响应；
4. 支持空框灵感代笔（predict）、手写草稿定向扩写（expand）与连点换方向重摇（reroll）三种模式。
"""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel

from app.db.models import CardRecord, SlotName
from app.db.repositories import Repository
from app.engine.context_assembler import (
    _read_card_player_brief_sync,
    estimate_tokens,
    extract_plain_text_from_blocks,
    select_compaction_variants,
)
from app.llm.registry import LLMRegistry, SlotResolutionError
from app.llm.types import LLMContext, ResolvedSlot, StreamOptions, TextBlock, UserMessage
from app.state.schema import (
    filter_state_for_view,
    format_state_for_prompt,
    load_card_state_current,
    load_card_state_schema,
)
from app.workers.compactor import strip_internal_tags

logger = logging.getLogger(__name__)

PlayerAssistMode = Literal["predict", "expand", "reroll"]

# 槽位解析优先级：优先独立 player 槽位，未配置时回退 main 主对话槽位
PLAYER_PREDICTOR_SLOT_PRIORITY: tuple[SlotName, ...] = ("player", "main")

# 默认预算参数：将输入控制在轻量极速区间，同时保留足够前情与近期细节
DEFAULT_SUMMARY_TOKEN_BUDGET = 2400
DEFAULT_MID_TURNS_TOKEN_BUDGET = 1500
DEFAULT_PREDICTOR_TIMEOUT_SECONDS = 60.0
DEFAULT_FALLBACK_TEMPERATURE = 0.85
MAX_SINGLE_RECENT_ASSISTANT_CHARS = 2400
MAX_SINGLE_RECENT_USER_CHARS = 1200

_CODE_FENCE_RE = re.compile(r"^\s*```(?:[a-zA-Z0-9_-]+)?\s*\n?(.*?)\n?\s*```\s*$", re.DOTALL)
_WRAPPER_TAG_RE = re.compile(
    r"^\s*<(?:user_input|player_reply|reply|suggestion)\b[^>]*>(.*?)</(?:user_input|player_reply|reply|suggestion)>\s*$",
    re.IGNORECASE | re.DOTALL,
)
_SPOOFED_TAG_RE = re.compile(
    r"<(?=\s*/?\s*(?:player_brief|public_state|conversation_summary|earlier_recent_turns|"
    r"recent_dialogue|player_style_samples|player_draft_intent|previous_suggestion_to_avoid)\b)",
    re.IGNORECASE,
)


class PlayerPredictorError(RuntimeError):
    """玩家输入预测执行失败时抛出的业务异常。"""


class PlayerPredictionResult(BaseModel):
    """玩家视角输入预测单次调用结果。"""

    suggestion: str
    mode: PlayerAssistMode
    slot_used: SlotName
    model_used: str | None = None


@dataclass
class AssembledPlayerContext:
    """玩家代笔器装配后的上下文产物。"""

    llm_context: LLMContext
    mode: PlayerAssistMode
    summary_count: int
    mid_turn_count: int
    recent_turn_count: int


PLAYER_PREDICTOR_SYSTEM_PROMPT = (
    "你是互动叙事角色扮演中的「玩家视角代笔助手」。\n"
    "你的唯一职责是：完全站在玩家本人的已知视角下，根据玩家前情背景、当前公开状态、历史剧情摘要与最近对话，"
    "替玩家写出接下来自然、贴合人设且有互动推进力的下一步回复内容，供玩家直接发送或微调。\n"
    "必须严格遵守以下铁律：\n"
    "1. 纯玩家视角：只写玩家本人的台词、动作、神态或简短内心想法，严禁越权续写或预设对方角色的反应、回答、神情变化或尚未揭晓的结果。\n"
    "2. 严守已知边界：只可依据提供的玩家前情背景、公开状态与已发生对话做合理推测，严禁杜撰未经验证的秘密或打破第四面墙。\n"
    "3. 对齐玩家文风：若提供了 <player_style_samples>，尽量贴合玩家平时的人称（通常为第一人称“我”）、口吻、动作描写习惯与篇幅密度；"
    "若暂无玩家历史发言，则默认用自然克制的「简短动作/神态 + 第一人称直接对白」表达。\n"
    "4. 篇幅紧凑有推进力：通常控制在 30 至 120 字之间，紧扣对方刚抛出的话题、情绪或行动钩子，避免“嗯/好的/知道了”等敷衍水词。\n"
    "5. 严禁输出任何模板占位符（如 {{user}} / {{char}}）、说话人前缀（如“玩家：”“用户：”）、Markdown 代码块或额外解释说明；"
    "直接输出可供玩家发送的正文内容本身。"
)


def _escape_context_tags(text: str) -> str:
    """转义外部文本中可能破坏上下文 XML 分段的敏感标签左尖括号。"""
    if not text:
        return ""
    return _SPOOFED_TAG_RE.sub("&lt;", text)


def _clip_head_tail(text: str, max_chars: int, head_chars: int, tail_chars: int) -> str:
    """超长单轮文本保留头部与最关键尾部收束段。"""
    if len(text) <= max_chars:
        return text
    return f"{text[:head_chars].rstrip()}\n[... 中间片段已省略 ...]\n{text[-tail_chars:].lstrip()}"


def _read_active_greeting_sync(card_dir: Path) -> str:
    """从磁盘 card.yaml 读取当前生效开场白（供第 0 轮无对话历史时破冰预测使用）。"""
    yaml_path = Path(card_dir) / "card.yaml"
    if not yaml_path.is_file():
        return ""
    try:
        meta = yaml.safe_load(yaml_path.read_text(encoding="utf-8-sig"))
    except Exception:
        return ""
    if not isinstance(meta, dict):
        return ""

    raw_greetings = meta.get("greetings")
    if isinstance(raw_greetings, list) and raw_greetings:
        raw_idx = meta.get("selected_greeting_index", 0)
        sel_idx = raw_idx if isinstance(raw_idx, int) and not isinstance(raw_idx, bool) else 0
        sel_idx = max(0, min(sel_idx, len(raw_greetings) - 1))
        chosen = raw_greetings[sel_idx]
        if isinstance(chosen, dict):
            content = str(chosen.get("content") or "").strip()
            if content:
                return content

    initial = meta.get("initial_greeting")
    return initial.strip() if isinstance(initial, str) and initial.strip() else ""


def _resolve_mode(
    draft_hint: str | None,
    exclude_previous: str | None,
) -> tuple[PlayerAssistMode, str, str]:
    """根据前端传入的草稿意图与待避开的上一条预测判定触发模式。"""
    clean_draft = (draft_hint or "").strip()
    clean_prev = (exclude_previous or "").strip()
    if clean_prev and (not clean_draft or clean_draft == clean_prev):
        return "reroll", "", clean_prev
    if clean_draft:
        return "expand", clean_draft, clean_prev
    return "predict", "", ""


def _extract_reply_text(blocks: list[Any]) -> str:
    """仅提取 AssistantMessage 中的 TextBlock 正文文本，忽略思考链。"""
    parts = [b.text for b in blocks if isinstance(b, TextBlock) and b.text]
    return "\n".join(parts).strip()


def clean_predicted_reply(raw_text: str, player_name: str = "") -> str:
    """清洗模型输出的玩家回复，剥离多余代码块、协议标签与说话人前缀。"""
    text = (raw_text or "").strip()
    if not text:
        return ""

    fence_match = _CODE_FENCE_RE.match(text)
    if fence_match:
        text = fence_match.group(1).strip()

    wrapper_match = _WRAPPER_TAG_RE.match(text)
    if wrapper_match:
        text = wrapper_match.group(1).strip()

    prefix_candidates = ["玩家", "用户", "Player", "User"]
    cleaned_name = (player_name or "").strip()
    if cleaned_name and cleaned_name not in prefix_candidates:
        prefix_candidates.insert(0, cleaned_name)
    prefix_pattern = "|".join(re.escape(p) for p in prefix_candidates)
    text = re.sub(rf"^(?:{prefix_pattern})\s*[：:]\s*", "", text).strip()

    # 若首尾被多余的成对三引号或说明性前缀包裹则清理
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text


async def assemble_player_predictor_context(
    *,
    repo: Repository,
    card: CardRecord,
    card_dir: Path,
    draft_hint: str | None = None,
    exclude_previous: str | None = None,
    summary_token_budget: int = DEFAULT_SUMMARY_TOKEN_BUDGET,
    mid_turns_token_budget: int = DEFAULT_MID_TURNS_TOKEN_BUDGET,
) -> AssembledPlayerContext:
    """按纯玩家已知视角与三段式漏斗结构装配玩家代笔上下文（严格防剧透）。"""
    mode, clean_draft, clean_prev = _resolve_mode(draft_hint, exclude_previous)
    roles = card.role_contract
    player = roles.player

    # 0. 玩家认知基座：身份契约 + 公开登场角色（严禁包含 hidden_cast）
    identity_lines = [
        f"- 玩家姓名：{player.name}",
        f"- 玩家剧中身份：{player.identity or '以当前背景与对话中的处境为准'}",
        f"- 剧情叙事风格：{roles.narrative.mode}",
        "- 已知公开角色阵容：",
    ]
    for member in roles.cast:
        role_label = "主角" if member.role == "protagonist" else "配角"
        aliases = f"（又称{'、'.join(member.aliases)}）" if member.aliases else ""
        identity_lines.append(f"  - {role_label}：{member.name}{aliases}")

    sections: list[str] = [
        "<player_identity>\n" + "\n".join(identity_lines) + "\n</player_identity>"
    ]

    # 读取玩家前情背景（player_brief）
    player_brief = await asyncio.to_thread(_read_card_player_brief_sync, card_dir)
    if player_brief:
        sections.append(
            "<player_brief>\n"
            f"{_escape_context_tags(player_brief)}\n"
            "</player_brief>"
        )

    # 读取公开状态栏（仅玩家面板可见字段，100% 剔除 hidden=True 暗线与隐藏状态）
    if card.state_config.enabled:
        state_schema = await asyncio.to_thread(load_card_state_schema, card_dir)
        if state_schema is not None:
            state_current = await asyncio.to_thread(
                load_card_state_current, card_dir, state_schema
            )
            view_schema, view_current = filter_state_for_view(
                state_schema, state_current, debug=False
            )
            public_state_text = format_state_for_prompt(
                view_schema,
                view_current,
                include_hidden=False,
                main_only=False,
            )
            if public_state_text.strip():
                sections.append(
                    "<public_state>\n"
                    f"{_escape_context_tags(public_state_text.strip())}\n"
                    "</public_state>"
                )

    # 1. 远期历史压缩摘要（compactions）与未压缩活跃轮次
    compactions = await repo.list_compactions(card.id)
    active_turns = await repo.list_active_turns(card.id)
    settled_turns = [
        t
        for t in active_turns
        if t.status == "completed" or bool(extract_plain_text_from_blocks(t.assistant_content))
    ]

    latest_turn_index: int | None = None
    if settled_turns:
        latest_turn_index = settled_turns[-1].turn_index
    elif compactions:
        latest_turn_index = max(c.to_turn_index for c in compactions)

    summary_selected = select_compaction_variants(
        compactions,
        latest_turn_index=latest_turn_index,
        summary_token_budget=summary_token_budget,
    )
    if summary_selected:
        summary_chunks = [
            f"[第 {item.from_turn_index}–{item.to_turn_index} 轮历史摘要]\n{_escape_context_tags(text)}"
            for item, _level, text in summary_selected
        ]
        sections.append(
            "<conversation_summary>\n"
            + "\n\n".join(summary_chunks)
            + "\n</conversation_summary>"
        )

    # 2. 中期未压缩过渡摘录（填补 compactions 与最近 N 轮完整对话之间的空窗）
    recent_window = max(2, min(20, int(card.player_assist_config.recent_turns_window)))
    mid_turns = settled_turns[:-recent_window] if len(settled_turns) > recent_window else []
    recent_turns = settled_turns[-recent_window:] if settled_turns else []

    mid_entries_reversed: list[str] = []
    if mid_turns and mid_turns_token_budget > 0:
        used_mid_tokens = 0
        for turn in reversed(mid_turns):
            u_text = strip_internal_tags(extract_plain_text_from_blocks(turn.user_content))
            a_text = strip_internal_tags(extract_plain_text_from_blocks(turn.assistant_content))
            if not u_text and not a_text:
                continue
            u_short = (u_text[:160].rstrip() + "…") if len(u_text) > 160 else u_text
            a_short = ("…" + a_text[-220:].lstrip()) if len(a_text) > 220 else a_text
            lines = [f"[第 {turn.turn_index} 轮]"]
            if u_short:
                lines.append(f"玩家：{_escape_context_tags(u_short)}")
            if a_short:
                lines.append(f"剧情进展：{_escape_context_tags(a_short)}")
            entry = "\n".join(lines)
            cost = estimate_tokens(entry) + (2 if mid_entries_reversed else 0)
            if mid_entries_reversed and used_mid_tokens + cost > mid_turns_token_budget:
                break
            mid_entries_reversed.append(entry)
            used_mid_tokens += cost

    mid_entries = list(reversed(mid_entries_reversed))
    if mid_entries:
        sections.append(
            "<earlier_recent_turns>\n"
            + "\n\n".join(mid_entries)
            + "\n</earlier_recent_turns>"
        )

    # 3. 近期完整对话（严禁注入 director_note / world_recall / thinking / tool_trace）
    recent_entries: list[str] = []
    style_samples: list[str] = []
    if recent_turns:
        for turn in recent_turns:
            u_text = strip_internal_tags(extract_plain_text_from_blocks(turn.user_content))
            a_text = strip_internal_tags(extract_plain_text_from_blocks(turn.assistant_content))
            if u_text:
                style_samples.append(u_text[:200])
                u_display = _clip_head_tail(u_text, MAX_SINGLE_RECENT_USER_CHARS, 500, 600)
            else:
                u_display = ""
            a_display = (
                _clip_head_tail(a_text, MAX_SINGLE_RECENT_ASSISTANT_CHARS, 800, 1500)
                if a_text
                else ""
            )
            block_lines = [f"[第 {turn.turn_index} 轮]"]
            if u_display:
                block_lines.append(f"玩家：{_escape_context_tags(u_display)}")
            elif turn.origin == "proactive":
                block_lines.append("（角色主动发来消息）")
            if a_display:
                block_lines.append(f"剧情回复：{_escape_context_tags(a_display)}")
            if len(block_lines) > 1:
                recent_entries.append("\n".join(block_lines))
    elif not summary_selected:
        # 第 0 轮全新开局：注入当前选中的开场白支持破冰第一句代笔
        active_greeting = await asyncio.to_thread(_read_active_greeting_sync, card_dir)
        if active_greeting:
            clean_greeting = strip_internal_tags(active_greeting)
            recent_entries.append(
                "[开场情境 / 角色开场白]\n"
                f"{_escape_context_tags(_clip_head_tail(clean_greeting, MAX_SINGLE_RECENT_ASSISTANT_CHARS, 800, 1500))}"
            )

    if recent_entries:
        sections.append(
            "<recent_dialogue>\n"
            + "\n\n".join(recent_entries)
            + "\n</recent_dialogue>"
        )

    if style_samples:
        sample_lines = [
            f"{idx + 1}. {_escape_context_tags(sample)}"
            for idx, sample in enumerate(style_samples[-3:])
        ]
        sections.append(
            "<player_style_samples>\n"
            + "\n".join(sample_lines)
            + "\n</player_style_samples>"
        )

    # 4. 按触发模式附加任务指令
    if mode == "expand":
        sections.append(
            "<player_draft_intent>\n"
            f"{_escape_context_tags(clean_draft)}\n"
            "</player_draft_intent>\n"
            "任务：请忠实遵循 <player_draft_intent> 中玩家给出的意图、态度或行动方向，"
            "结合当前剧情细节与玩家人设，将其自然润色扩写为一段可直接发送的玩家回复正文。"
        )
    elif mode == "reroll":
        sections.append(
            "<previous_suggestion_to_avoid>\n"
            f"{_escape_context_tags(clean_prev)}\n"
            "</previous_suggestion_to_avoid>\n"
            "任务：玩家对上一条建议不够满意，请彻底换一个明显不同的回应态度、话题切入点或具体行动方案，"
            "以玩家视角重新生成一段可直接发送的回复正文，避免与上一条雷同。"
        )
    else:
        sections.append(
            "任务：请紧接最新一轮剧情（或开场白），以玩家视角生成一段自然、贴合人设且有互动推进力的下一步回复正文。"
        )

    user_prompt = "\n\n".join(sections)
    llm_context = LLMContext(
        system_prompt=PLAYER_PREDICTOR_SYSTEM_PROMPT,
        messages=[UserMessage(content=user_prompt)],
        tools=[],
    )
    return AssembledPlayerContext(
        llm_context=llm_context,
        mode=mode,
        summary_count=len(summary_selected),
        mid_turn_count=len(mid_entries),
        recent_turn_count=len(recent_entries),
    )


class PlayerPredictorExecutor:
    """玩家视角输入预测执行器：负责槽位回退解析、防剧透装配与输出净化。"""

    def __init__(
        self,
        *,
        repo: Repository,
        llm_registry: LLMRegistry,
        timeout_seconds: float = DEFAULT_PREDICTOR_TIMEOUT_SECONDS,
    ) -> None:
        self.repo = repo
        self.llm_registry = llm_registry
        self.timeout_seconds = max(1.0, float(timeout_seconds))

    def resolve_predictor_slot(self, card_id: str) -> tuple[SlotName, ResolvedSlot]:
        """按 player -> main 优先级解析可用模型槽位；全部未配置时抛出 SlotResolutionError。"""
        last_exc: Exception | None = None
        for slot_name in PLAYER_PREDICTOR_SLOT_PRIORITY:
            try:
                resolved = self.llm_registry.resolve_slot(card_id, slot_name)
                return slot_name, resolved
            except SlotResolutionError as exc:
                last_exc = exc
                continue
        raise SlotResolutionError(
            f"尚未配置玩家代笔模型（player）或主对话模型（main），请先在模型设置中绑定模型: {last_exc}"
        )

    async def predict_input(
        self,
        *,
        card: CardRecord,
        card_dir: Path,
        draft_hint: str | None = None,
        exclude_previous: str | None = None,
        timeout_seconds: float | None = None,
    ) -> PlayerPredictionResult:
        """执行单次玩家输入预测或草稿扩写，返回可直接填入输入框的纯净建议文本。"""
        slot_name, resolved = self.resolve_predictor_slot(card.id)
        assembled = await assemble_player_predictor_context(
            repo=self.repo,
            card=card,
            card_dir=card_dir,
            draft_hint=draft_hint,
            exclude_previous=exclude_previous,
        )

        # 命中独立 player 槽位时尊重其配置（未在槽位显式指定思考档位时默认 off 加速）；
        # 回退至 main 槽位时默认关闭深度思考并设合适创作温度，避免拖慢交互响应。
        if slot_name == "player":
            eff_temperature = resolved.temperature
            raw_slot = await self.repo.resolve_model_slot(card.id, "player")
            if raw_slot is not None and raw_slot.thinking_level is not None:
                eff_thinking = resolved.thinking_level
            else:
                eff_thinking = "off"
        else:
            eff_temperature = DEFAULT_FALLBACK_TEMPERATURE
            eff_thinking = "off"

        eff_timeout = (
            max(1.0, float(timeout_seconds))
            if timeout_seconds is not None
            else self.timeout_seconds
        )
        opts = StreamOptions(
            temperature=eff_temperature,
            max_tokens=512,
            thinking_level=eff_thinking,  # type: ignore[arg-type]
            cache_retention="none",
            prompt_agent="player",
            apply_pinned_prompt=card.use_pinned_system_prompts,
            timeout=eff_timeout,
            max_retries=1,
            session_id=f"{card.id}:player",
        )

        try:
            reply = await asyncio.wait_for(
                self.llm_registry.complete_for_slot(
                    card.id,
                    slot_name,
                    assembled.llm_context,
                    opts,
                ),
                timeout=eff_timeout,
            )
        except TimeoutError as exc:
            raise PlayerPredictorError(f"玩家输入预测超时（>{eff_timeout:.0f}秒），请稍后重试") from exc

        model_used = (
            f"{reply.provider_id}/{reply.model_name}"
            if reply.provider_id and reply.model_name
            else None
        )
        if reply.stop_reason in ("error", "aborted"):
            detail = (reply.error_message or reply.stop_reason or "模型调用失败").strip()
            raise PlayerPredictorError(f"玩家输入预测失败：{detail}")

        raw_text = _extract_reply_text(reply.content)
        suggestion = clean_predicted_reply(raw_text, card.role_contract.player.name)
        if not suggestion:
            raise PlayerPredictorError("模型未返回有效回复建议，请点击重试")

        return PlayerPredictionResult(
            suggestion=suggestion,
            mode=assembled.mode,
            slot_used=slot_name,
            model_used=model_used,
        )
