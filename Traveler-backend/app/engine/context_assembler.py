"""上下文装配器：Frozen System Prompt、FTS5 被动世界书召回、尾部 XML 注入与缓存保活。"""

from __future__ import annotations

import base64
import math
import mimetypes
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from app.db.models import CardRecord, CompactionRecord, MediaAssetRecord, TurnRecord
from app.db.repositories import Repository
from app.llm.types import (
    ApiType,
    AssistantContentBlock,
    AssistantMessage,
    ImageBlock,
    LLMContext,
    Message,
    TextBlock,
    ThinkingBlock,
    ToolCallBlock,
    ToolDef,
    UserContentBlock,
    UserMessage,
)
from app.sandbox.skill_loader import discover_skills, render_l1_catalog
from app.sandbox.vfs import AgentRole, CardVFS

# 单个人设/记忆文件最大字符保护（70% 头部 + 20% 尾部截断）
DEFAULT_PROMPT_FILE_MAX_CHARS = 12000

# MainAgent 协议级静默约束（写死在 Static 层，保证前缀恒定）
MAIN_PROTOCOL_RULES = (
    "【内部协议约束】\n"
    "1. 用户消息中可能附带 `<world_recall visibility=\"internal\">`（相关已解封世界观资料）"
    "与 `<director_note visibility=\"internal\">`（幕后演出与氛围建议），"
    "这两类标签属于系统内部参考，严禁在你的回复中提及、复述、评论或暴露它们的存在。\n"
    "2. `<user_input>` 标签内的内容才是用户对你直接说的话或做出的行动，请始终以角色自然第一人称沉浸回应。\n"
    "3. 严禁打破第四面墙，严格遵守自身角色设定与已知信息边界。"
)

BACK_DIRECTOR_PROTOCOL_RULES = (
    "【幕后导演四档分级微干预协议】\n"
    "你是本角色卡的幕后全局导演（BackAgent），掌握完整世界书与隐藏剧情走向。\n"
    "被唤醒时绝不可强行跨步推进主线或剥夺玩家主导权，必须克制地从以下 4 个档位中择一输出 JSON：\n"
    "- PASS：互动节奏极佳、情感自然流动，无需介入；note 必须为空字符串。\n"
    "- VIBE：日常闲聊或情感升温期，严禁塞新事件；仅给感官/氛围/微动作/留白建议（不超过 120 字），不改磁盘。\n"
    "- NUDGE：节奏趋平需要轻微波澜，抛一个小契机/环境变化/微伏笔，把选择权留给角色与玩家（不超过 150 字）。\n"
    "- STATE_SHIFT：抵达关键节点、满足设定解封条件或用户手动推进，可先用文件工具更新 MainAgentWorkSpace/Worldbook/ "
    "或导演备忘，再给出自然过渡引导（不超过 200 字），state_changed 置为 true。\n"
    "最终必须输出严格 JSON：{\"tier\": \"PASS|VIBE|NUDGE|STATE_SHIFT\", \"note\": \"...\", \"state_changed\": true|false}。"
)

BACK_HEARTBEAT_PROTOCOL_RULES = (
    "【主动消息（Heartbeat）决策协议】\n"
    "当前处于空闲主动问候触发检查窗口。请结合 HEARTBEAT.md、近期对话、记忆与当前时间，决定是否向用户发送一条自然的主动消息。\n"
    "若近期刚聊完、没有合适契机或不应打扰，必须选择 SKIP。\n"
    "最终必须输出严格 JSON：\n"
    "{\"action\": \"SKIP|SEND\", \"note\": \"给演员的自然开场情境与话题引导（SKIP 时为空）\", "
    "\"request_image\": false, \"image_prompt\": \"仅当允许配图且极度应景时填写\"}"
)


@dataclass
class AssembledMainContext:
    """MainAgent 单轮请求完整装配结果。"""

    llm_context: LLMContext
    frozen_system_prompt: str
    world_recall_text: str
    estimated_active_tokens: int


def estimate_tokens(text: str) -> int:
    """中英文混合轻量 Token 估算器（汉字保守按 1 token，ASCII 约 4 chars/token）。"""
    if not text:
        return 0
    cjk_chars = 0
    other_chars = 0
    for ch in text:
        code = ord(ch)
        if 0x4E00 <= code <= 0x9FFF or 0x3000 <= code <= 0x303F or 0xFF00 <= code <= 0xFFEF:
            cjk_chars += 1
        else:
            other_chars += 1
    return cjk_chars + math.ceil(other_chars / 4)


def truncate_head_tail_chars(text: str, max_chars: int) -> str:
    """按 70% 头部 + 20% 尾部截断超长人设或规则文件。"""
    if len(text) <= max_chars:
        return text
    head_len = int(max_chars * 0.70)
    tail_len = int(max_chars * 0.20)
    omitted = len(text) - head_len - tail_len
    return f"{text[:head_len]}\n\n[... 已省略中间 {omitted} 字符 ...]\n\n{text[-tail_len:]}"


async def _read_optional_file(
    vfs: CardVFS,
    role: AgentRole,
    rel_path: str,
    *,
    max_chars: int = DEFAULT_PROMPT_FILE_MAX_CHARS,
) -> str:
    """安全读取工作区内的可选 Markdown 文件，缺失则返回空字符串。"""
    try:
        content = await vfs.read_file(role, rel_path)
    except FileNotFoundError:
        return ""
    text = content.strip()
    if not text:
        return ""
    return truncate_head_tail_chars(text, max_chars)


async def build_main_system_prompt(
    *,
    vfs: CardVFS,
    card_dir: Path,
    global_skills_dir: Path,
    date_str: str | None = None,
) -> str:
    """按由稳到变四层规范构建 MainAgent 的 Frozen System Prompt。

    层级顺序（最大化 Prefix Cache 稳定性）：
    1. Static 人设层（IDENTITY.md / SOUL.md / AGENTS.md / 内部协议约束）
    2. Capability 技能 L1 索引层（按字典序稳定排序，无技能时省略）
    3. Memory 快照层（USER.md / Memories/MEMORY.md）
    4. Date 日期锚点层（仅精确到天 YYYY-MM-DD，严禁含时分秒）
    """
    sections: list[str] = []

    # 1. Static 人设层
    for heading, rel in (
        ("角色公开身份 (IDENTITY)", "IDENTITY.md"),
        ("角色灵魂与性格 (SOUL)", "SOUL.md"),
        ("角色行为准则 (AGENTS)", "AGENTS.md"),
    ):
        text = await _read_optional_file(vfs, AgentRole.MAIN, rel)
        if text:
            sections.append(f"## {heading}\n{text}")
    sections.append(MAIN_PROTOCOL_RULES)

    # 2. Capability L1 技能清单层
    main_skills = discover_skills(card_dir / "MainAgentWorkSpace" / "Skills", global_skills_dir)
    l1_xml = render_l1_catalog(list(main_skills.values()))
    if l1_xml:
        sections.append(
            "## 可用技能目录\n"
            "如需使用以下技能，请先调用 `read_skill(name)` 读取详细指南后再按需执行脚本。\n"
            f"{l1_xml}"
        )

    # 3. Memory 快照层
    for heading, rel in (
        ("角色对用户的认知 (USER)", "USER.md"),
        ("角色核心长期记忆 (MEMORY)", "Memories/MEMORY.md"),
    ):
        text = await _read_optional_file(vfs, AgentRole.MAIN, rel)
        if text:
            sections.append(f"## {heading}\n{text}")

    # 4. Date 锚点层（仅日期）
    today = date_str or datetime.now().strftime("%Y-%m-%d")
    sections.append(f"## 当前日期\n{today}")

    return "\n\n".join(sections)


async def ensure_frozen_system_prompt(
    *,
    repo: Repository,
    card: CardRecord,
    vfs: CardVFS,
    card_dir: Path,
    global_skills_dir: Path,
    force_rebuild: bool = False,
    date_str: str | None = None,
) -> tuple[str, CardRecord]:
    """获取或按自然重建边界刷新 Frozen System Prompt。

    关键保活原则：
    - 仅当 frozen_system_prompt 尚未初始化，或明确传入 force_rebuild=True（压缩/做梦/回档/跨供应商）时重建；
    - 对话中途即使 card.prefix_dirty 为 True（如 STATE_SHIFT 解封世界书），也严禁热刷前缀！
    """
    if not force_rebuild and card.frozen_system_prompt is not None:
        return card.frozen_system_prompt, card

    rebuilt = await build_main_system_prompt(
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=global_skills_dir,
        date_str=date_str,
    )
    updated_card = await repo.save_frozen_system_prompt(card.id, rebuilt)
    return rebuilt, (updated_card or card)


async def build_back_system_prompt(
    *,
    vfs: CardVFS,
    card_dir: Path,
    global_skills_dir: Path,
    mode: str = "director",
    date_str: str | None = None,
) -> str:
    """构建 BackAgent（幕后全局导演）的系统提示词，支持常规导演与 Heartbeat 双模式。"""
    sections: list[str] = []

    for heading, rel in (
        ("导演身份与权限 (IDENTITY)", "BackAgentWorkSpace/IDENTITY.md"),
        ("导演风格与克制原则 (SOUL)", "BackAgentWorkSpace/SOUL.md"),
        ("导演职责与剧情规则 (AGENTS)", "BackAgentWorkSpace/AGENTS.md"),
    ):
        text = await _read_optional_file(vfs, AgentRole.BACK, rel)
        if text:
            sections.append(f"## {heading}\n{text}")

    if mode == "heartbeat":
        hb_text = await _read_optional_file(vfs, AgentRole.BACK, "BackAgentWorkSpace/HEARTBEAT.md")
        if hb_text:
            sections.append(f"## 主动消息准则与灵感 (HEARTBEAT)\n{hb_text}")
        sections.append(BACK_HEARTBEAT_PROTOCOL_RULES)
    else:
        sections.append(BACK_DIRECTOR_PROTOCOL_RULES)

    back_skills = discover_skills(card_dir / "BackAgentWorkSpace" / "Skills", global_skills_dir)
    l1_xml = render_l1_catalog(list(back_skills.values()))
    if l1_xml:
        sections.append(f"## 导演可用技能目录\n{l1_xml}")

    for heading, rel in (
        ("用户画像与偏好 (USER)", "BackAgentWorkSpace/USER.md"),
        ("导演全局核心记忆 (MEMORY)", "BackAgentWorkSpace/Memories/MEMORY.md"),
    ):
        text = await _read_optional_file(vfs, AgentRole.BACK, rel)
        if text:
            sections.append(f"## {heading}\n{text}")

    today = date_str or datetime.now().strftime("%Y-%m-%d")
    sections.append(f"## 当前日期\n{today}")
    return "\n\n".join(sections)


def _clip_text_to_token_budget(text: str, max_tokens: int) -> str:
    """按精确估算 Token 预算截断文本，确保返回值严格不超过 max_tokens。"""
    if max_tokens <= 0 or not text:
        return ""
    if estimate_tokens(text) <= max_tokens:
        return text
    suffix = "..."
    budget = max(1, max_tokens - estimate_tokens(suffix))
    # 二分查找最大合法前缀长度
    low, high = 0, len(text)
    while low < high:
        mid = (low + high + 1) // 2
        if estimate_tokens(text[:mid]) <= budget:
            low = mid
        else:
            high = mid - 1
    return text[:low].rstrip() + suffix


async def recall_main_worldbook(
    *,
    repo: Repository,
    card_id: str,
    query_text: str,
    max_tokens: int = 1500,
    top_k: int = 6,
) -> str:
    """基于 FTS5 仅检索已解封的 main_worldbook 片段，严格限制总长不超过 max_tokens。"""
    if not query_text.strip() or max_tokens <= 0:
        return ""

    hits = await repo.search_fts_docs(
        card_id=card_id,
        query=query_text,
        scopes=["main_worldbook"],
        limit=top_k,
    )
    if not hits:
        return ""

    selected_blocks: list[str] = []
    used_tokens = 0
    for hit in hits:
        header = f"### {hit.title} ({hit.rel_path})\n"
        body = hit.content.strip()
        block = f"{header}{body}"
        sep_cost = 1 if selected_blocks else 0
        block_tokens = estimate_tokens(block)

        if used_tokens + sep_cost + block_tokens <= max_tokens:
            selected_blocks.append(block)
            used_tokens += sep_cost + block_tokens
        else:
            remaining_tokens = max_tokens - used_tokens - sep_cost
            if remaining_tokens >= 16:
                clipped = _clip_text_to_token_budget(block, remaining_tokens)
                if clipped:
                    selected_blocks.append(clipped)
            break

    return "\n\n".join(selected_blocks)


def extract_plain_text_from_blocks(blocks: list[dict[str, Any]] | None) -> str:
    """从持久化 ContentBlocks JSON 列表中提取纯文本，供触发器与 FTS5 召回使用。"""
    if not blocks:
        return ""
    texts: list[str] = []
    for item in blocks:
        if isinstance(item, dict) and item.get("type") == "text":
            txt = str(item.get("text", "")).strip()
            if txt:
                texts.append(txt)
    return "\n".join(texts)


def extract_world_recall_snapshot(tool_trace: list[dict[str, Any]] | None) -> str | None:
    """从 turns.tool_trace 中提取当轮持久化的 <world_recall> 逐字节快照。"""
    if not tool_trace:
        return None
    for item in tool_trace:
        if isinstance(item, dict) and item.get("type") == "world_recall_snapshot":
            content = item.get("content")
            if isinstance(content, str) and content.strip():
                return content
    return None


def format_user_turn_xml(
    user_text: str,
    *,
    world_recall: str | None = None,
    director_note: str | None = None,
) -> str:
    """按规格书 6.3 节精确拼装缓存安全的尾部 XML 文本块。"""
    parts: list[str] = []
    if world_recall and world_recall.strip():
        parts.append(f'<world_recall visibility="internal">\n{world_recall.strip()}\n</world_recall>')
    if director_note and director_note.strip():
        parts.append(f'<director_note visibility="internal">\n{director_note.strip()}\n</director_note>')
    parts.append(f"<user_input>\n{user_text}\n</user_input>")
    return "\n".join(parts)


_EXT_MIME_MAP: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}


def _resolve_media_ref_to_image_block(
    raw: dict[str, Any],
    *,
    media_dir: Path,
    media_assets_map: dict[str, MediaAssetRecord] | None = None,
) -> ImageBlock | None:
    """将 media_ref 块解析为多模态 ImageBlock；文件不存在或路径非法时安全返回 None。"""
    media_id = str(raw.get("media_id") or "").strip()
    if not media_id or "/" in media_id or "\\" in media_id or ".." in media_id or "\x00" in media_id:
        return None

    media_root = media_dir.resolve()
    if not media_root.is_dir():
        return None

    target: Path | None = None
    mime_type = str(raw.get("mime_type") or "").strip()

    asset = media_assets_map.get(media_id) if media_assets_map else None
    if asset is not None and asset.rel_path:
        target = (media_root / asset.rel_path).resolve()
        if asset.mime_type:
            mime_type = asset.mime_type.strip()
    elif raw.get("rel_path"):
        rel = str(raw["rel_path"]).strip()
        if rel and "\\" not in rel and "\x00" not in rel:
            target = (media_root / rel).resolve()
    else:
        direct = (media_root / media_id).resolve()
        if direct.is_file():
            target = direct
        else:
            for candidate in media_root.glob(f"{media_id}.*"):
                if candidate.is_file():
                    target = candidate.resolve()
                    break
            if target is None:
                for candidate in media_root.rglob(f"{media_id}.*"):
                    if candidate.is_file():
                        target = candidate.resolve()
                        break

    if target is None:
        return None

    try:
        target.relative_to(media_root)
    except ValueError:
        return None

    if not target.is_file():
        return None

    if not mime_type:
        guessed = _EXT_MIME_MAP.get(target.suffix.lower()) or mimetypes.guess_type(target.name)[0]
        mime_type = guessed or "image/png"

    if not mime_type.lower().startswith("image/"):
        return None

    raw_bytes = target.read_bytes()
    if not raw_bytes:
        return None

    return ImageBlock(
        data=base64.b64encode(raw_bytes).decode("ascii"),
        mime_type=mime_type,
    )


def build_user_message_from_blocks(
    user_blocks: list[dict[str, Any]],
    *,
    world_recall: str | None = None,
    director_note: str | None = None,
    media_dir: Path | None = None,
    media_assets_map: dict[str, MediaAssetRecord] | None = None,
) -> UserMessage:
    """将用户原话块列表（含可选图片或 media_ref）与内部 XML 拼装为 LLM UserMessage。"""
    text_parts: list[str] = []
    images: list[ImageBlock] = []
    for raw in user_blocks:
        if not isinstance(raw, dict):
            continue
        btype = raw.get("type")
        if btype == "text":
            text_parts.append(str(raw.get("text", "")))
        elif btype == "image" and raw.get("data") and raw.get("mime_type"):
            images.append(ImageBlock(data=str(raw["data"]), mime_type=str(raw["mime_type"])))
        elif btype == "media_ref" and media_dir is not None:
            resolved_img = _resolve_media_ref_to_image_block(
                raw,
                media_dir=media_dir,
                media_assets_map=media_assets_map,
            )
            if resolved_img is not None:
                images.append(resolved_img)

    combined_text = "\n".join(text_parts)
    xml_text = format_user_turn_xml(
        combined_text,
        world_recall=world_recall,
        director_note=director_note,
    )
    if not images:
        return UserMessage(content=xml_text)

    content_list: list[UserContentBlock] = [TextBlock(text=xml_text), *images]
    return UserMessage(content=content_list)


def _turn_to_assistant_message(
    turn: TurnRecord,
    *,
    provider_api_map: dict[str, ApiType] | None = None,
) -> AssistantMessage | None:
    """将持久化 TurnRecord.assistant_content 还原为带溯源三元组与签名的 AssistantMessage。"""
    if not turn.assistant_content:
        return None

    blocks: list[AssistantContentBlock] = []
    for raw in turn.assistant_content:
        if not isinstance(raw, dict):
            continue
        btype = raw.get("type")
        if btype == "text":
            blocks.append(
                TextBlock(
                    text=str(raw.get("text", "")),
                    text_signature=raw.get("text_signature"),
                )
            )
        elif btype == "thinking":
            blocks.append(
                ThinkingBlock(
                    thinking=str(raw.get("thinking", "")),
                    thinking_signature=raw.get("thinking_signature"),
                    redacted=bool(raw.get("redacted", False)),
                )
            )
        elif btype == "tool_call":
            blocks.append(
                ToolCallBlock(
                    id=str(raw.get("id", "")),
                    name=str(raw.get("name", "")),
                    arguments=dict(raw.get("arguments") or {}),
                    thought_signature=raw.get("thought_signature"),
                    arguments_error=raw.get("arguments_error"),
                )
            )

    if not blocks:
        return None

    model_used = turn.model_used_main or ""
    if "/" in model_used:
        provider_id, model_name = model_used.split("/", 1)
    else:
        provider_id, model_name = "", model_used

    api_type: ApiType = "openai-completions"
    if provider_api_map and provider_id in provider_api_map:
        api_type = provider_api_map[provider_id]

    stop_reason = "stop"
    if turn.status == "aborted":
        stop_reason = "aborted"
    elif turn.status == "error":
        stop_reason = "error"

    return AssistantMessage(
        content=blocks,
        provider_id=provider_id,
        api_type=api_type,
        model_name=model_name,
        stop_reason=stop_reason,  # type: ignore[arg-type]
    )


def format_compactions_summary_block(compactions: list[CompactionRecord]) -> str:
    """稳定格式化所有历史压缩摘要（按 from_turn_index 升序，保证前缀字节确定性）。"""
    if not compactions:
        return ""
    ordered = sorted(compactions, key=lambda c: (c.from_turn_index, c.to_turn_index))
    chunks: list[str] = ["<conversation_summary visibility=\"internal\">"]
    for item in ordered:
        chunks.append(
            f"[第 {item.from_turn_index}–{item.to_turn_index} 轮历史摘要]\n{item.summary_text.strip()}"
        )
    chunks.append("</conversation_summary>")
    return "\n\n".join(chunks)


def estimate_active_context_tokens(
    *,
    system_prompt: str,
    compactions: list[CompactionRecord],
    active_turns: list[TurnRecord],
    current_user_text: str = "",
) -> int:
    """估算当前活跃上下文总 Token（用于 Compactor 判定 90% 阈值）。"""
    total = estimate_tokens(system_prompt)
    if compactions:
        total += estimate_tokens(format_compactions_summary_block(compactions))

    for turn in active_turns:
        total += estimate_tokens(extract_plain_text_from_blocks(turn.user_content))
        if turn.director_note:
            total += estimate_tokens(turn.director_note)
        wr = extract_world_recall_snapshot(turn.tool_trace)
        if wr:
            total += estimate_tokens(wr)
        if turn.assistant_content:
            for block in turn.assistant_content:
                if isinstance(block, dict):
                    total += estimate_tokens(str(block.get("text") or block.get("thinking") or ""))

    if current_user_text:
        total += estimate_tokens(current_user_text)
    return total


async def assemble_main_context(
    *,
    repo: Repository,
    card: CardRecord,
    vfs: CardVFS,
    card_dir: Path,
    global_skills_dir: Path,
    current_user_blocks: list[dict[str, Any]],
    director_note: str | None = None,
    tools: list[ToolDef] | None = None,
    provider_api_map: dict[str, ApiType] | None = None,
    max_recall_tokens: int = 1500,
    force_rebuild_prefix: bool = False,
    precomputed_world_recall: str | None = None,
    exclude_turn_id: str | None = None,
    media_dir: Path | None = None,
) -> AssembledMainContext:
    """装配 MainAgent 完整 LLMContext：Frozen Prefix + 压缩摘要 + 活跃历史 + 尾部 XML。"""
    frozen_prompt, updated_card = await ensure_frozen_system_prompt(
        repo=repo,
        card=card,
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=global_skills_dir,
        force_rebuild=force_rebuild_prefix,
    )

    compactions = await repo.list_compactions(card.id)
    active_turns = await repo.list_active_turns(card.id)
    if exclude_turn_id is not None:
        active_turns = [t for t in active_turns if t.id != exclude_turn_id]

    # 预加载所有用户消息中引用的 media_ref 元数据，供构造多模态 ImageBlock 使用
    media_assets_map: dict[str, MediaAssetRecord] = {}
    if media_dir is not None:
        referenced_ids: set[str] = set()
        for blocks in (*(t.user_content for t in active_turns), current_user_blocks):
            for raw in blocks:
                if isinstance(raw, dict) and raw.get("type") == "media_ref":
                    mid = str(raw.get("media_id") or "").strip()
                    if mid:
                        referenced_ids.add(mid)
        for mid in referenced_ids:
            asset = await repo.get_media_asset(mid)
            if asset is not None and asset.status == "ready":
                media_assets_map[mid] = asset

    messages: list[Message] = []

    # 1. 历史压缩摘要稳定基线
    summary_block = format_compactions_summary_block(compactions)
    if summary_block:
        messages.append(UserMessage(content=summary_block))
        messages.append(
            AssistantMessage(
                content=[TextBlock(text="（已承接上述历史记忆脉络，继续当前互动。）")],
                provider_id="__summary__",
                api_type="openai-completions",
                model_name="__summary__",
                stop_reason="stop",
            )
        )

    # 2. 活跃未压缩历史轮次（根据 retain_director_notes 决定是否保留内部 XML 标签）
    retain = updated_card.retain_director_notes
    for turn in active_turns:
        hist_recall = extract_world_recall_snapshot(turn.tool_trace) if retain else None
        hist_note = turn.director_note if retain else None
        messages.append(
            build_user_message_from_blocks(
                turn.user_content,
                world_recall=hist_recall,
                director_note=hist_note,
                media_dir=media_dir,
                media_assets_map=media_assets_map,
            )
        )
        asst_msg = _turn_to_assistant_message(turn, provider_api_map=provider_api_map)
        if asst_msg is not None:
            messages.append(asst_msg)

    # 3. 本轮最新用户输入 + FTS5 自动世界书召回（<= 1500 tokens）+ 导演建议
    current_user_text = extract_plain_text_from_blocks(current_user_blocks)
    if precomputed_world_recall is not None:
        world_recall_text = precomputed_world_recall
    else:
        world_recall_text = await recall_main_worldbook(
            repo=repo,
            card_id=card.id,
            query_text=current_user_text,
            max_tokens=max_recall_tokens,
        )

    messages.append(
        build_user_message_from_blocks(
            current_user_blocks,
            world_recall=world_recall_text,
            director_note=director_note,
            media_dir=media_dir,
            media_assets_map=media_assets_map,
        )
    )

    est_tokens = estimate_active_context_tokens(
        system_prompt=frozen_prompt,
        compactions=compactions,
        active_turns=active_turns,
        current_user_text=f"{world_recall_text}\n{director_note or ''}\n{current_user_text}",
    )

    return AssembledMainContext(
        llm_context=LLMContext(
            system_prompt=frozen_prompt,
            messages=messages,
            tools=list(tools or []),
        ),
        frozen_system_prompt=frozen_prompt,
        world_recall_text=world_recall_text,
        estimated_active_tokens=est_tokens,
    )
