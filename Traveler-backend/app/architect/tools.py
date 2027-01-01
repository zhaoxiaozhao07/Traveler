"""角色卡构建师 8 大专用虚拟草稿工具、前置 VFS 威胁扫描与 Schema/YAML 校验。

职责：
1. 严格约束构建师模型仅能通过 SQLite 虚拟草稿表读写文件，严禁触碰磁盘目录；
2. 统一实现草稿路径白名单校验、核心常驻文件前置 VFS 威胁扫描（阻断注入与不可见符）及 Schema/YAML 校验；
3. 提供 8 个构建师工具（list/read/search/upsert/patch/delete/classify_worldbook_entries/update_greetings）；
4. 每次草稿变更实时通过 WSManager 广播 architect_draft_updated 瞬态事件驱动前端即时刷新。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any

import yaml
from pydantic import ValidationError

from app.db.models import (
    ArchitectDraftFileRecord,
    ArchitectSessionRecord,
    ArchitectSourceType,
    DreamConfig,
    HeartbeatConfig,
    ImageGenConfig,
    PlayerAssistConfig,
    StateConfig,
    TriggerConfig,
)
from app.db.repositories import Repository
from app.engine.trigger import MAX_TRIGGER_REGEX_LENGTH, is_safe_trigger_regex
from app.llm.types import ToolDef
from app.narrative import profile_error, prose_error, role_fields, without_stale_rules
from app.sandbox.vfs import (
    CardVFS,
    VFSPathViolationError,
    VFSThreatDetectedError,
    _extract_markdown_fts_meta,
    _scan_sensitive_content,
)
from app.state.schema import StateCurrent, StateSchema, is_finite_number, validate_role_bindings
from app.transport.ws_manager import WSManager
from app.workers.media_worker import validate_reference_image_url_static

# 需要触发前置 VFS 威胁扫描的核心常驻文件名（大小写不敏感）
CORE_SCANNED_FILENAMES_UPPER: frozenset[str] = frozenset(
    {"SOUL.MD", "IDENTITY.MD", "AGENTS.MD", "USER.MD", "MEMORY.MD", "HEARTBEAT.MD"}
)

# 允许的世界书批量路由动作
VALID_WORLDBOOK_ACTIONS: frozenset[str] = frozenset(
    {"unlock_to_main", "keep_back_only", "merged_delete", "discard_garbage"}
)

_BACK_WORLDBOOK_PREFIX = "BackAgentWorkSpace/Worldbook/"
_MAIN_WORLDBOOK_PREFIX = "MainAgentWorkSpace/Worldbook/"

# card.yaml 各受控配置子块允许的严格标准键集合（拦截构建师幻觉键防落盘静默丢弃）
_ALLOWED_TRIGGER_CONFIG_KEYS: frozenset[str] = frozenset(
    {
        "mode",
        "min_turns",
        "max_turns",
        "pacing_style",
        "min_event_cooldown",
        "keywords",
        "regexes",
        "state_watch_fields",
        "watch_rules",
    }
)
_ALLOWED_HEARTBEAT_CONFIG_KEYS: frozenset[str] = frozenset(
    {"enabled", "min_idle_min", "max_idle_min", "quiet_start", "quiet_end", "max_unread", "allow_image"}
)
_ALLOWED_DREAM_CONFIG_KEYS: frozenset[str] = frozenset({"enabled", "cron_expr"})
_ALLOWED_STATE_CONFIG_KEYS: frozenset[str] = frozenset({"enabled"})
_ALLOWED_PLAYER_ASSIST_CONFIG_KEYS: frozenset[str] = frozenset(
    {
        "enabled",
        "recent_turns_window",
        "length_preset",
        "min_chars",
        "max_chars",
        "style_hint",
        "follow_player_length",
    }
)
_ALLOWED_IMAGE_GEN_CONFIG_KEYS: frozenset[str] = frozenset(
    {
        "mode",
        "style_prompt",
        "preferred_tool",
        "cooldown_turns",
        "enforce_fallback",
        "reference_image_source",
        "reference_media_id",
        "reference_image_url",
        "reference_image_param",
        "reference_strength",
    }
)
_ALLOWED_NARRATIVE_MODES: frozenset[str] = frozenset(
    {"first_person", "third_person_limited", "third_person_ensemble"}
)
# State/schema.json 与 State/current.json 严格标准键白名单（拦截被 Pydantic extra='ignore' 静默吞掉的幻觉键）
_ALLOWED_STATE_SCHEMA_ROOT_KEYS: frozenset[str] = frozenset({"version", "groups", "fields"})
_ALLOWED_STATE_GROUP_KEYS: frozenset[str] = frozenset({"id", "label"})
_ALLOWED_STATE_FIELD_KEYS: frozenset[str] = frozenset(
    {
        "key",
        "owner_id",
        "label",
        "type",
        "group",
        "default",
        "min",
        "max",
        "max_delta_per_turn",
        "pinned",
        "hidden",
        "visible_to_main",
        "update_rule",
    }
)
_ALLOWED_STATE_CURRENT_ROOT_KEYS: frozenset[str] = frozenset(
    {"values", "last_turn_index", "last_patches"}
)

# 双工作区根目录严格允许的标准核心文件白名单（小写键 -> 规范大小写名，拦截 DIRECTOR.md 等孤儿文件）
_MAIN_ROOT_ALLOWED_FILES: dict[str, str] = {
    "identity.md": "IDENTITY.md",
    "soul.md": "SOUL.md",
    "agents.md": "AGENTS.md",
    "user.md": "USER.md",
}
_BACK_ROOT_ALLOWED_FILES: dict[str, str] = {
    "identity.md": "IDENTITY.md",
    "soul.md": "SOUL.md",
    "agents.md": "AGENTS.md",
    "heartbeat.md": "HEARTBEAT.md",
    "user.md": "USER.md",
}
# 前台演员核心文件集合（用于防剧透隔离扫描）
_MAIN_CORE_PATHS: frozenset[str] = frozenset(
    {
        "MainAgentWorkSpace/IDENTITY.md",
        "MainAgentWorkSpace/SOUL.md",
        "MainAgentWorkSpace/AGENTS.md",
        "MainAgentWorkSpace/USER.md",
    }
)
# 裸露的 {{user}} / {{char}} 或 <user> / <char> 模板占位符（豁免反引号包裹的代码说明）
_BARE_PLACEHOLDER_RE = re.compile(
    r"(?<!`)(?:\{\{\s*(?:user|char)\s*\}\}|<\s*(?:user|char)\s*>)(?!`)",
    re.IGNORECASE,
)
# SillyTavern 运行时宏、状态变量标签与 EJS 脚本（无论是否反引号均不允许出现在净化后核心文件/演员世界书/开场白）
_ST_MACRO_OR_EJS_RE = re.compile(
    r"(\{\{\s*(?:format_message_variable|getvar|setvar|addvar|incvar|decvar|getglobalvar|setglobalvar)::"
    r"|<status_current_variables\b|</status_current_variables>"
    r"|<StatusPlaceHolderImpl\b|<%[\s\S]*?%>)",
    re.IGNORECASE,
)
# 核心常驻 Markdown 文件内禁止保留 HTML 注释（防止测试注释或隐藏标记进入 Frozen Prefix）
_HTML_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
# 禁止作为活跃演员世界书的 MVU 变量规则/初始化/变量列表特征
_MVU_FORBIDDEN_WORLDBOOK_NAME_RE = re.compile(
    r"(\[initvar\]|\[mvu_update\]|变量初始化|变量更新规则|变量列表|变量输出格式)",
    re.IGNORECASE,
)
# 单汉字关键词判定（用于过滤 FTS5 过泛误召回的单字词，如“静”）
_SINGLE_CJK_CHAR_RE = re.compile(r"^[\u4e00-\u9fff]$")
# 禁止写入 trigger_config.keywords 的系统元词
_FORBIDDEN_TRIGGER_META_KEYWORDS: frozenset[str] = frozenset(
    {"心声", "好感度", "压力值", "状态栏", "系统提示", "director_note", "current_state"}
)
# 易击穿导演冷却间隔的高频日常水词（建议改由 state_watch_fields 与 min_turns/max_turns 驱动）
_HIGH_FREQ_DAILY_TRIGGER_WORDS: frozenset[str] = frozenset(
    {
        "热水",
        "做饭",
        "吃饭",
        "喝水",
        "睡觉",
        "休息",
        "明天",
        "今天",
        "昨天",
        "出门",
        "回家",
        "过去",
        "手机",
        "电话",
        "药",
        "退烧",
        "退烧药",
        "烧水",
        "买菜",
        "洗漱",
        "起床",
        "安排",
    }
)
# 前台世界书禁止出现的幕后系统元词
_MAIN_WB_SYSTEM_META_RE = re.compile(
    r"(本条仅导演可读|仅导演可见|State\s*字段|visible_to_main|STATE_SHIFT|unlock_worldbook)",
    re.IGNORECASE,
)
# 导演世界书未归入导演备注分段前的散落元信息检测
_BACK_WB_DIRECTOR_META_HINT_RE = re.compile(
    r"(本条仅导演可读|仅导演可见|State\s*字段|解封条件\s*[：:]|状态联动\s*[：:])",
    re.IGNORECASE,
)
# read_raw_source 允许查阅的原卡分区白名单
_ALLOWED_RAW_SOURCE_SECTIONS: frozenset[str] = frozenset(
    {
        "fields",
        "depth_prompt",
        "mvu_state_specs",
        "event_controllers",
        "disabled_worldbook_entries",
        "greetings",
        "stripped_artifacts",
        "extra_fields",
    }
)
# 跨文件 State 字段引用审计的常见状态键后缀与系统标识符白名单
_STATE_KEY_SUFFIX_RE = re.compile(
    r"_(?:stage|stance|level|score|value|state|pressure|proximity|note|mood|affect|"
    r"health|trust|affinity|count|flag|status|points|meter|gauge|progress|phase|ratio)$"
)
_BACKTICK_SNAKE_REF_RE = re.compile(r"`([a-z][a-z0-9_]{2,})`(?!\s*\()(?:\s*(>=|<=|==|>|<|=))?")
_SYSTEM_IDENTIFIER_ALLOWLIST: frozenset[str] = frozenset(
    {
        "first_person",
        "third_person_limited",
        "third_person_ensemble",
        "second_person",
        "viewpoint_character_id",
        "player_reference",
        "allow_player_control",
        "allow_npc_inner_thoughts",
        "unlock_worldbook",
        "read_file",
        "list_dir",
        "read_skill",
        "search_docs",
        "visible_to_main",
        "max_delta_per_turn",
        "update_rule",
        "owner_id",
        "last_turn_index",
        "last_patches",
        "director_note",
        "current_state",
        "world_recall",
        "user_input",
        "initial_greeting",
        "state_config",
        "trigger_config",
        "heartbeat_config",
        "dream_config",
        "min_turns",
        "max_turns",
        "min_idle_min",
        "max_idle_min",
        "max_unread",
        "quiet_start",
        "quiet_end",
        "allow_image",
        "cron_expr",
        "source_type",
        "ai_supplemented",
        "merged_delete",
        "keep_back_only",
        "unlock_to_main",
        "discard_garbage",
        "state_shift",
        "review_status",
        "selected_index",
        "raw_text",
        "cleaned_text",
        "strip_notes",
    }
)
# 导演规则中解封目标 .md 文件名匹配
_UNLOCK_CALL_MD_RE = re.compile(r"unlock_worldbook\s*\(\s*['\"`]?([^'\"`)\n]+\.md)['\"`]?\s*\)", re.IGNORECASE)
_UNLOCK_LINE_MD_RE = re.compile(r"`([^`\n]+\.md)`")
# State update_rule 中的枚举取值列表解析（如 "取值：A / B / C"）
_ENUM_RULE_RE = re.compile(r"(?:取值|可选值|枚举值|状态值|档位)[：:]\s*([^\n。；;]+)")
# 前台 player.identity 高危幕后剧透词
_PLAYER_IDENTITY_SPOILER_RE = re.compile(
    r"(魂穿|穿越者|穿越而来|前世|遇害|被害人|真凶|连环杀手|幕后黑手|隐藏结局)"
)
# 前台文件第四面墙剧透词（排除高原/平原/还原/原主义等无关常规词）
_MAIN_FOURTH_WALL_SPOILER_RE = re.compile(r"(?<![还平高草荒雪中北南东西])原主(?![义题角要因料理权])")
# 导演误把暗线小剧场放进 VIBE/note 或误写直接改 State 的模式
_VIBE_SPOILER_MISUSE_RE = re.compile(r"(?:机密档案|小剧场|暗线|凶手视角).{0,24}(?:随\s*`?VIBE`?|用\s*`?VIBE`?|通过\s*`?VIBE`?|由你输出)")
_DIRECTOR_STATE_MUTATE_RE = re.compile(r"(?:须|需|请|应)?(?:同步|直接)?(?:更新|修改)\s*`?State`?")
_PROHIBITION_PREFIX_RE = re.compile(r"(严禁|禁止|不得|不许|不能|切勿|不要|不改|不碰|绝不|无权|不直接|无需|无须)")
_TRAILING_NEGATION_RE = re.compile(r"(?:不|勿|免|无需|无须)\s*$")
_CLAUSE_SPLIT_RE = re.compile(r"[，。；;：:！!？?\n]")
# 压短前台演员篇幅的高风险措辞（易引发多轮输出塌缩变短）
_MAIN_SHORT_PROSE_RE = re.compile(
    r"(宁短不拖|越短越好|尽量简短|保持简短|简短回复|字数越少越好|点到为止|惜字如金|精简回复)"
)
# 导演规则过度消极 PASS / 过度依赖玩家上帝视角的高风险措辞
_DIRECTOR_PASSIVE_LOCK_RE = re.compile(
    r"(能不出手就不出手|绝大多数轮次.{0,8}PASS|玩家在做.{0,10}小事.{0,8}PASS|"
    r"默认.{0,4}PASS|非必要不.{0,4}(?:出手|介入)|"
    r"玩家不主动.{0,12}(?:不许|不要|绝不|禁止).{0,8}推)"
)
# 玩家贴身可感知的基础状态字段特征（仅用于非阻断建议：提醒评估是否应对玩家可见）
_PLAYER_TANGIBLE_STATE_RE = re.compile(
    r"(?:money|cash|gold|coin|balance|wealth|fund|salary|debt|employment|job|work|occupation|"
    r"shell_state|body|health|hp|stamina|energy|hunger|fatigue|injury|sanity|mp|realm|cultivation|"
    r"现金|余额|金钱|资金|存款|灵石|金币|银两|欠款|债务|生计|职业|工作|收入|躯壳|体能|体力|健康|伤势|饥饿|疲劳|精力|境界)",
    re.IGNORECASE,
)
_PLAYER_SECRET_STATE_EXCLUSION_RE = re.compile(
    r"(?:secret|hidden|darkline|killer|case|suspicion|trust|affinity|favor|stage|arc|ending|flag|threat|"
    r"秘密|暗线|幕后|凶手|悬案|阶段|结局|好感|信任|怀疑|警觉|威胁)",
    re.IGNORECASE,
)


def _has_clause_prohibition_prefix(line: str, match_start: int) -> bool:
    """仅检查当前分句内命中位置之前是否存在否定/禁止前缀，避免前半句禁令误豁免后半句反模式。"""
    prefix = line[:match_start]
    if not prefix:
        return False
    clause_prefix = _CLAUSE_SPLIT_RE.split(prefix)[-1]
    return bool(
        _PROHIBITION_PREFIX_RE.search(clause_prefix)
        or _TRAILING_NEGATION_RE.search(clause_prefix)
    )


def _extract_enum_options_from_rule(rule: str) -> list[str]:
    """从 State 字段的 update_rule 中提取显式枚举取值列表（至少 2 项才视为枚举）。"""
    match = _ENUM_RULE_RE.search(rule or "")
    if not match:
        return []
    raw_segment = match.group(1).strip()
    if not raw_segment:
        return []
    if "/" in raw_segment:
        parts = raw_segment.split("/")
    elif "|" in raw_segment:
        parts = raw_segment.split("|")
    elif "、" in raw_segment:
        parts = raw_segment.split("、")
    else:
        return []
    cleaned: list[str] = []
    for part in parts:
        token = part.strip().strip("「」『』\"'‘’`")
        if not token or len(token) > 28 or "，" in token or "," in token:
            return []
        cleaned.append(token)
    return cleaned if 2 <= len(cleaned) <= 12 else []


def extract_protected_ending_titles(raw_source: dict[str, Any] | None) -> list[str]:
    """从原卡 raw_source.event_controllers 中提取条件解锁的隐藏剧情/结局词条标题列表。"""
    if not isinstance(raw_source, dict):
        return []
    controllers = raw_source.get("event_controllers")
    if not isinstance(controllers, list):
        return []
    titles: list[str] = []
    seen: set[str] = set()
    for ctrl in controllers:
        if not isinstance(ctrl, dict):
            continue
        refs = ctrl.get("referenced_entries")
        if not isinstance(refs, list):
            continue
        for ref in refs:
            cleaned = str(ref or "").strip()
            if len(cleaned) >= 2 and cleaned not in seen:
                seen.add(cleaned)
                titles.append(cleaned)
    return titles


# 世界书导演专属备注剥离正则（解封发布至 MainAgentWorkSpace/Worldbook/ 时自动清除幕后元信息）
_DIRECTOR_ONLY_COMMENT_BLOCK_RE = re.compile(
    r"<!--\s*director-only\s*-->[\s\S]*?<!--\s*/director-only\s*-->",
    re.IGNORECASE,
)
_DIRECTOR_HEADING_RE = re.compile(
    r"^(#{2,3})\s*(?:导演备注|幕后约束|状态联动|解封约束|仅导演可读|导演约束|导演提示)\b.*$"
)
_DIRECTOR_META_LINE_RE = re.compile(
    r"^\s*(?:[-*]\s*)?(?:约束\s*[：:]\s*本条仅导演可读|本条仅导演可读|状态联动\s*[：:]|解封条件\s*[：:]|导演约束\s*[：:]).*$"
)


def strip_director_only_sections(body: str) -> str:
    """确定性剥离世界书正文中仅供导演阅读的备注段落与系统元信息行。"""
    cleaned = _DIRECTOR_ONLY_COMMENT_BLOCK_RE.sub("", body or "")
    out_lines: list[str] = []
    skipping_level: int | None = None
    for line in cleaned.splitlines():
        heading_match = re.match(r"^(#{1,6})\s+", line)
        if skipping_level is not None:
            if heading_match and len(heading_match.group(1)) <= skipping_level:
                skipping_level = None
            else:
                continue
        dir_match = _DIRECTOR_HEADING_RE.match(line.strip())
        if dir_match:
            skipping_level = len(dir_match.group(1))
            continue
        if _DIRECTOR_META_LINE_RE.match(line):
            continue
        out_lines.append(line)
    # 折叠连续多余空行
    text = "\n".join(out_lines)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def sanitize_main_worldbook_markdown(markdown: str, fallback_slug: str) -> tuple[str, list[str]]:
    """清洗拟解封/写入 MainAgentWorkSpace/Worldbook/ 的世界书 Markdown。

    仅保留 Traveler FTS5 真实使用的 title 与 keywords（移除 ST 冗余的 constant/order/position/depth/role/source_id），
    自动剥离 `<!-- director-only -->` 与 `## 导演备注 / 幕后约束 / 状态联动 / 解封约束` 等幕后元段，
    并自动剔除极易引起中文 FTS5 误召回的单汉字关键词。返回 (净化后 Markdown, 被过滤单字关键词列表)。
    """
    title, kw_csv, body = _extract_markdown_fts_meta(markdown or "", fallback_slug)
    raw_keywords = [k.strip() for k in kw_csv.split(",") if k.strip()] if kw_csv else []

    cleaned_keywords: list[str] = []
    dropped_single_cjk: list[str] = []
    seen: set[str] = set()
    for kw in raw_keywords:
        if _SINGLE_CJK_CHAR_RE.match(kw):
            if kw not in dropped_single_cjk:
                dropped_single_cjk.append(kw)
            continue
        if kw not in seen:
            seen.add(kw)
            cleaned_keywords.append(kw)

    fm = {
        "title": title or fallback_slug,
        "keywords": cleaned_keywords,
    }
    fm_yaml = yaml.safe_dump(
        fm,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
    ).strip()
    clean_body = strip_director_only_sections(body or "")
    return f"---\n{fm_yaml}\n---\n\n{clean_body}\n", dropped_single_cjk


class DraftValidationError(ValueError):
    """草稿路径不合法、Schema/YAML 校验失败或参数非法时抛出。"""


class DraftLockedError(PermissionError):
    """试图修改或删除处于锁定保护（is_locked=True）的草稿文件时抛出。"""


def validate_draft_rel_path(rel_path: str) -> str:
    """校验并规范化虚拟草稿相对路径，仅允许受控白名单区域，阻断穿越、.git 与 Skills/。"""
    try:
        parts = CardVFS._parse_and_sanitize_rel_path(rel_path, allow_empty=False)
    except VFSPathViolationError as exc:
        raise DraftValidationError(str(exc)) from exc

    # 禁止任意层级触及 Skills 目录
    if any(seg.lower() == "skills" for seg in parts):
        raise DraftValidationError("构建师草稿区禁止写入或操作 Skills/ 目录")

    first_lower = parts[0].lower()

    # 1. card.yaml
    if first_lower == "card.yaml":
        if len(parts) != 1:
            raise DraftValidationError("非法的 card.yaml 路径")
        return "card.yaml"

    # 2. State/schema.json 或 State/current.json
    if first_lower == "state":
        if len(parts) != 2:
            raise DraftValidationError("State/ 目录下仅允许 schema.json 与 current.json")
        second_lower = parts[1].lower()
        if second_lower == "schema.json":
            return "State/schema.json"
        if second_lower == "current.json":
            return "State/current.json"
        raise DraftValidationError(
            f"State/ 目录下不支持文件 {parts[1]!r}，仅允许 State/schema.json 与 State/current.json"
        )

    # 3. MainAgentWorkSpace/... 与 BackAgentWorkSpace/...（严格校验根目录标准文件与受控子目录白名单）
    if first_lower in ("mainagentworkspace", "backagentworkspace"):
        if len(parts) < 2:
            raise DraftValidationError(f"{parts[0]}/ 下必须指定具体文件路径")
        is_main = first_lower == "mainagentworkspace"
        canonical_root = "MainAgentWorkSpace" if is_main else "BackAgentWorkSpace"

        # 3a. 工作区根目录单文件：只允许引擎实际加载的标准核心文件，彻底拦截 DIRECTOR.md 等孤儿文件
        if len(parts) == 2:
            allowed_map = _MAIN_ROOT_ALLOWED_FILES if is_main else _BACK_ROOT_ALLOWED_FILES
            canonical_file = allowed_map.get(parts[1].lower())
            if canonical_file is None:
                allowed_list = ", ".join(allowed_map.values())
                raise DraftValidationError(
                    f"不允许在 {canonical_root}/ 根目录创建非标准文件 {parts[1]!r}（引擎不会自动加载该文件）；"
                    f"{canonical_root}/ 根目录仅允许: {allowed_list}；"
                    "若需扩展设定请放入 Worldbook/*.md。"
                )
            return f"{canonical_root}/{canonical_file}"

        # 3b. 受控子目录：仅允许 Worldbook/*.md 与 Memories/MEMORY.md、Memories/daily/*.md
        subdir_lower = parts[1].lower()
        if subdir_lower == "worldbook":
            if len(parts) != 3 or not parts[2].lower().endswith(".md"):
                raise DraftValidationError(
                    f"{canonical_root}/Worldbook/ 下仅允许一级 .md 词条文件，收到: {rel_path!r}"
                )
            return f"{canonical_root}/Worldbook/{parts[2]}"

        if subdir_lower == "memories":
            if len(parts) == 3 and parts[2].lower() == "memory.md":
                return f"{canonical_root}/Memories/MEMORY.md"
            if (
                len(parts) == 4
                and parts[2].lower() == "daily"
                and parts[3].lower().endswith(".md")
            ):
                return f"{canonical_root}/Memories/daily/{parts[3]}"
            raise DraftValidationError(
                f"{canonical_root}/Memories/ 仅允许 MEMORY.md 与 daily/*.md，收到: {rel_path!r}"
            )

        raise DraftValidationError(
            f"{canonical_root}/ 下仅允许标准根目录核心文件、Worldbook/*.md 或 Memories/，收到: {rel_path!r}"
        )

    raise DraftValidationError(
        f"不允许的草稿路径 {rel_path!r}；仅允许 card.yaml、State/schema.json、State/current.json、"
        "MainAgentWorkSpace/... 或 BackAgentWorkSpace/..."
    )


def _validate_state_current_against_schema(
    current: StateCurrent,
    schema: StateSchema,
) -> None:
    """校验 State/current.json 的键值与 State/schema.json 字段定义、完整性、类型及区间一致。"""
    field_map = schema.field_map()
    unknown_keys = [k for k in current.values.keys() if k not in field_map]
    if unknown_keys:
        raise DraftValidationError(
            f"State/current.json 包含未在 State/schema.json 中定义的字段: {', '.join(unknown_keys)}"
        )

    missing_keys = [k for k in field_map.keys() if k not in current.values]
    if missing_keys:
        raise DraftValidationError(
            f"State/current.json 的 values 缺少以下在 State/schema.json 中声明的字段初值: {', '.join(missing_keys)}"
        )

    for key, val in current.values.items():
        field_def = field_map[key]
        if field_def.type in ("gauge", "number"):
            if not is_finite_number(val):
                raise DraftValidationError(
                    f"State/current.json 字段 {key!r} (type={field_def.type}) 的值必须为有限数值，收到: {val!r}"
                )
            if field_def.min is not None and float(val) < float(field_def.min):
                raise DraftValidationError(
                    f"State/current.json 字段 {key!r} 的初值 ({val}) 小于 schema.min ({field_def.min})"
                )
            if field_def.max is not None and float(val) > float(field_def.max):
                raise DraftValidationError(
                    f"State/current.json 字段 {key!r} 的初值 ({val}) 大于 schema.max ({field_def.max})"
                )
        elif field_def.type == "text":
            if not isinstance(val, str):
                raise DraftValidationError(
                    f"State/current.json 字段 {key!r} (type=text) 的值必须为字符串，收到: {type(val).__name__}"
                )
        elif field_def.type == "tags":
            if not isinstance(val, list) or not all(isinstance(x, str) for x in val):
                raise DraftValidationError(
                    f"State/current.json 字段 {key!r} (type=tags) 的值必须为字符串数组"
                )


def _validate_card_yaml_content(content: str) -> dict[str, Any]:
    """校验 card.yaml 的 YAML 语法及可选嵌套配置子块（trigger/heartbeat/dream/state）。"""
    try:
        parsed = yaml.safe_load(content)
    except yaml.YAMLError as exc:
        raise DraftValidationError(f"card.yaml YAML 语法解析失败: {exc}") from exc

    if not isinstance(parsed, dict):
        raise DraftValidationError("card.yaml 顶层必须为 YAML 映射对象（键值对）")

    if "narrative_mode" in parsed:
        raise DraftValidationError("card.yaml 顶层 narrative_mode 已移除，请改用 narrative.mode")

    if parsed.get("player_brief") is not None:
        raw_brief = parsed["player_brief"]
        if not isinstance(raw_brief, str):
            raise DraftValidationError("card.yaml player_brief 必须是 Markdown/纯文本字符串或 null")
        if len(raw_brief.strip()) > 3000:
            raise DraftValidationError("card.yaml player_brief 超过 3000 字上限，请保持精炼面向玩家阅读")
        if _BARE_PLACEHOLDER_RE.search(raw_brief) or _ST_MACRO_OR_EJS_RE.search(raw_brief):
            raise DraftValidationError(
                "card.yaml 的 player_brief 中残留未净化的 {{user}}/{{char}} 占位符或 ST 宏标签，请先净化后再写入。"
            )
        if _HTML_COMMENT_RE.search(raw_brief):
            raise DraftValidationError("card.yaml 的 player_brief 严禁包含 HTML 注释（<!-- ... -->）")

    if parsed.get("initial_greeting") is not None and not isinstance(parsed["initial_greeting"], str):
        raise DraftValidationError("card.yaml initial_greeting 必须是文本或 null")
    if isinstance(parsed.get("initial_greeting"), str) and parsed["initial_greeting"].strip():
        g_text = parsed["initial_greeting"]
        if _BARE_PLACEHOLDER_RE.search(g_text) or _ST_MACRO_OR_EJS_RE.search(g_text):
            raise DraftValidationError(
                "card.yaml 的 initial_greeting 中残留未净化的 {{user}}/{{char}} 或 <user>/<char> 占位符或 ST 宏标签，请先净化后再写入。"
            )

    if parsed.get("greetings") is not None:
        raw_greetings = parsed["greetings"]
        if not isinstance(raw_greetings, list):
            raise DraftValidationError("card.yaml greetings 必须是开场白列表")
        for g_idx, item in enumerate(raw_greetings):
            if not isinstance(item, dict):
                raise DraftValidationError(f"card.yaml greetings[{g_idx}] 必须是对象")
            g_content = item.get("content")
            if not isinstance(g_content, str) or not g_content.strip():
                raise DraftValidationError(f"card.yaml greetings[{g_idx}].content 必须为非空文本")
            if _BARE_PLACEHOLDER_RE.search(g_content) or _ST_MACRO_OR_EJS_RE.search(g_content):
                raise DraftValidationError(
                    f"card.yaml greetings[{g_idx}].content 残留未净化的占位符或 ST 宏，请先净化。"
                )
            if item.get("state_overrides") is not None and not isinstance(item["state_overrides"], dict):
                raise DraftValidationError(f"card.yaml greetings[{g_idx}].state_overrides 必须是对象")

    if parsed.get("selected_greeting_index") is not None:
        sel_idx = parsed["selected_greeting_index"]
        if not isinstance(sel_idx, int) or isinstance(sel_idx, bool) or sel_idx < 0:
            raise DraftValidationError("card.yaml selected_greeting_index 必须是非负整数")

    try:
        contract = role_fields(parsed)["role_contract"]
    except ValueError as exc:
        raise DraftValidationError(f"card.yaml 角色契约无效：{exc}") from exc
    card_name_str = contract.focus.name if contract.focus else ""

    if parsed.get("trigger_config") is not None:
        if not isinstance(parsed["trigger_config"], dict):
            raise DraftValidationError("card.yaml 中的 trigger_config 必须为对象")
        unknown_trig = sorted(set(parsed["trigger_config"].keys()) - _ALLOWED_TRIGGER_CONFIG_KEYS)
        if unknown_trig:
            raise DraftValidationError(
                f"card.yaml trigger_config 包含不支持的字段 {unknown_trig}（会被运行时丢弃）；"
                "仅允许字段: mode ('fixed'|'random'), min_turns (int>=1), max_turns (int>=1), "
                "pacing_style ('slice_of_life'|'slow_burn'|'balanced'|'fast_paced'), "
                "min_event_cooldown (int 0..20), keywords (强边界关键词列表), regexes (安全正则列表), "
                "state_watch_fields (状态变化触发字段列表), watch_rules (状态阈值规则列表)"
            )
        try:
            trig = TriggerConfig.model_validate(parsed["trigger_config"])
        except ValidationError as exc:
            raise DraftValidationError(f"card.yaml trigger_config 校验失败: {exc}") from exc

        # 拦截将主角自身姓名或系统元词塞入导演触发词，防止每轮呼唤主角即无意义高频唤醒 BackAgent
        bad_trig_kws: list[str] = []
        name_candidates: set[str] = set(contract.focus.aliases if contract and contract.focus else ())
        if len(card_name_str) >= 2:
            name_candidates.add(card_name_str)
            # 4 字日系/复合姓名（如“荒须朱音”）同时防其后两字常称（“朱音”）触发每轮唤醒
            if len(card_name_str) == 4 and all("\u4e00" <= ch <= "\u9fff" for ch in card_name_str):
                name_candidates.add(card_name_str[2:])
        for kw in trig.keywords:
            cleaned_kw = kw.strip()
            if not cleaned_kw:
                continue
            if cleaned_kw in name_candidates or cleaned_kw.lower() in _FORBIDDEN_TRIGGER_META_KEYWORDS:
                bad_trig_kws.append(cleaned_kw)
        if bad_trig_kws:
            raise DraftValidationError(
                f"card.yaml trigger_config.keywords 包含主角自身姓名或系统元词 {bad_trig_kws}，"
                "会导致玩家每轮呼唤主角就强行触发幕后导演；请移除这些词，只保留配角姓名与关键暗线/伏笔词。"
            )
        for idx, pat in enumerate(trig.regexes):
            if not pat:
                continue
            if len(pat) > MAX_TRIGGER_REGEX_LENGTH:
                raise DraftValidationError(
                    f"card.yaml trigger_config.regexes[{idx}] 超过长度上限 {MAX_TRIGGER_REGEX_LENGTH}"
                )
            safe, reason = is_safe_trigger_regex(pat)
            if not safe:
                raise DraftValidationError(
                    f"card.yaml trigger_config.regexes[{idx}] 未通过安全检查: {reason}"
                )
            try:
                re.compile(pat)
            except re.error as exc:
                raise DraftValidationError(
                    f"card.yaml trigger_config.regexes[{idx}] 正则编译失败: {exc}"
                ) from exc

    if parsed.get("heartbeat_config") is not None:
        if not isinstance(parsed["heartbeat_config"], dict):
            raise DraftValidationError("card.yaml 中的 heartbeat_config 必须为对象")
        unknown_hb = sorted(set(parsed["heartbeat_config"].keys()) - _ALLOWED_HEARTBEAT_CONFIG_KEYS)
        if unknown_hb:
            raise DraftValidationError(
                f"card.yaml heartbeat_config 包含不支持的字段 {unknown_hb}；"
                "仅允许字段: enabled (bool), min_idle_min (int>=1, 最小空闲分钟), "
                "max_idle_min (int>=1, 最大空闲分钟), quiet_start ('HH:MM'), quiet_end ('HH:MM'), "
                "max_unread (int>=1), allow_image (bool)"
            )
        try:
            HeartbeatConfig.model_validate(parsed["heartbeat_config"])
        except ValidationError as exc:
            raise DraftValidationError(f"card.yaml heartbeat_config 校验失败: {exc}") from exc

    if parsed.get("dream_config") is not None:
        if not isinstance(parsed["dream_config"], dict):
            raise DraftValidationError("card.yaml 中的 dream_config 必须为对象")
        unknown_dream = sorted(set(parsed["dream_config"].keys()) - _ALLOWED_DREAM_CONFIG_KEYS)
        if unknown_dream:
            raise DraftValidationError(
                f"card.yaml dream_config 包含不支持的字段 {unknown_dream}；"
                "仅允许字段: enabled (bool), cron_expr (标准5段Cron字符串或null)"
            )
        try:
            DreamConfig.model_validate(parsed["dream_config"])
        except ValidationError as exc:
            raise DraftValidationError(f"card.yaml dream_config 校验失败: {exc}") from exc

    if parsed.get("state_config") is not None:
        if not isinstance(parsed["state_config"], dict):
            raise DraftValidationError("card.yaml 中的 state_config 必须为对象")
        unknown_state = sorted(set(parsed["state_config"].keys()) - _ALLOWED_STATE_CONFIG_KEYS)
        if unknown_state:
            raise DraftValidationError(
                f"card.yaml state_config 包含不支持的字段 {unknown_state}；"
                "仅允许字段: enabled (bool)"
            )
        try:
            StateConfig.model_validate(parsed["state_config"])
        except ValidationError as exc:
            raise DraftValidationError(f"card.yaml state_config 校验失败: {exc}") from exc

    if parsed.get("player_assist_config") is not None:
        if not isinstance(parsed["player_assist_config"], dict):
            raise DraftValidationError("card.yaml 中的 player_assist_config 必须为对象")
        unknown_pa = sorted(
            set(parsed["player_assist_config"].keys()) - _ALLOWED_PLAYER_ASSIST_CONFIG_KEYS
        )
        if unknown_pa:
            raise DraftValidationError(
                f"card.yaml player_assist_config 包含不支持的字段 {unknown_pa}；"
                "仅允许字段: enabled (bool), recent_turns_window (int 2..20), "
                "length_preset (short|medium|long|custom), min_chars (20..1500), "
                "max_chars (40..2000), style_hint (str), follow_player_length (bool)"
            )
        try:
            PlayerAssistConfig.model_validate(parsed["player_assist_config"])
        except ValidationError as exc:
            raise DraftValidationError(
                f"card.yaml player_assist_config 校验失败: {exc}"
            ) from exc

    if parsed.get("image_gen_config") is not None:
        if not isinstance(parsed["image_gen_config"], dict):
            raise DraftValidationError("card.yaml 中的 image_gen_config 必须为对象")
        unknown_img = sorted(
            set(parsed["image_gen_config"].keys()) - _ALLOWED_IMAGE_GEN_CONFIG_KEYS
        )
        if unknown_img:
            raise DraftValidationError(
                f"card.yaml image_gen_config 包含不支持的字段 {unknown_img}；"
                "仅允许字段: mode (off|auto|every_turn), style_prompt (str), "
                "preferred_tool (str|null), cooldown_turns (int 0..50|null), enforce_fallback (bool), "
                "reference_image_source (none|avatar|media|url), reference_media_id (str|null), "
                "reference_image_url (str), reference_image_param (str|null), reference_strength (float 0..100|null)"
            )
        try:
            validated_img = ImageGenConfig.model_validate(parsed["image_gen_config"])
        except ValidationError as exc:
            raise DraftValidationError(
                f"card.yaml image_gen_config 校验失败: {exc}"
            ) from exc
        if validated_img.reference_image_url:
            try:
                validate_reference_image_url_static(validated_img.reference_image_url)
            except (ValueError, PermissionError) as exc:
                raise DraftValidationError(
                    f"card.yaml image_gen_config.reference_image_url 非法: {exc}"
                ) from exc

    return parsed


async def greeting_fields_from_yaml(repo: Repository, session_id: str, text: str) -> dict[str, Any]:
    """YAML 编辑也更新开场白选择器；保留原始 ST 文本，不用旧选项覆盖人工编辑。"""
    meta = yaml.safe_load(text)
    session = await repo.get_active_architect_session()
    if not session or session.id != session_id:
        raise DraftValidationError("草稿会话已变更")
    if "initial_greeting" not in meta:
        previous = await repo.get_architect_draft_file(session_id, 'card.yaml')
        # 新导入的 ST 候选尚未同步进 YAML 时保留；从已有 YAML 删除键则是明确清空。
        if not previous or 'initial_greeting' not in (yaml.safe_load(previous.draft_content) or {}):
            return {}
    value = (meta.get('initial_greeting') or '').strip() or None
    if value == session.selected_greeting:
        return {}
    items = list(session.greetings)
    if value and not any(g.get("cleaned_text") == value for g in items):
        items.append({
            "index": len(items), "label": "卡片配置开场白", "raw_text": value,
            "cleaned_text": value, "was_cleaned": False, "strip_notes": [],
        })
    return {"selected_greeting": value, "greetings": items}


async def sync_draft_yaml(
    repo: Repository, session_id: str, *, selected: Any = ..., state_enabled: bool | None = None,
    player_name: Any = ..., greetings: Any = ..., selected_greeting_index: Any = ...,
    manual: bool = False,
) -> bool:
    """开场白面板/工具、玩家姓名与状态开关共用一个 YAML 更新，避免读旧版本相互覆盖。"""
    rec = await repo.get_architect_draft_file(session_id, "card.yaml")
    if rec is None or rec.is_deleted:
        return False
    meta = yaml.safe_load(rec.draft_content)
    if not isinstance(meta, dict):
        raise DraftValidationError("card.yaml 必须是对象")
    if selected is not ...:
        if selected:
            meta["initial_greeting"] = selected
        else:
            meta.pop("initial_greeting", None)
    if greetings is not ...:
        if greetings:
            meta["greetings"] = greetings
        else:
            meta.pop("greetings", None)
    if selected_greeting_index is not ...:
        if selected_greeting_index is not None:
            meta["selected_greeting_index"] = int(selected_greeting_index)
        else:
            meta.pop("selected_greeting_index", None)
    if player_name is not ...:
        cleaned_pn = str(player_name or "").strip()
        existing_player = dict(meta.get("player")) if isinstance(meta.get("player"), dict) else {"id": "player"}
        existing_player.setdefault("id", "player")
        existing_player["name"] = cleaned_pn or "用户"
        meta["player"] = existing_player
    if state_enabled is not None:
        meta["state_config"] = {**(meta.get("state_config") or {}), "enabled": state_enabled}
    if meta == yaml.safe_load(rec.draft_content):
        return False
    if rec.is_locked:
        raise DraftLockedError("card.yaml 已锁定，请先解锁")
    await repo.upsert_architect_draft_file(rec.model_copy(update={
        "draft_content": yaml.safe_dump(meta, allow_unicode=True, sort_keys=False),
        "source_type": "manual" if manual else rec.source_type,
        "review_status": "approved" if manual else "pending",
    }))
    return True


def retained_worldbook_copy(
    main: ArchitectDraftFileRecord, back: ArchitectDraftFileRecord | None, back_path: str,
) -> ArchitectDraftFileRecord:
    """先保留唯一副本；已有导演版可能包含未公开的内容，不能用公开版覆盖。"""
    if main.is_locked or (back and back.is_locked and back.is_deleted):
        raise DraftLockedError(f"词条 {back_path} 或其前台副本已锁定")
    if back is not None:
        return back.model_copy(update={"is_deleted": False})
    return main.model_copy(update={
        "rel_path": back_path, "base_content": None, "is_deleted": False,
        "source_type": "converted", "summary": "从前台收回，保留导演副本",
    })


def validate_draft_content(
    rel_path: str,
    content: str,
    *,
    existing_schema_content: str | None = None,
    protected_secret_titles: list[str] | None = None,
) -> None:
    """前置内容自检红线（构建师工具写入与用户 PUT 编辑共用）。

    1. 核心常驻文件（SOUL/IDENTITY/AGENTS/USER/MEMORY/HEARTBEAT.md）立即执行 VFS 威胁扫描、
       禁止裸露 {{user}}/{{char}} 占位符、ST 宏与 HTML 注释；
    2. 前台核心文件禁止泄露事件控制器独占封存的隐藏结局词条标题（防剧透红线）；
    3. MainAgentWorkSpace/Worldbook/*.md 禁止混入 MVU 垃圾词条、裸占位符或 ST 宏；
    4. State/schema.json 立即执行 StateSchema 校验与数值上下界/分组自洽校验；
    5. State/current.json 立即执行 StateCurrent 校验并与现有 schema 对齐；
    6. card.yaml 立即执行 YAML 语法、嵌套配置模型与触发词安全校验。
    """
    if not isinstance(content, str):
        raise DraftValidationError("文件内容必须是字符串")

    filename = rel_path.rsplit("/", 1)[-1]
    is_core_file = filename.upper() in CORE_SCANNED_FILENAMES_UPPER
    is_main_wb = rel_path.startswith(_MAIN_WORLDBOOK_PREFIX)

    if is_core_file:
        try:
            _scan_sensitive_content(content, filename)
        except VFSThreatDetectedError as exc:
            raise VFSThreatDetectedError(
                f"{exc}。请先净化改写或移除其中的注入话术、隐藏 HTML 注释、隐藏 DOM 或不可见控制符后再重新写入。"
            ) from exc

        if _HTML_COMMENT_RE.search(content):
            raise DraftValidationError(
                f"{rel_path} 包含 HTML 注释（<!-- ... -->）；核心常驻提示词文件严禁残留测试或隐藏注释，请移除后重试。"
            )

        if _BARE_PLACEHOLDER_RE.search(content):
            raise DraftValidationError(
                f"{rel_path} 包含未净化的模板占位符（{{{{user}}}} 或 {{{{char}}}}）；"
                "请改用自然称谓（如“玩家”“用户”“转学生”或具体角色姓名），若在规则中提及占位符概念请用中文表述“双花括号占位符”。"
            )

        if _ST_MACRO_OR_EJS_RE.search(content):
            raise DraftValidationError(
                f"{rel_path} 包含 SillyTavern 运行时宏或 EJS 脚本片段，请彻底剥离后重试。"
            )

        if rel_path in _MAIN_CORE_PATHS and protected_secret_titles:
            leaked = [t for t in protected_secret_titles if len(t) >= 2 and t in content]
            if leaked:
                raise DraftValidationError(
                    f"防剧透隔离拦截：{rel_path} 属于前台演员常驻文件，严禁提及由事件控制器独占封存的幕后隐藏结局/剧情词条标题 {leaked}；"
                    "请彻底移除相关描述（包括“在条件达成前不得表演”之类的反面提示），将其独占保留在 BackAgentWorkSpace。"
                )

        if filename.upper() in ("USER.MD", "MEMORY.MD") or rel_path in (
            "MainAgentWorkSpace/IDENTITY.md", "MainAgentWorkSpace/SOUL.md", "MainAgentWorkSpace/AGENTS.md",
        ):
            if issue := profile_error(content):
                raise DraftValidationError(f"{rel_path}: {issue}")

    if is_main_wb:
        slug_stem = filename[:-3] if filename.lower().endswith(".md") else filename
        if _MVU_FORBIDDEN_WORLDBOOK_NAME_RE.search(slug_stem):
            raise DraftValidationError(
                f"禁止将 MVU/变量初始化或更新规则词条写入演员世界书 {rel_path}；此类状态配置由 State/ 接管，请彻底删除。"
            )
        if _ST_MACRO_OR_EJS_RE.search(content):
            raise DraftValidationError(
                f"演员世界书 {rel_path} 包含 SillyTavern 变量宏或 EJS 脚本，请剥离或归类为垃圾词条。"
            )
        if _BARE_PLACEHOLDER_RE.search(content):
            raise DraftValidationError(
                f"演员世界书 {rel_path} 仍含未净化的 {{{{user}}}}/{{{{char}}}} 占位符，请替换为自然称谓（如“转学生”“玩家”）后再写入。"
            )

    if rel_path == "State/schema.json":
        try:
            raw_obj = json.loads(content)
        except json.JSONDecodeError as exc:
            raise DraftValidationError(f"State/schema.json JSON 语法错误: {exc}") from exc
        if not isinstance(raw_obj, dict):
            raise DraftValidationError("State/schema.json 顶层必须为 JSON 对象")

        unknown_root = sorted(set(raw_obj.keys()) - _ALLOWED_STATE_SCHEMA_ROOT_KEYS)
        if unknown_root:
            raise DraftValidationError(
                f"State/schema.json 顶层包含非标准字段 {unknown_root}（会被状态引擎静默忽略）；"
                "顶层仅允许: version (正整数，如 1), groups (分组数组), fields (字段数组)。"
            )
        if "version" in raw_obj and (
            not isinstance(raw_obj["version"], int)
            or isinstance(raw_obj["version"], bool)
            or raw_obj["version"] < 1
        ):
            raise DraftValidationError(
                f"State/schema.json 的 version 必须为正整数（如 1），收到: {raw_obj['version']!r}"
            )
        if "groups" in raw_obj:
            if not isinstance(raw_obj["groups"], list):
                raise DraftValidationError("State/schema.json 的 groups 必须为数组")
            for idx, grp_raw in enumerate(raw_obj["groups"]):
                if not isinstance(grp_raw, dict):
                    raise DraftValidationError(f"State/schema.json groups[{idx}] 必须为对象")
                unknown_grp = sorted(set(grp_raw.keys()) - _ALLOWED_STATE_GROUP_KEYS)
                if unknown_grp:
                    raise DraftValidationError(
                        f"State/schema.json groups[{idx}] 包含非标准字段 {unknown_grp}；仅允许: id, label"
                    )
        if "fields" in raw_obj:
            if not isinstance(raw_obj["fields"], list):
                raise DraftValidationError("State/schema.json 的 fields 必须为数组")
            for idx, fld_raw in enumerate(raw_obj["fields"]):
                if not isinstance(fld_raw, dict):
                    raise DraftValidationError(f"State/schema.json fields[{idx}] 必须为对象")
                unknown_fld = sorted(set(fld_raw.keys()) - _ALLOWED_STATE_FIELD_KEYS)
                if unknown_fld:
                    fld_hint = str(fld_raw.get("key") or f"fields[{idx}]")
                    raise DraftValidationError(
                        f"State/schema.json 字段 {fld_hint!r} 包含非标准字段 {unknown_fld}（会被状态引擎忽略）；"
                        "枚举可选值与字段说明请统一写入 update_rule；合法键仅限: "
                        "key, owner_id, label, type, group, default, min, max, max_delta_per_turn, pinned, hidden, visible_to_main, update_rule。"
                    )

        try:
            parsed_schema = StateSchema.model_validate(raw_obj)
        except ValidationError as exc:
            raise DraftValidationError(f"State/schema.json 结构校验失败: {exc}") from exc

        group_ids = {g.id for g in parsed_schema.groups}
        for fld in parsed_schema.fields:
            if fld.group and fld.group not in group_ids:
                raise DraftValidationError(
                    f"State/schema.json 字段 {fld.key!r} 引用了未在 groups 中声明的分组 {fld.group!r}"
                )
            if fld.type in ("gauge", "number") and is_finite_number(fld.default):
                if fld.min is not None and float(fld.default) < float(fld.min):
                    raise DraftValidationError(
                        f"State/schema.json 字段 {fld.key!r} 的 default ({fld.default}) 小于 min ({fld.min})"
                    )
                if fld.max is not None and float(fld.default) > float(fld.max):
                    raise DraftValidationError(
                        f"State/schema.json 字段 {fld.key!r} 的 default ({fld.default}) 大于 max ({fld.max})"
                    )
        return

    if rel_path == "State/current.json":
        try:
            raw_obj = json.loads(content)
        except json.JSONDecodeError as exc:
            raise DraftValidationError(f"State/current.json JSON 语法错误: {exc}") from exc
        if not isinstance(raw_obj, dict):
            raise DraftValidationError("State/current.json 顶层必须为 JSON 对象")

        if "values" not in raw_obj or not isinstance(raw_obj["values"], dict):
            raise DraftValidationError(
                'State/current.json 顶层必须包含 "values" 字典包裹全部状态键值'
                '（标准格式: {"values": {...}, "last_turn_index": 0, "last_patches": []}），'
                "严禁将状态字段直接扁平展开在顶层，否则会被状态引擎静默丢弃！"
            )
        unknown_cur_root = sorted(set(raw_obj.keys()) - _ALLOWED_STATE_CURRENT_ROOT_KEYS)
        if unknown_cur_root:
            raise DraftValidationError(
                f"State/current.json 顶层包含非标准字段 {unknown_cur_root}；"
                "顶层仅允许: values (字典), last_turn_index (非负整数), last_patches (数组)。"
            )

        try:
            parsed_current = StateCurrent.model_validate(raw_obj)
        except ValidationError as exc:
            raise DraftValidationError(f"State/current.json 结构校验失败: {exc}") from exc

        if existing_schema_content:
            try:
                schema_obj = StateSchema.model_validate(json.loads(existing_schema_content))
            except Exception:
                schema_obj = None
            if schema_obj is not None:
                _validate_state_current_against_schema(parsed_current, schema_obj)
        return

    if rel_path == "card.yaml":
        _validate_card_yaml_content(content)


def audit_draft_workspace(
    session: ArchitectSessionRecord,
    drafts: list[ArchitectDraftFileRecord],
) -> dict[str, list[str]]:
    """对当前草稿区执行全盘确定性合规审计，返回 {'errors': [...], 'warnings': [...]}。

    - errors（硬阻断，拒绝 commit 落盘）：孤儿路径、核心文件/演员世界书/开场白残留裸占位符或 ST 宏、
      演员侧泄露事件控制器隐藏结局名、演员世界书混入 MVU 垃圾、Schema/Current 冲突。
    - warnings（阶段 4 强提醒构建师修复，并随 commit 返回）：未归并删除的 constant=true 常驻词条、
      核心文件过长、隐藏词条缺少 FTS5 关键词、多角色卡缺 present_characters、推荐核心文件缺失等。
    """
    errors: list[str] = []
    warnings: list[str] = []

    active = [f for f in drafts if not f.is_deleted]
    by_path = {f.rel_path: f for f in active}
    protected_titles = extract_protected_ending_titles(session.raw_source)

    schema_rec = by_path.get("State/schema.json")
    schema_text = schema_rec.draft_content if schema_rec is not None else None

    for f in active:
        try:
            validate_draft_rel_path(f.rel_path)
        except DraftValidationError as exc:
            errors.append(f"路径不合规 {f.rel_path}: {exc}")
            continue

        try:
            validate_draft_content(
                f.rel_path,
                f.draft_content,
                existing_schema_content=(schema_text if f.rel_path == "State/current.json" else None),
                protected_secret_titles=protected_titles,
            )
        except (DraftValidationError, VFSThreatDetectedError) as exc:
            errors.append(f"内容不合规 {f.rel_path}: {exc}")

    # 检查默认开场白是否残留裸占位符或 ST 宏
    sel_g = (session.selected_greeting or "").strip()
    if sel_g:
        if _BARE_PLACEHOLDER_RE.search(sel_g) or _ST_MACRO_OR_EJS_RE.search(sel_g):
            errors.append("当前选中的默认开场白仍残留未净化的 {{user}}/{{char}} 或 ST 宏，请先通过 update_greetings 净化。")

    # 检查双侧世界书中的残留垃圾、未归并常驻词条与空关键词隐藏词条
    back_wbs = [f for f in active if f.rel_path.startswith(_BACK_WORLDBOOK_PREFIX)]
    main_wbs = [f for f in active if f.rel_path.startswith(_MAIN_WORLDBOOK_PREFIX)]
    main_wb_slugs = {f.rel_path[len(_MAIN_WORLDBOOK_PREFIX) :].lower() for f in main_wbs}

    for wb in back_wbs:
        slug_file = wb.rel_path[len(_BACK_WORLDBOOK_PREFIX) :]
        slug = slug_file[:-3] if slug_file.lower().endswith(".md") else slug_file
        if _MVU_FORBIDDEN_WORLDBOOK_NAME_RE.search(slug) or _ST_MACRO_OR_EJS_RE.search(wb.draft_content):
            warnings.append(
                f"BackAgentWorkSpace/Worldbook/{slug_file} 疑似残留 ST MVU 变量/宏垃圾词条，建议执行 discard_garbage 彻底删除。"
            )
        meta = extract_worldbook_frontmatter_info(wb.draft_content, slug)
        if meta["constant"]:
            warnings.append(
                f"BackAgentWorkSpace/Worldbook/{slug_file} 仍标记为 constant=true（Traveler 不支持常驻世界书）；"
                "若已并入核心文件请用 merged_delete 删除，否则请移除 constant 字段并补齐精准 keywords。"
            )
        if _BARE_PLACEHOLDER_RE.search(wb.draft_content):
            warnings.append(
                f"BackAgentWorkSpace/Worldbook/{slug_file} 正文仍含 {{{{user}}}}/{{{{char}}}} 占位符，建议净化为自然称谓。"
            )
        if slug_file.lower() not in main_wb_slugs and not meta["keywords"]:
            warnings.append(
                f"导演独占词条 BackAgentWorkSpace/Worldbook/{slug_file} 的 keywords 为空；"
                "若为后续需 STATE_SHIFT 解封至 Main 的隐藏剧情/结局，请预先补充主角名与核心场景关键词以确保解封后可被 FTS5 稳定召回。"
            )

    for wb in main_wbs:
        slug_file = wb.rel_path[len(_MAIN_WORLDBOOK_PREFIX) :]
        slug = slug_file[:-3] if slug_file.lower().endswith(".md") else slug_file
        meta = extract_worldbook_frontmatter_info(wb.draft_content, slug)
        if not meta["keywords"]:
            warnings.append(
                f"演员侧世界书 MainAgentWorkSpace/Worldbook/{slug_file} 的 keywords 为空，可能影响按需精确召回。"
            )
        single_cjk = [k for k in meta["keywords"] if _SINGLE_CJK_CHAR_RE.match(k)]
        if single_cjk:
            warnings.append(
                f"演员侧世界书 MainAgentWorkSpace/Worldbook/{slug_file} 含过泛单字关键词 {single_cjk}，易引发无关误召回，建议移除。"
            )

    # 核心文件完整性与篇幅合理性建议
    recommended_core = (
        "MainAgentWorkSpace/IDENTITY.md",
        "MainAgentWorkSpace/SOUL.md",
        "MainAgentWorkSpace/AGENTS.md",
        "MainAgentWorkSpace/USER.md",
        "BackAgentWorkSpace/IDENTITY.md",
        "BackAgentWorkSpace/SOUL.md",
        "BackAgentWorkSpace/AGENTS.md",
        "BackAgentWorkSpace/HEARTBEAT.md",
        "BackAgentWorkSpace/USER.md",
    )
    missing_core = [p for p in recommended_core if p not in by_path or not by_path[p].draft_content.strip()]
    if missing_core:
        errors.append(f"缺失或空白的标准核心文件：{', '.join(missing_core)}")
    for draft in drafts:
        if draft.rel_path in recommended_core and draft.base_content and (draft.is_deleted or not draft.draft_content.strip()):
            errors.append(f"不能删除或清空核心文件：{draft.rel_path}")

    yaml_rec = by_path.get("card.yaml")
    if yaml_rec is None:
        errors.append("缺少 card.yaml")
    else:
        try:
            meta = _validate_card_yaml_content(yaml_rec.draft_content)
            rule = by_path.get("MainAgentWorkSpace/AGENTS.md")
            fields = role_fields(meta, rules=rule.draft_content if rule else "")
            roles = fields["role_contract"]
            if roles:
                err = prose_error(sel_g or meta.get("initial_greeting") or "", roles, user_text='')
                if err:
                    errors.append(f"开场白：{err}")
                for path in recommended_core:
                    record = by_path.get(path)
                    if not record or path == 'MainAgentWorkSpace/AGENTS.md':
                        continue
                    raw = record.draft_content.strip()
                    if without_stale_rules(raw, roles.narrative.mode).strip() != raw.replace('\r\n', '\n'):
                        warnings.append(f'{path} 存在旧视角声明，运行时已忽略冲突行；受锁定保护的原文无需解锁或覆盖')
                profile = by_path.get("MainAgentWorkSpace/IDENTITY.md")
                if profile and roles.focus and roles.focus.name not in profile.draft_content:
                    errors.append(f"IDENTITY.md 未明确写入视角人物 {roles.focus.name}")
                for member in roles.cast:
                    if member.worldbook and _MAIN_WORLDBOOK_PREFIX + member.worldbook not in by_path:
                        errors.append(f"{member.name} 的 worldbook 未在前台找到：{member.worldbook}")
                for member in roles.hidden_cast:
                    if member.worldbook:
                        in_back_h = (_BACK_WORLDBOOK_PREFIX + member.worldbook) in by_path
                        in_main_h = (_MAIN_WORLDBOOK_PREFIX + member.worldbook) in by_path
                        if not in_back_h and not in_main_h:
                            errors.append(
                                f"幕后人物 {member.name} 的 worldbook 未在导演或前台世界书中找到：{member.worldbook}"
                            )
                schema = StateSchema.model_validate_json(schema_text or "{}")
                initial = by_path.get("State/current.json")
                validate_role_bindings(schema, roles, StateCurrent.model_validate_json(initial.draft_content) if initial else None)
        except ValueError as exc:
            errors.append(f"角色与叙事契约：{exc}")

    main_id = by_path.get("MainAgentWorkSpace/IDENTITY.md")
    if main_id and len(main_id.draft_content) > 3500:
        warnings.append(
            f"MainAgentWorkSpace/IDENTITY.md 篇幅偏长（{len(main_id.draft_content)} 字），"
            "建议保持主角档案精简，将配角档案、详细衣柜与细分地点拆分至 MainAgentWorkSpace/Worldbook/ 按需召回。"
        )
    main_soul = by_path.get("MainAgentWorkSpace/SOUL.md")
    if main_soul and len(main_soul.draft_content) > 6000:
        warnings.append(
            f"MainAgentWorkSpace/SOUL.md 篇幅偏长（{len(main_soul.draft_content)} 字），建议压缩与 AGENTS.md 重复的写作口径。"
        )

    # 状态模板 UI 分组、顶栏常驻（pinned）、单轮变动护栏（max_delta_per_turn）与多角色在场人物审计
    if schema_text:
        try:
            parsed_schema = StateSchema.model_validate(json.loads(schema_text))
            if parsed_schema.fields:
                if not parsed_schema.groups:
                    warnings.append(
                        "State/schema.json 未定义任何 groups UI 分组，建议按语义（如时空场景、核心关系、角色状态）"
                        "定义 groups 并为各字段关联 group，以提升状态面板可读性。"
                    )
                visible_fields = [fld for fld in parsed_schema.fields if not fld.hidden]
                if visible_fields and not any(fld.pinned for fld in visible_fields):
                    warnings.append(
                        "State/schema.json 存在公开状态字段但没有任何字段设置 pinned=true，聊天顶栏状态条将为空白；"
                        "建议将 2~4 个最核心公开字段（如地点、时间、核心数值量表）设为 pinned=true。"
                    )
                missing_delta_keys = [
                    fld.key
                    for fld in parsed_schema.fields
                    if fld.type == "gauge" and fld.max_delta_per_turn is None
                ]
                if missing_delta_keys:
                    warnings.append(
                        f"State/schema.json 以下进度条量表（gauge）字段未设置 max_delta_per_turn：{', '.join(missing_delta_keys)}；"
                        "这将导致关系/情绪等有界量表失去单轮变动幅度的硬截断保护，请按 update_rule 补齐合理的正数 max_delta_per_turn（金钱/余额等开放式 number 资源字段无需设置）。"
                    )
            if len(main_wbs) >= 1:
                field_keys = {fld.key for fld in parsed_schema.fields}
                if "present_characters" not in field_keys and not any(
                    "present" in k.lower() or "character" in k.lower() for k in field_keys
                ):
                    warnings.append(
                        "检测到多角色/扩展世界书卡，但 State/schema.json 缺少 present_characters（当前在场人物）字段，"
                        "建议补充以激活在场人物世界书锚点补召回。"
                    )
        except Exception:
            pass

    # --- 增强确定性跨文件交叉审计（防剧透、防幽灵字段、防枚举漂移、防机制错位） ---
    parsed_schema_obj: StateSchema | None = None
    parsed_current_obj: StateCurrent | None = None
    if schema_text:
        try:
            parsed_schema_obj = StateSchema.model_validate(json.loads(schema_text))
        except Exception:
            parsed_schema_obj = None
    current_rec = by_path.get("State/current.json")
    if current_rec is not None and parsed_schema_obj is not None:
        try:
            parsed_current_obj = StateCurrent.model_validate(json.loads(current_rec.draft_content))
        except Exception:
            parsed_current_obj = None

    # 1. State 枚举字段 default 与 current.json 初值自洽校验
    if parsed_schema_obj is not None:
        for fld in parsed_schema_obj.fields:
            if fld.type != "text" or not fld.update_rule:
                continue
            enum_opts = _extract_enum_options_from_rule(fld.update_rule)
            if not enum_opts:
                continue
            default_val = str(fld.default or "").strip()
            if default_val and default_val not in enum_opts:
                warnings.append(
                    f"State/schema.json 字段 {fld.key!r} 的 default ({default_val!r}) "
                    f"不在其 update_rule 列出的枚举取值 {enum_opts} 内，建议去掉多余括号备注对齐纯枚举值。"
                )
            if parsed_current_obj is not None and fld.key in parsed_current_obj.values:
                curr_val = str(parsed_current_obj.values[fld.key] or "").strip()
                if curr_val and curr_val not in enum_opts and curr_val != default_val:
                    warnings.append(
                        f"State/current.json 字段 {fld.key!r} 的初值 ({curr_val!r}) "
                        f"不在其 update_rule 列出的枚举取值 {enum_opts} 内，建议对齐纯枚举值。"
                    )

    # 2. 跨文件 State 字段引用校验（抓出 Back/AGENTS.md 或 Back 世界书引用了不存在的字段名）
    if parsed_schema_obj is not None and parsed_schema_obj.fields:
        valid_state_keys = {fld.key for fld in parsed_schema_obj.fields}
        state_ref_targets = [
            f
            for f in active
            if f.rel_path == "BackAgentWorkSpace/AGENTS.md"
            or f.rel_path.startswith(_BACK_WORLDBOOK_PREFIX)
        ]
        for rec in state_ref_targets:
            unknown_refs: list[str] = []
            for m in _BACKTICK_SNAKE_REF_RE.finditer(rec.draft_content):
                ident = m.group(1)
                has_cmp = m.group(2) is not None
                if ident in valid_state_keys or ident in _SYSTEM_IDENTIFIER_ALLOWLIST:
                    continue
                if "_" not in ident:
                    continue
                if has_cmp or _STATE_KEY_SUFFIX_RE.search(ident):
                    if ident not in unknown_refs:
                        unknown_refs.append(ident)
            if unknown_refs:
                warnings.append(
                    f"{rec.rel_path} 引用了 State/schema.json 中不存在的状态字段："
                    f"{', '.join(unknown_refs)}；请统一修正为 schema 中已定义的 key。"
                )

    # 3. BackAgentWorkSpace/AGENTS.md 解封目标 .md 文件存在性校验
    back_agents_rec = by_path.get("BackAgentWorkSpace/AGENTS.md")
    if back_agents_rec is not None:
        active_back_wb_names = {
            f.rel_path[len(_BACK_WORLDBOOK_PREFIX) :].lower() for f in back_wbs
        }
        active_all_wb_names = active_back_wb_names | main_wb_slugs
        referenced_unlocks: list[str] = []
        for line in back_agents_rec.draft_content.splitlines():
            for m in _UNLOCK_CALL_MD_RE.finditer(line):
                referenced_unlocks.append(m.group(1).strip())
            if "unlock" in line.lower() or "解封" in line:
                for m in _UNLOCK_LINE_MD_RE.finditer(line):
                    referenced_unlocks.append(m.group(1).strip())
        checked_unlocks: set[str] = set()
        for raw_target in referenced_unlocks:
            normalized_target = raw_target.replace("\\", "/").rsplit("/", 1)[-1].strip()
            if (
                not normalized_target
                or "<" in normalized_target
                or ">" in normalized_target
                or normalized_target.lower() in {"slug.md", "example.md", "xxx.md"}
            ):
                continue
            low = normalized_target.lower()
            if low in checked_unlocks:
                continue
            checked_unlocks.add(low)
            if low not in active_all_wb_names:
                errors.append(
                    f"BackAgentWorkSpace/AGENTS.md 引用的待解封世界书 {normalized_target!r} "
                    "在当前活跃世界书中不存在（可能重命名后未同步），请修正文件名。"
                )

    # 4. 前台第四面墙剧透词、幕后剧透词与系统元词检测
    for rec in active:
        if rec.rel_path.startswith(_MAIN_WORLDBOOK_PREFIX) or rec.rel_path in (
            "MainAgentWorkSpace/IDENTITY.md",
            "MainAgentWorkSpace/USER.md",
        ):
            if _MAIN_FOURTH_WALL_SPOILER_RE.search(rec.draft_content):
                warnings.append(
                    f"{rec.rel_path} 出现了第四面墙剧透词「原主」；"
                    "前台演员视角应使用角色本名而非「原主」，请替换为自然称谓防破防剧透。"
                )
        if rec.rel_path.startswith(_MAIN_WORLDBOOK_PREFIX):
            if _MAIN_WB_SYSTEM_META_RE.search(rec.draft_content):
                warnings.append(
                    f"{rec.rel_path} 属于前台演员可见世界书，但残留导演/系统元信息词（如“本条仅导演可读 / State字段”）；"
                    "请将幕后说明移入 BackAgentWorkSpace/Worldbook/ 的 `## 导演备注` 分段。"
                )
            if back_wbs and _PLAYER_IDENTITY_SPOILER_RE.search(rec.draft_content):
                warnings.append(
                    f"{rec.rel_path} 属于前台演员世界书，但出现高危幕后剧透词（魂穿/前世/遇害/真凶/连环杀手等）；"
                    "若主角开局不应知情，请立即将幕后真相剥离至 BackAgentWorkSpace/Worldbook/，仅在前台保留主角可见的表层认知。"
                )

    # 4b. 导演独占世界书结构规范与防解封刷屏关键词审计
    main_names_for_wb: set[str] = set()
    if yaml_rec is not None:
        try:
            _parsed_role_yaml = yaml.safe_load(yaml_rec.draft_content)
            if isinstance(_parsed_role_yaml, dict):
                _rc = role_fields(_parsed_role_yaml)["role_contract"]
                if _rc.focus:
                    main_names_for_wb.add(_rc.focus.name)
                    main_names_for_wb.update(_rc.focus.aliases)
                if _rc.player.name not in {"用户", "玩家"}:
                    main_names_for_wb.add(_rc.player.name)
        except Exception:
            pass

    for wb in back_wbs:
        slug_file = wb.rel_path[len(_BACK_WORLDBOOK_PREFIX) :]
        slug = slug_file[:-3] if slug_file.lower().endswith(".md") else slug_file
        if slug_file.lower() in main_wb_slugs:
            continue
        wb_meta = extract_worldbook_frontmatter_info(wb.draft_content, slug)
        _, _, wb_body = _extract_markdown_fts_meta(wb.draft_content, slug)
        stripped_wb_body = strip_director_only_sections(wb_body)
        if _BACK_WB_DIRECTOR_META_HINT_RE.search(stripped_wb_body):
            warnings.append(
                f"{wb.rel_path} 在正文主体中混写了“本条仅导演可读 / State字段 / 状态联动”等元信息；"
                "请将所有导演规则集中放入文末 `## 导演备注` 分段，以便未来 unlock_worldbook 解封时自动剥离。"
            )
        wb_title_str = str(wb_meta.get("title") or slug)
        spam_kws = [
            kw
            for kw in (wb_meta.get("keywords") or [])
            if kw in main_names_for_wb and kw not in wb_title_str
        ]
        if spam_kws:
            warnings.append(
                f"导演独占世界书 {wb.rel_path} 的 keywords 包含通用主角/玩家姓名 {spam_kws}；"
                "解封至 Main 后会导致每轮日常对话都被无意义刷屏召回，请改为该词条专属的人物/地点/事件关键词。"
            )

    # 4c. 幕后独立人物登记进 hidden_cast 完整性提示
    if parsed_schema_obj is not None and yaml_rec is not None:
        try:
            _parsed_hc_yaml = yaml.safe_load(yaml_rec.draft_content)
            if isinstance(_parsed_hc_yaml, dict):
                _rc_hc = role_fields(_parsed_hc_yaml)["role_contract"]
                back_only_char_wbs = [
                    wb
                    for wb in back_wbs
                    if wb.rel_path[len(_BACK_WORLDBOOK_PREFIX) :].lower() not in main_wb_slugs
                    and re.search(r"^(?:角色|人物|npc)[：:_-]", wb.rel_path.rsplit("/", 1)[-1], re.IGNORECASE)
                ]
                unowned_hidden_stance = [
                    f.key
                    for f in parsed_schema_obj.fields
                    if (f.hidden or not f.visible_to_main)
                    and f.owner_id is None
                    and re.search(r"(?:_stance|_trust|_affinity|_favor|_relation|_suspicion)$", f.key)
                ]
                if not _rc_hc.hidden_cast and (back_only_char_wbs or unowned_hidden_stance):
                    hints = [wb.rel_path.rsplit("/", 1)[-1] for wb in back_only_char_wbs[:4]]
                    if unowned_hidden_stance:
                        hints.append(f"未绑 owner_id 字段: {', '.join(unowned_hidden_stance[:4])}")
                    warnings.append(
                        f"检测到后期/幕后独立人物档案或专属隐藏状态（{'；'.join(hints)}），"
                        "但 card.yaml 未配置 hidden_cast；建议将后期登场的关键人物登记入 card.yaml 的 hidden_cast "
                        "（仅导演/状态/记忆系统可见，不注入前台）并为其专属状态绑定 owner_id，避免解封登场后无法进在场名单或留存记忆。"
                    )
        except Exception:
            pass

    # 5. card.yaml 前台 player.identity 防剧透检测 & 非 ASCII ID 建议
    if yaml_rec is not None:
        try:
            parsed_yaml = yaml.safe_load(yaml_rec.draft_content)
            if isinstance(parsed_yaml, dict):
                raw_cid = str(parsed_yaml.get("id") or "").strip()
                if raw_cid and not raw_cid.isascii():
                    warnings.append(
                        f"card.yaml 的 id ({raw_cid!r}) 包含非 ASCII 字符，建议使用简洁的英文/拼音标识"
                        "（如 ShuangchengZhiying）以提升跨平台路径与 URL 兼容性。"
                    )
                player_obj = parsed_yaml.get("player")
                if isinstance(player_obj, dict):
                    p_identity = str(player_obj.get("identity") or "").strip()
                    if p_identity and back_wbs and _PLAYER_IDENTITY_SPOILER_RE.search(p_identity):
                        warnings.append(
                            "card.yaml 的 player.identity 包含幕后/魂穿/悬案敏感词；"
                            "该字段会随角色契约常驻进入 MainAgent System Prompt，"
                            "请仅填写前台主角已知的公开身份，将幕后真相独占保留在 BackAgentWorkSpace，面向玩家的前情说明请写入 card.yaml 的 player_brief。"
                        )

                # 玩家前情背景简报（player_brief）完整性与防剧透审计
                raw_brief = parsed_yaml.get("player_brief")
                brief_text = raw_brief.strip() if isinstance(raw_brief, str) else ""
                if not brief_text:
                    warnings.append(
                        "card.yaml 尚未填写面向玩家的背景简报 player_brief（仅展示给玩家与幕后导演，绝不注入 MainAgent）；"
                        "建议补充 200~550 字去剧透前情（来历/当前身份与现实约束/已知人物/开放方向），避免玩家开局无从下手或设定穿帮。"
                    )
                else:
                    if len(brief_text) > 1000:
                        warnings.append(
                            f"card.yaml 的 player_brief 偏长（{len(brief_text)} 字），建议精炼至 250~600 字以便玩家快速展开扫读。"
                        )
                    if protected_titles:
                        leaked_brief_titles = [t for t in protected_titles if t and t in brief_text]
                        if leaked_brief_titles:
                            errors.append(
                                f"card.yaml 的 player_brief 泄露了条件解锁隐藏结局词条标题 {leaked_brief_titles}，请移除剧透内容。"
                            )
        except Exception:
            pass

    # 5b. 玩家本人贴身状态字段过度隐藏提醒 & 视角主角自身状态对演员失明提醒
    if parsed_schema_obj is not None and parsed_schema_obj.fields:
        hidden_tangible_keys: list[str] = []
        for fld in parsed_schema_obj.fields:
            if not fld.hidden or fld.owner_id != "player":
                continue
            key_label = f"{fld.key} {fld.label}"
            if _PLAYER_TANGIBLE_STATE_RE.search(key_label) and not _PLAYER_SECRET_STATE_EXCLUSION_RE.search(key_label):
                hidden_tangible_keys.append(f"{fld.key}({fld.label})")
        if hidden_tangible_keys:
            warnings.append(
                f"State/schema.json 中以下玩家自身贴身处境字段被设为了 hidden=true：{', '.join(hidden_tangible_keys)}；"
                "玩家本人理应实时感知自身余额/生计/身体等基础约束，建议评估改为 hidden=false（仅隐藏他人心理数值与幕后剧情进度）。"
            )
        if yaml_rec is not None:
            try:
                from app.state.schema import find_blind_protagonist_fields

                _parsed_focus_yaml = yaml.safe_load(yaml_rec.draft_content)
                if isinstance(_parsed_focus_yaml, dict):
                    _rc_focus = role_fields(_parsed_focus_yaml)["role_contract"]
                    blind_focus_fields = find_blind_protagonist_fields(parsed_schema_obj, _rc_focus)
                    if blind_focus_fields and _rc_focus.focus is not None:
                        blind_desc = ", ".join(f"{f.key}({f.label})" for f in blind_focus_fields)
                        warnings.append(
                            f"State/schema.json 中以下归属视角主角「{_rc_focus.focus.name}」的字段被设为了 visible_to_main=false：{blind_desc}；"
                            "这会导致前台演员 MainAgent 看不见主角自身的心声或内心状态而与状态面板脱节，请改为 visible_to_main=true（对玩家隐藏请用 hidden=true 控制，仅场外暗线与非视角配角底牌才设 visible_to_main=false）。"
                        )
            except Exception:
                pass

    # 6. 导演机制错位检测（误把机密档案塞进 VIBE 给前台演员看、或误写导演直接改 State）
    director_mechanism_targets = [
        f
        for f in active
        if f.rel_path == "BackAgentWorkSpace/AGENTS.md"
        or f.rel_path.startswith(_BACK_WORLDBOOK_PREFIX)
    ]
    for rec in director_mechanism_targets:
        has_vibe_misuse = False
        has_state_mutate_misuse = False
        for line in rec.draft_content.splitlines():
            for vibe_m in _VIBE_SPOILER_MISUSE_RE.finditer(line):
                if not _has_clause_prohibition_prefix(line, vibe_m.start()):
                    has_vibe_misuse = True
                    break
            for state_m in _DIRECTOR_STATE_MUTATE_RE.finditer(line):
                if not _has_clause_prohibition_prefix(line, state_m.start()):
                    has_state_mutate_misuse = True
                    break
        if has_vibe_misuse:
            warnings.append(
                f"{rec.rel_path} 疑似指示导演通过 VIBE/note 输出暗线小剧场或凶手视角；"
                "请注意导演 note 会直接发给前台演员 MainAgent（玩家正常界面看不到），"
                "上帝视角暗线播报应改为 State/schema.json 字段（hidden=false, visible_to_main=false）。"
            )
        if has_state_mutate_misuse:
            warnings.append(
                f"{rec.rel_path} 疑似要求导演直接更新/修改 State；"
                "BackAgent 无权修改 State/ 文件，请改为由独立 StateAgent 根据正文结果自动结算。"
            )

    # 7. 游玩引导与篇幅防塌缩审计（导演触发过疏、过度消极 PASS、演员压短篇幅）
    if yaml_rec is not None:
        try:
            parsed_yaml = yaml.safe_load(yaml_rec.draft_content)
            if isinstance(parsed_yaml, dict) and isinstance(parsed_yaml.get("trigger_config"), dict):
                trig = parsed_yaml["trigger_config"]
                trig_mode = str(trig.get("mode") or "fixed")
                min_turns = int(trig.get("min_turns") or 3)
                max_turns = int(trig.get("max_turns") or min_turns)
                if min_turns >= 6 or (trig_mode == "random" and max_turns >= 10):
                    warnings.append(
                        f"card.yaml 的 trigger_config 间隔偏疏（mode={trig_mode}, min_turns={min_turns}, max_turns={max_turns}），"
                        "玩家无上帝视角时容易连续十几轮无导演介入；建议收紧为 min_turns=3~4, max_turns=5~6（或配合 state_watch_fields 状态触发）。"
                    )
                raw_kws = trig.get("keywords")
                if isinstance(raw_kws, list):
                    daily_hits = [
                        str(k).strip()
                        for k in raw_kws
                        if str(k).strip() in _HIGH_FREQ_DAILY_TRIGGER_WORDS
                    ]
                    if len(daily_hits) >= 3:
                        warnings.append(
                            f"card.yaml 的 trigger_config.keywords 混入了 {len(daily_hits)} 个高频日常词 {daily_hits[:8]}，"
                            "极易在普通照护/吃饭/闲聊轮次反复击穿导演冷却间隔；请移除高频日常水词，改用 state_watch_fields 与强边界/跨区/配角词。"
                        )
                pacing_style = str(trig.get("pacing_style") or "balanced").strip()
                has_hidden_cast = bool(parsed_yaml.get("hidden_cast"))
                has_back_only_wb = any(
                    wb.rel_path[len(_BACK_WORLDBOOK_PREFIX) :].lower() not in main_wb_slugs
                    for wb in back_wbs
                )
                if pacing_style == "slice_of_life" and (has_hidden_cast or has_back_only_wb):
                    warnings.append(
                        "card.yaml 的 trigger_config.pacing_style 被设为 slice_of_life（纯无暗线日常），"
                        "但本卡包含 hidden_cast 或导演独占待解封世界书；这会抑制导演推进配角登场与暗线切入，建议改为 slow_burn。"
                    )
                if back_agents_rec is not None:
                    yaml_cooldown = int(trig.get("min_event_cooldown") if trig.get("min_event_cooldown") is not None else 5)
                    cd_match = re.search(
                        r"(?:事件后)?冷却(?:期)?[^\n。；;]{0,18}?([1-9]\d?)\s*轮",
                        back_agents_rec.draft_content,
                    )
                    if cd_match:
                        doc_cd = int(cd_match.group(1))
                        if doc_cd != yaml_cooldown:
                            warnings.append(
                                f"BackAgentWorkSpace/AGENTS.md 描述的事件冷却期为 {doc_cd} 轮，"
                                f"与 card.yaml 的 trigger_config.min_event_cooldown ({yaml_cooldown}) 不一致，建议对齐以免导演冷却节奏错位。"
                            )
        except Exception:
            pass

    main_agents_rec = by_path.get("MainAgentWorkSpace/AGENTS.md")
    if main_agents_rec is not None:
        short_hit: str | None = None
        for line in main_agents_rec.draft_content.splitlines():
            for m in _MAIN_SHORT_PROSE_RE.finditer(line):
                if not _has_clause_prohibition_prefix(line, m.start()):
                    short_hit = m.group(0)
                    break
            if short_hit is not None:
                break
        if short_hit is not None:
            warnings.append(
                f"MainAgentWorkSpace/AGENTS.md 包含压短回复的措辞「{short_hit}」，"
                "在长对话中极易诱发模型正文越写越短；建议改为明确的场景质感、动作细节与充实篇幅指引（如日常 600–900 字；若原卡本就定位为短信/即时聊天等短消息体裁，可忽略本项）。"
            )

    if back_agents_rec is not None:
        passive_hits: list[str] = []
        for line in back_agents_rec.draft_content.splitlines():
            for m in _DIRECTOR_PASSIVE_LOCK_RE.finditer(line):
                if not _has_clause_prohibition_prefix(line, m.start()):
                    passive_hits.append(m.group(0))
        if passive_hits:
            warnings.append(
                f"BackAgentWorkSpace/AGENTS.md 包含过度消极的导演限制「{passive_hits[0]}」；"
                "玩家没有上帝视角，建议改为：连续 3~5 轮平稳日常后主动通过 NUDGE 错峰抛出外部压力源或线索入口，把选择权留给玩家。"
            )

    return {"errors": errors, "warnings": warnings}


def extract_worldbook_frontmatter_info(
    markdown: str,
    fallback_slug: str,
) -> dict[str, Any]:
    """解析世界书 Markdown 草稿的 Frontmatter 元数据与正文预览（供列表视图与阶段 3 索引共用）。"""
    title, kw_csv, body = _extract_markdown_fts_meta(markdown, fallback_slug)
    keywords = [k.strip() for k in kw_csv.split(",") if k.strip()] if kw_csv else []
    constant = False

    stripped = (markdown or "").lstrip("\ufeff")
    if stripped.startswith("---"):
        lines = stripped.splitlines(keepends=True)
        if lines and lines[0].strip() == "---":
            end_idx: int | None = None
            for idx in range(1, len(lines)):
                if lines[idx].strip() == "---":
                    end_idx = idx
                    break
            if end_idx is not None:
                fm_text = "".join(lines[1:end_idx])
                try:
                    loaded = yaml.safe_load(fm_text)
                except yaml.YAMLError:
                    loaded = None
                if isinstance(loaded, dict):
                    constant = bool(loaded.get("constant", False))
                    raw_kw = loaded.get("keywords")
                    if isinstance(raw_kw, list):
                        keywords = [
                            str(item).strip()
                            for item in raw_kw
                            if item is not None and str(item).strip()
                        ]

    preview_single = re.sub(r"\s+", " ", (body or "").strip())[:160]
    return {
        "title": title,
        "keywords": keywords,
        "constant": constant,
        "preview": preview_single,
        "body_char_count": len(body or ""),
    }


def _normalize_worldbook_slug_arg(raw_slug: str) -> str:
    """兼容模型传入纯 slug、带 .md 后缀或完整 Worldbook 路径，统一还原为安全 slug。"""
    s = (raw_slug or "").strip().replace("\\", "/")
    if s.lower().startswith("backagentworkspace/worldbook/"):
        s = s[len("backagentworkspace/worldbook/") :]
    elif s.lower().startswith("mainagentworkspace/worldbook/"):
        s = s[len("mainagentworkspace/worldbook/") :]
    if s.lower().endswith(".md"):
        s = s[:-3]
    s = s.strip("/")
    if not s or "/" in s or ".." in s:
        raise DraftValidationError(f"非法的世界书词条 slug: {raw_slug!r}")
    return s


def build_architect_tool_defs() -> list[ToolDef]:
    """构造构建师专属 8 大虚拟草稿工具定义列表。"""
    return [
        ToolDef(
            name="list_draft_files",
            description="列出当前虚拟草稿区中的所有文件路径、字数、来源类型、审核状态、锁定与删除标记及摘要。",
            parameters={"type": "object", "properties": {}},
        ),
        ToolDef(
            name="read_draft_file",
            description="按需读取指定草稿文件的文本内容；超大文件可通过 start_line 与 end_line 分段阅读。",
            parameters={
                "type": "object",
                "properties": {
                    "rel_path": {
                        "type": "string",
                        "description": "草稿相对路径，如 MainAgentWorkSpace/SOUL.md、BackAgentWorkSpace/Worldbook/foo.md、State/schema.json。",
                    },
                    "start_line": {
                        "type": "integer",
                        "description": "可选起始行号（从 1 开始，包含该行）。",
                        "minimum": 1,
                    },
                    "end_line": {
                        "type": "integer",
                        "description": "可选结束行号（从 1 开始，包含该行）。",
                        "minimum": 1,
                    },
                },
                "required": ["rel_path"],
            },
        ),
        ToolDef(
            name="search_draft_files",
            description="在当前全部未删除草稿文件中执行关键词搜索，返回匹配的文件路径与行片段。",
            parameters={
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "待搜索的关键词或短语。",
                    }
                },
                "required": ["query"],
            },
        ),
        ToolDef(
            name="read_raw_source",
            description=(
                "按需分页读取原卡 raw_source 的完整原文（防大卡摘要截断导致设定遗漏）。"
                "当系统提示中的原卡字段、MVU 规格、事件控制器、禁用世界书或开场白出现截断提示时，必须调用本工具读全。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "section": {
                        "type": "string",
                        "enum": [
                            "fields",
                            "depth_prompt",
                            "mvu_state_specs",
                            "event_controllers",
                            "disabled_worldbook_entries",
                            "greetings",
                            "stripped_artifacts",
                            "extra_fields",
                        ],
                        "description": "要查阅的原卡素材分区。",
                    },
                    "key_or_index": {
                        "type": ["string", "integer", "null"],
                        "description": "fields 分区传字段名（如 description/system_prompt/post_history_instructions）；数组分区可传下标（0起）或条目名称；省略则返回分区索引。",
                    },
                    "offset": {
                        "type": "integer",
                        "description": "字符分页起始偏移量（默认 0）。",
                        "minimum": 0,
                        "default": 0,
                    },
                    "limit": {
                        "type": "integer",
                        "description": "单次读取最大字符数（默认 8000，上限 20000）。",
                        "minimum": 200,
                        "maximum": 20000,
                        "default": 8000,
                    },
                },
                "required": ["section"],
            },
        ),
        ToolDef(
            name="upsert_draft_file",
            description=(
                "创建或整文件覆写虚拟草稿区中的单个文件（支持 card.yaml、State/schema.json、State/current.json、"
                "MainAgentWorkSpace/...、BackAgentWorkSpace/...）。写入核心文件自动执行安全扫描，写入 JSON/YAML 自动执行结构校验。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "rel_path": {
                        "type": "string",
                        "description": "目标草稿相对路径。",
                    },
                    "content": {
                        "type": "string",
                        "description": "完整 UTF-8 文件内容。",
                    },
                    "source_type": {
                        "type": "string",
                        "enum": ["converted", "ai_supplemented"],
                        "description": "来源类型：原卡已有内容直接转写用 converted，由 AI 推演补充或改写用 ai_supplemented。",
                        "default": "ai_supplemented",
                    },
                    "summary": {
                        "type": "string",
                        "description": "简短中文说明本次写入内容与补充依据（<=80字）。",
                        "default": "",
                    },
                },
                "required": ["rel_path", "content"],
            },
        ),
        ToolDef(
            name="patch_draft_file",
            description="对已有草稿文件执行唯一精确局部替换，节省输出并保留未改动段落。",
            parameters={
                "type": "object",
                "properties": {
                    "rel_path": {
                        "type": "string",
                        "description": "目标草稿相对路径。",
                    },
                    "old_text": {
                        "type": "string",
                        "description": "待替换的唯一原始文本片段。",
                    },
                    "new_text": {
                        "type": "string",
                        "description": "替换后的新文本片段。",
                    },
                    "summary": {
                        "type": "string",
                        "description": "简短中文说明本次局部修改意图。",
                        "default": "",
                    },
                },
                "required": ["rel_path", "old_text", "new_text"],
            },
        ),
        ToolDef(
            name="delete_draft_file",
            description="将指定草稿文件标记为待删除（受 is_locked 保护，已锁定文件不可删除）。",
            parameters={
                "type": "object",
                "properties": {
                    "rel_path": {
                        "type": "string",
                        "description": "待删除的草稿相对路径。",
                    },
                    "summary": {
                        "type": "string",
                        "description": "删除原因简述。",
                        "default": "",
                    },
                },
                "required": ["rel_path"],
            },
        ),
        ToolDef(
            name="classify_worldbook_entries",
            description=(
                "批量世界书双端路由工具：一次性将 BackAgentWorkSpace/Worldbook/<slug>.md 按决策解封复制到 Main、"
                "仅留 Back 隐藏剧透、或标记合并/垃圾删除，无需逐条复写世界书正文。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "decisions": {
                        "type": "array",
                        "description": "世界书词条批量路由决策数组。",
                        "items": {
                            "type": "object",
                            "properties": {
                                "slug": {
                                    "type": "string",
                                    "description": "词条文件名 slug（不含 .md 后缀）。",
                                },
                                "action": {
                                    "type": "string",
                                    "enum": [
                                        "unlock_to_main",
                                        "keep_back_only",
                                        "merged_delete",
                                        "discard_garbage",
                                    ],
                                    "description": "路由动作：unlock_to_main（双端保留初始解封）/ keep_back_only（仅导演可见）/ merged_delete（已并入核心常驻）/ discard_garbage（残余垃圾剔除）。",
                                },
                                "reason": {
                                    "type": "string",
                                    "description": "简短分类理由。",
                                    "default": "",
                                },
                            },
                            "required": ["slug", "action"],
                        },
                    }
                },
                "required": ["decisions"],
            },
        ),
        ToolDef(
            name="update_greetings",
            description="更新候选开场白列表（剥离旧状态栏与美化残余代码，保留原文 raw_text 供前端对比）并设置默认开场白索引。",
            parameters={
                "type": "object",
                "properties": {
                    "greetings": {
                        "type": "array",
                        "description": "更新后的候选开场白数组。",
                        "items": {
                            "type": "object",
                            "properties": {
                                "index": {"type": "integer"},
                                "label": {"type": "string"},
                                "cleaned_text": {"type": "string"},
                                "raw_text": {"type": "string"},
                                "strip_notes": {
                                    "type": "array",
                                    "items": {"type": "string"},
                                },
                            },
                            "required": ["cleaned_text"],
                        },
                    },
                    "selected_index": {
                        "type": ["integer", "null"],
                        "description": "默认选中的开场白序号（从 0 开始）；传 null 表示留空无开场白。",
                    },
                },
                "required": ["greetings"],
            },
        ),
    ]


@dataclass
class ArchitectToolExecutionOutcome:
    """单次构建师工具执行的标准化结果（含给模型的文本、UI 胶囊摘要与变更通知）。"""

    result_text: str
    is_error: bool = False
    label: str = ""
    target_path: str | None = None
    summary: str = ""
    changed_paths: list[str] = field(default_factory=list)
    deleted_paths: list[str] = field(default_factory=list)
    greetings_updated: bool = False
    blueprint_updated: bool = False


class ArchitectToolExecutor:
    """构建师 8 大虚拟草稿工具执行器（纯 SQLite 操作，绝不触碰磁盘工作区）。"""

    def __init__(
        self,
        *,
        repo: Repository,
        ws_manager: WSManager,
    ) -> None:
        self.repo = repo
        self.ws_manager = ws_manager

    @staticmethod
    def build_start_label(tool_name: str, arguments: dict[str, Any]) -> tuple[str, str | None]:
        """生成工具开始执行时推送给前端的紧凑中文胶囊标签与定位路径。"""
        rel_path = str(arguments.get("rel_path") or "").strip() or None
        if tool_name == "list_draft_files":
            return "正在查看草稿文件清单", None
        if tool_name == "read_draft_file":
            short = rel_path.rsplit("/", 1)[-1] if rel_path else "文件"
            return f"正在读取 {short}", rel_path
        if tool_name == "search_draft_files":
            query = str(arguments.get("query") or "").strip()[:24]
            return f"正在检索草稿「{query}」", None
        if tool_name == "read_raw_source":
            sec = str(arguments.get("section") or "").strip()
            key = arguments.get("key_or_index")
            suffix = f"/{key}" if key not in (None, "") else ""
            return f"正在查阅原卡素材 {sec}{suffix}", None
        if tool_name == "upsert_draft_file":
            short = rel_path.rsplit("/", 1)[-1] if rel_path else "草稿"
            return f"正在写入 {short}", rel_path
        if tool_name == "patch_draft_file":
            short = rel_path.rsplit("/", 1)[-1] if rel_path else "草稿"
            return f"正在局部修改 {short}", rel_path
        if tool_name == "delete_draft_file":
            short = rel_path.rsplit("/", 1)[-1] if rel_path else "草稿"
            return f"正在删除 {short}", rel_path
        if tool_name == "classify_worldbook_entries":
            decisions = arguments.get("decisions")
            cnt = len(decisions) if isinstance(decisions, list) else 0
            return f"正在批量分层 {cnt} 条世界书", "worldbook"
        if tool_name == "update_greetings":
            return "正在更新并净化候选开场白", "greetings"
        return f"正在调用 {tool_name}", rel_path

    async def execute(
        self,
        session_id: str,
        tool_name: str,
        arguments: dict[str, Any],
    ) -> ArchitectToolExecutionOutcome:
        """分发并执行指定构建师工具，自动处理前置校验与 WS 草稿更新广播。"""
        args = arguments if isinstance(arguments, dict) else {}
        try:
            if tool_name == "list_draft_files":
                return await self._tool_list_draft_files(session_id)
            if tool_name == "read_draft_file":
                return await self._tool_read_draft_file(session_id, args)
            if tool_name == "search_draft_files":
                return await self._tool_search_draft_files(session_id, args)
            if tool_name == "read_raw_source":
                return await self._tool_read_raw_source(session_id, args)
            if tool_name == "upsert_draft_file":
                return await self._tool_upsert_draft_file(session_id, args)
            if tool_name == "patch_draft_file":
                return await self._tool_patch_draft_file(session_id, args)
            if tool_name == "delete_draft_file":
                return await self._tool_delete_draft_file(session_id, args)
            if tool_name == "classify_worldbook_entries":
                return await self._tool_classify_worldbook_entries(session_id, args)
            if tool_name == "update_greetings":
                return await self._tool_update_greetings(session_id, args)
            raise DraftValidationError(f"未知的构建师工具: {tool_name}")
        except (DraftValidationError, DraftLockedError, VFSThreatDetectedError, FileNotFoundError, ValueError) as exc:
            err_msg = str(exc)
            rel_hint = str(args.get("rel_path") or "").strip() or None
            return ArchitectToolExecutionOutcome(
                result_text=json.dumps({"ok": False, "error": err_msg}, ensure_ascii=False),
                is_error=True,
                label=f"{tool_name} 未通过校验",
                target_path=rel_hint,
                summary=err_msg[:200],
            )
        except Exception as exc:
            err_msg = f"工具 {tool_name} 执行异常: {exc}"
            rel_hint = str(args.get("rel_path") or "").strip() or None
            return ArchitectToolExecutionOutcome(
                result_text=json.dumps({"ok": False, "error": err_msg}, ensure_ascii=False),
                is_error=True,
                label=f"{tool_name} 执行失败",
                target_path=rel_hint,
                summary=err_msg[:200],
            )

    async def _broadcast_draft_update(
        self,
        *,
        session_id: str,
        changed_paths: list[str] | None = None,
        deleted_paths: list[str] | None = None,
        greetings_updated: bool = False,
        blueprint_updated: bool = False,
    ) -> None:
        """统一向前端推送 architect_draft_updated 瞬态同步事件。"""
        await self.ws_manager.broadcast_transient(
            "architect_draft_updated",
            {
                "session_id": session_id,
                "changed_paths": list(changed_paths or []),
                "deleted_paths": list(deleted_paths or []),
                "greetings_updated": bool(greetings_updated),
                "blueprint_updated": bool(blueprint_updated),
            },
        )

    async def _get_draft_schema_content(self, session_id: str) -> str | None:
        """读取草稿区中当前未删除的 State/schema.json 内容，用于联动校验 State/current.json。"""
        schema_rec = await self.repo.get_architect_draft_file(session_id, "State/schema.json")
        if schema_rec is not None and not schema_rec.is_deleted:
            return schema_rec.draft_content
        return None

    async def _get_protected_secret_titles(self, session_id: str) -> list[str]:
        """读取当前构建师会话事件控制器引用的隐藏词条标题，用于阻止前台核心文件剧透。"""
        sess = await self.repo.get_active_architect_session()
        if sess is None or sess.id != session_id:
            return []
        return extract_protected_ending_titles(sess.raw_source)

    async def _tool_list_draft_files(self, session_id: str) -> ArchitectToolExecutionOutcome:
        files = await self.repo.list_architect_draft_files(session_id)
        items = [
            {
                "rel_path": f.rel_path,
                "char_count": len(f.draft_content),
                "source_type": f.source_type,
                "review_status": f.review_status,
                "is_locked": f.is_locked,
                "is_deleted": f.is_deleted,
                "summary": f.summary,
            }
            for f in files
        ]
        active_cnt = sum(1 for f in files if not f.is_deleted)
        return ArchitectToolExecutionOutcome(
            result_text=json.dumps(
                {"ok": True, "total": len(items), "active": active_cnt, "files": items},
                ensure_ascii=False,
            ),
            label=f"已列举 {active_cnt} 个活跃草稿文件",
            summary=f"共 {len(items)} 条草稿记录（活跃 {active_cnt}）",
        )

    async def _tool_read_draft_file(
        self,
        session_id: str,
        args: dict[str, Any],
    ) -> ArchitectToolExecutionOutcome:
        rel_path = validate_draft_rel_path(str(args.get("rel_path") or ""))
        rec = await self.repo.get_architect_draft_file(session_id, rel_path)
        if rec is None:
            raise FileNotFoundError(f"草稿文件不存在: {rel_path}")

        content = rec.draft_content
        lines = content.splitlines()
        total_lines = len(lines)
        start_line = args.get("start_line")
        end_line = args.get("end_line")

        if start_line is not None or end_line is not None:
            s_idx = max(1, int(start_line)) if start_line is not None else 1
            e_idx = min(total_lines, int(end_line)) if end_line is not None else total_lines
            if s_idx > e_idx and total_lines > 0:
                sliced = ""
            else:
                sliced = "\n".join(lines[s_idx - 1 : e_idx])
            payload = {
                "ok": True,
                "rel_path": rec.rel_path,
                "source_type": rec.source_type,
                "review_status": rec.review_status,
                "is_locked": rec.is_locked,
                "is_deleted": rec.is_deleted,
                "total_lines": total_lines,
                "start_line": s_idx,
                "end_line": e_idx,
                "content": sliced,
            }
        else:
            payload = {
                "ok": True,
                "rel_path": rec.rel_path,
                "source_type": rec.source_type,
                "review_status": rec.review_status,
                "is_locked": rec.is_locked,
                "is_deleted": rec.is_deleted,
                "total_lines": total_lines,
                "char_count": len(content),
                "content": content,
            }

        short = rec.rel_path.rsplit("/", 1)[-1]
        return ArchitectToolExecutionOutcome(
            result_text=json.dumps(payload, ensure_ascii=False),
            label=f"已读取 {short}",
            target_path=rec.rel_path,
            summary=f"{rec.rel_path}（{len(content)} 字）",
        )

    async def _tool_search_draft_files(
        self,
        session_id: str,
        args: dict[str, Any],
    ) -> ArchitectToolExecutionOutcome:
        query = str(args.get("query") or "").strip()
        if not query:
            raise DraftValidationError("search_draft_files 的 query 不能为空")

        q_lower = query.lower()
        files = await self.repo.list_architect_draft_files(session_id)
        matches: list[dict[str, Any]] = []
        max_total_hits = 40

        for f in files:
            if f.is_deleted:
                continue
            file_hits: list[dict[str, Any]] = []
            for line_no, line in enumerate(f.draft_content.splitlines(), start=1):
                if q_lower in line.lower():
                    file_hits.append({"line": line_no, "snippet": line.strip()[:200]})
                    if len(file_hits) >= 5:
                        break
            if file_hits or q_lower in f.rel_path.lower():
                matches.append(
                    {
                        "rel_path": f.rel_path,
                        "source_type": f.source_type,
                        "hits": file_hits,
                    }
                )
                if len(matches) >= max_total_hits:
                    break

        return ArchitectToolExecutionOutcome(
            result_text=json.dumps(
                {"ok": True, "query": query, "matched_files": len(matches), "matches": matches},
                ensure_ascii=False,
            ),
            label=f"检索「{query[:20]}」命中 {len(matches)} 个文件",
            summary=f"命中 {len(matches)} 个草稿文件",
        )

    async def _tool_read_raw_source(
        self,
        session_id: str,
        args: dict[str, Any],
    ) -> ArchitectToolExecutionOutcome:
        """分页只读查询原卡 raw_source / greetings 全文，杜绝超大酒馆卡在摘要中被截断。"""
        section = str(args.get("section") or "").strip()
        if section not in _ALLOWED_RAW_SOURCE_SECTIONS:
            raise DraftValidationError(
                f"read_raw_source 不支持的 section: {section!r}；仅支持: {sorted(_ALLOWED_RAW_SOURCE_SECTIONS)}"
            )
        offset = max(0, int(args.get("offset") or 0))
        limit = max(200, min(20000, int(args.get("limit") or 8000)))
        key_or_index = args.get("key_or_index")

        session = await self.repo.get_active_architect_session()
        if session is None or session.id != session_id:
            raise FileNotFoundError("构建师会话不存在")

        rs = session.raw_source if isinstance(session.raw_source, dict) else {}

        def _slice_payload(text: str, meta: dict[str, Any]) -> ArchitectToolExecutionOutcome:
            total = len(text)
            chunk = text[offset : offset + limit]
            has_more = (offset + len(chunk)) < total
            payload = {
                "ok": True,
                "section": section,
                **meta,
                "total_chars": total,
                "offset": offset,
                "returned_chars": len(chunk),
                "has_more": has_more,
                "content": chunk,
            }
            label_target = str(meta.get("key") or meta.get("name") or section)
            return ArchitectToolExecutionOutcome(
                result_text=json.dumps(payload, ensure_ascii=False),
                label=f"已查阅原卡 {label_target}",
                summary=f"{label_target}（{offset}..{offset + len(chunk)} / {total} 字）",
            )

        if section == "fields":
            fields_map = rs.get("fields") if isinstance(rs.get("fields"), dict) else {}
            if key_or_index in (None, ""):
                index_items = [
                    {"key": k, "chars": len(str(v or ""))}
                    for k, v in fields_map.items()
                    if v not in (None, "", [], {})
                ]
                return ArchitectToolExecutionOutcome(
                    result_text=json.dumps(
                        {"ok": True, "section": section, "available_keys": index_items},
                        ensure_ascii=False,
                    ),
                    label="已列举原卡标准字段长度",
                    summary=f"共 {len(index_items)} 个非空字段",
                )
            key = str(key_or_index).strip()
            if key not in fields_map:
                raise FileNotFoundError(f"原卡 fields 中不存在字段 {key!r}")
            raw_val = fields_map[key]
            text_val = (
                raw_val
                if isinstance(raw_val, str)
                else json.dumps(raw_val, ensure_ascii=False, indent=2)
            )
            return _slice_payload(text_val, {"key": key})

        if section == "depth_prompt":
            ext = rs.get("extensions") if isinstance(rs.get("extensions"), dict) else {}
            dp = ext.get("depth_prompt") if isinstance(ext.get("depth_prompt"), dict) else {}
            return _slice_payload(
                str(dp.get("prompt") or ""),
                {"depth": dp.get("depth"), "role": dp.get("role")},
            )

        if section == "greetings":
            items = list(session.greetings or [])
        else:
            raw_items = rs.get(section)
            items = list(raw_items) if isinstance(raw_items, list) else []

        if key_or_index in (None, ""):
            index_list: list[dict[str, Any]] = []
            for idx, item in enumerate(items):
                if isinstance(item, dict):
                    name_val = (
                        item.get("name")
                        or item.get("title")
                        or item.get("label")
                        or item.get("path")
                        or f"#{idx}"
                    )
                    body_candidate = (
                        item.get("content")
                        or item.get("logic_text")
                        or item.get("cleaned_text")
                        or item.get("raw_text")
                        or item.get("visible_text_summary")
                        or item.get("preview")
                        or ""
                    )
                    index_list.append(
                        {
                            "index": idx,
                            "name": str(name_val),
                            "chars": len(str(body_candidate)),
                        }
                    )
            return ArchitectToolExecutionOutcome(
                result_text=json.dumps(
                    {"ok": True, "section": section, "total": len(items), "items": index_list},
                    ensure_ascii=False,
                ),
                label=f"已列举原卡 {section} 索引",
                summary=f"{section} 共 {len(items)} 项",
            )

        selected_idx: int | None = None
        selected_item: Any = None
        if isinstance(key_or_index, int) or (
            isinstance(key_or_index, str) and key_or_index.strip().isdigit()
        ):
            idx_num = int(key_or_index)
            if 0 <= idx_num < len(items):
                selected_idx = idx_num
                selected_item = items[idx_num]
        else:
            needle = str(key_or_index).strip().lower()
            for idx, item in enumerate(items):
                if isinstance(item, dict):
                    cand = str(
                        item.get("name")
                        or item.get("title")
                        or item.get("label")
                        or item.get("path")
                        or ""
                    ).strip().lower()
                    if cand == needle or (needle and needle in cand):
                        selected_idx = idx
                        selected_item = item
                        break

        if selected_item is None:
            raise FileNotFoundError(f"原卡 {section} 中未找到索引或名称为 {key_or_index!r} 的条目")

        if isinstance(selected_item, dict):
            item_name = str(
                selected_item.get("name")
                or selected_item.get("title")
                or selected_item.get("label")
                or selected_item.get("path")
                or f"#{selected_idx}"
            )
            primary_text = (
                selected_item.get("content")
                or selected_item.get("logic_text")
                or selected_item.get("cleaned_text")
                or selected_item.get("raw_text")
            )
            if isinstance(primary_text, str) and primary_text:
                full_text = primary_text
            else:
                full_text = json.dumps(selected_item, ensure_ascii=False, indent=2)
            meta = {"index": selected_idx, "name": item_name}
            if selected_item.get("referenced_entries"):
                meta["referenced_entries"] = selected_item["referenced_entries"]
            if selected_item.get("keywords"):
                meta["keywords"] = selected_item["keywords"]
            return _slice_payload(full_text, meta)

        return _slice_payload(str(selected_item), {"index": selected_idx})

    async def _tool_upsert_draft_file(
        self,
        session_id: str,
        args: dict[str, Any],
    ) -> ArchitectToolExecutionOutcome:
        rel_path = validate_draft_rel_path(str(args.get("rel_path") or ""))
        if "content" not in args or not isinstance(args.get("content"), str):
            raise DraftValidationError("upsert_draft_file 必须提供字符串类型的 content")
        content = args["content"]
        raw_source_type = str(args.get("source_type") or "ai_supplemented").strip()
        source_type: ArchitectSourceType = (
            "converted" if raw_source_type == "converted" else "ai_supplemented"
        )
        summary = str(args.get("summary") or "").strip()[:240]

        existing = await self.repo.get_architect_draft_file(session_id, rel_path)
        if existing is not None and existing.is_locked:
            raise DraftLockedError(
                f"草稿文件 {rel_path} 当前处于锁定保护状态（is_locked=true），请提示用户在右侧解锁后再修改。"
            )

        schema_content = (
            await self._get_draft_schema_content(session_id)
            if rel_path == "State/current.json"
            else None
        )
        protected_titles = (
            await self._get_protected_secret_titles(session_id)
            if rel_path in _MAIN_CORE_PATHS
            else None
        )
        validate_draft_content(
            rel_path,
            content,
            existing_schema_content=schema_content,
            protected_secret_titles=protected_titles,
        )

        # 写入 MainAgentWorkSpace/Worldbook/ 时自动清理 ST 冗余 Frontmatter 并剔除单汉字泛词
        dropped_single_cjk: list[str] = []
        if rel_path.startswith(_MAIN_WORLDBOOK_PREFIX):
            slug_stem = rel_path[len(_MAIN_WORLDBOOK_PREFIX) :]
            slug_stem = slug_stem[:-3] if slug_stem.lower().endswith(".md") else slug_stem
            content, dropped_single_cjk = sanitize_main_worldbook_markdown(content, slug_stem)

        draft = ArchitectDraftFileRecord(
            session_id=session_id,
            rel_path=rel_path,
            base_content=existing.base_content if existing is not None else None,
            draft_content=content,
            source_type=source_type,
            review_status="pending",
            is_locked=False,
            is_deleted=False,
            summary=summary or (existing.summary if existing is not None else ""),
        )
        await self._save_draft(draft)

        short = rel_path.rsplit("/", 1)[-1]
        result_payload: dict[str, Any] = {
            "ok": True,
            "rel_path": rel_path,
            "source_type": source_type,
            "char_count": len(content),
            "summary": draft.summary,
        }
        if dropped_single_cjk:
            result_payload["dropped_single_char_keywords"] = dropped_single_cjk
        return ArchitectToolExecutionOutcome(
            result_text=json.dumps(result_payload, ensure_ascii=False),
            label=f"已更新 {short}",
            target_path=rel_path,
            summary=draft.summary or f"写入 {len(content)} 字",
            changed_paths=[rel_path],
        )

    async def _save_draft(self, draft: ArchitectDraftFileRecord) -> None:
        fields = {}
        if draft.rel_path == "card.yaml":
            fields = await greeting_fields_from_yaml(self.repo, draft.session_id, draft.draft_content)
        await self.repo.upsert_architect_draft_file(draft)
        await self.repo.update_architect_session_fields(draft.session_id, has_dirty_changes=True, **fields)
        await self._broadcast_draft_update(
            session_id=draft.session_id, changed_paths=[draft.rel_path], greetings_updated=bool(fields),
        )

    async def _tool_patch_draft_file(
        self,
        session_id: str,
        args: dict[str, Any],
    ) -> ArchitectToolExecutionOutcome:
        rel_path = validate_draft_rel_path(str(args.get("rel_path") or ""))
        old_text = args.get("old_text")
        new_text = args.get("new_text")
        if not isinstance(old_text, str) or not old_text:
            raise DraftValidationError("patch_draft_file 的 old_text 必须为非空字符串")
        if not isinstance(new_text, str):
            raise DraftValidationError("patch_draft_file 的 new_text 必须为字符串")
        summary = str(args.get("summary") or "").strip()[:240]

        existing = await self.repo.get_architect_draft_file(session_id, rel_path)
        if existing is None or existing.is_deleted:
            raise FileNotFoundError(f"草稿文件不存在或已标记删除: {rel_path}")
        if existing.is_locked:
            raise DraftLockedError(
                f"草稿文件 {rel_path} 当前处于锁定保护状态（is_locked=true），禁止修改。"
            )

        occurrences = existing.draft_content.count(old_text)
        if occurrences == 0:
            raise DraftValidationError(
                f"未在 {rel_path} 中找到精确匹配的 old_text，请先调用 read_draft_file 确认最新内容"
            )
        if occurrences > 1:
            raise DraftValidationError(
                f"old_text 在 {rel_path} 中匹配到 {occurrences} 处，存在歧义，请提供更长上下文确保唯一匹配"
            )

        updated_content = existing.draft_content.replace(old_text, new_text, 1)
        schema_content = (
            await self._get_draft_schema_content(session_id)
            if rel_path == "State/current.json"
            else None
        )
        protected_titles = (
            await self._get_protected_secret_titles(session_id)
            if rel_path in _MAIN_CORE_PATHS
            else None
        )
        validate_draft_content(
            rel_path,
            updated_content,
            existing_schema_content=schema_content,
            protected_secret_titles=protected_titles,
        )
        if rel_path.startswith(_MAIN_WORLDBOOK_PREFIX):
            slug_stem = rel_path[len(_MAIN_WORLDBOOK_PREFIX) :]
            slug_stem = slug_stem[:-3] if slug_stem.lower().endswith(".md") else slug_stem
            updated_content, _ = sanitize_main_worldbook_markdown(updated_content, slug_stem)

        next_source_type: ArchitectSourceType = (
            "ai_supplemented"
            if existing.source_type in ("existing", "manual")
            else existing.source_type
        )
        draft = existing.model_copy(
            update={
                "draft_content": updated_content,
                "source_type": next_source_type,
                "review_status": "pending",
                "summary": summary or existing.summary,
            }
        )
        await self._save_draft(draft)

        short = rel_path.rsplit("/", 1)[-1]
        return ArchitectToolExecutionOutcome(
            result_text=json.dumps(
                {
                    "ok": True,
                    "rel_path": rel_path,
                    "char_count": len(updated_content),
                    "summary": draft.summary,
                },
                ensure_ascii=False,
            ),
            label=f"已局部修改 {short}",
            target_path=rel_path,
            summary=draft.summary or f"局部替换完成（现 {len(updated_content)} 字）",
            changed_paths=[rel_path],
        )

    async def _tool_delete_draft_file(
        self,
        session_id: str,
        args: dict[str, Any],
    ) -> ArchitectToolExecutionOutcome:
        rel_path = validate_draft_rel_path(str(args.get("rel_path") or ""))
        if rel_path == "card.yaml":
            raise DraftValidationError("不能删除 card.yaml")
        summary = str(args.get("summary") or "").strip()[:240]

        existing = await self.repo.get_architect_draft_file(session_id, rel_path)
        if existing is None:
            raise FileNotFoundError(f"草稿文件不存在: {rel_path}")
        if existing.is_locked:
            raise DraftLockedError(
                f"草稿文件 {rel_path} 当前处于锁定保护状态（is_locked=true），禁止删除。"
            )

        updated = existing.model_copy(
            update={
                "is_deleted": True,
                "summary": summary or existing.summary or "已标记删除",
            }
        )
        await self.repo.upsert_architect_draft_file(updated)
        await self.repo.update_architect_session_fields(session_id, has_dirty_changes=True)
        await self._broadcast_draft_update(session_id=session_id, deleted_paths=[rel_path])

        short = rel_path.rsplit("/", 1)[-1]
        return ArchitectToolExecutionOutcome(
            result_text=json.dumps(
                {"ok": True, "rel_path": rel_path, "is_deleted": True, "summary": updated.summary},
                ensure_ascii=False,
            ),
            label=f"已标记删除 {short}",
            target_path=rel_path,
            summary=updated.summary,
            deleted_paths=[rel_path],
        )

    async def _tool_classify_worldbook_entries(
        self,
        session_id: str,
        args: dict[str, Any],
    ) -> ArchitectToolExecutionOutcome:
        decisions = args.get("decisions")
        if not isinstance(decisions, list) or not decisions:
            raise DraftValidationError("classify_worldbook_entries 必须提供非空 decisions 数组")

        all_files = await self.repo.list_architect_draft_files(session_id)
        by_path = {f.rel_path: f for f in all_files}
        # 建立大小写不敏感索引以兼容模型微调大小写
        lower_path_map = {f.rel_path.lower(): f.rel_path for f in all_files}

        changed_paths: list[str] = []
        deleted_paths: list[str] = []
        applied_counts: dict[str, int] = {
            "unlock_to_main": 0,
            "keep_back_only": 0,
            "merged_delete": 0,
            "discard_garbage": 0,
        }
        errors: list[str] = []

        for item in decisions:
            if not isinstance(item, dict):
                errors.append("存在非对象格式的决策项")
                continue
            raw_slug = str(item.get("slug") or "").strip()
            action = str(item.get("action") or "").strip()
            reason = str(item.get("reason") or "").strip()[:240]

            if action not in VALID_WORLDBOOK_ACTIONS:
                errors.append(f"词条 {raw_slug!r} 的 action 无效: {action!r}")
                continue
            try:
                slug = _normalize_worldbook_slug_arg(raw_slug)
            except DraftValidationError as exc:
                errors.append(str(exc))
                continue

            back_rel = f"{_BACK_WORLDBOOK_PREFIX}{slug}.md"
            main_rel = f"{_MAIN_WORLDBOOK_PREFIX}{slug}.md"
            actual_back_rel = lower_path_map.get(back_rel.lower(), back_rel)
            actual_main_rel = lower_path_map.get(main_rel.lower(), main_rel)

            back_rec = by_path.get(actual_back_rel)
            main_rec = by_path.get(actual_main_rel)

            if back_rec is None and main_rec is None:
                errors.append(f"未找到世界书词条: {slug}")
                continue

            if any(rec is not None and rec.is_locked for rec in (main_rec, back_rec)):
                errors.append(f"词条 {slug!r} 有已锁定的副本，未修改")
                continue

            if action == "unlock_to_main":
                # 一个已收回的前台版仍是公开资料的来源，不能因再次点解封而曝光幕后版。
                source_rec = main_rec or back_rec
                assert source_rec is not None
                if _MVU_FORBIDDEN_WORLDBOOK_NAME_RE.search(slug) or _ST_MACRO_OR_EJS_RE.search(
                    source_rec.draft_content
                ):
                    errors.append(
                        f"词条 {slug!r} 属于 MVU 变量/宏垃圾条目，严禁 unlock_to_main，请改用 discard_garbage 删除。"
                    )
                    continue
                if _BARE_PLACEHOLDER_RE.search(source_rec.draft_content):
                    errors.append(
                        f"词条 {slug!r} 正文仍残留未净化的 {{{{user}}}}/{{{{char}}}} 占位符，禁止直接解封至 Main；"
                        "请先调用 patch_draft_file 或 upsert_draft_file 将占位符替换为自然称谓后再执行 unlock_to_main。"
                    )
                    continue

                if back_rec is not None:
                    if back_rec.is_locked:
                        errors.append(f"词条 {actual_back_rel} 已锁定，跳过")
                        continue
                    updated_back = back_rec.model_copy(
                        update={
                            "is_deleted": False,
                            "summary": reason or back_rec.summary or "已路由：双端解封",
                        }
                    )
                    await self.repo.upsert_architect_draft_file(updated_back)
                    by_path[actual_back_rel] = updated_back
                    if actual_back_rel not in changed_paths:
                        changed_paths.append(actual_back_rel)

                # 沿用已有文件大小写，避免在大小写敏感文件系统上创建另一份。
                canonical_slug_file = actual_back_rel.rsplit("/", 1)[-1]
                target_main_rel = actual_main_rel if main_rec else f"{_MAIN_WORLDBOOK_PREFIX}{canonical_slug_file}"
                existing_target_main = by_path.get(target_main_rel)
                cleaned_main_md, dropped_kws = sanitize_main_worldbook_markdown(
                    source_rec.draft_content, slug
                )
                extra_kw_note = (
                    f"（已自动移除过泛单字词: {', '.join(dropped_kws)}）" if dropped_kws else ""
                )
                new_main = ArchitectDraftFileRecord(
                    session_id=session_id,
                    rel_path=target_main_rel,
                    base_content=(
                        existing_target_main.base_content
                        if existing_target_main is not None
                        else None
                    ),
                    draft_content=cleaned_main_md,
                    source_type="converted",
                    review_status="approved",
                    is_locked=False,
                    is_deleted=False,
                    summary=(reason or "公开设定，初始解封至演员侧世界书") + extra_kw_note,
                )
                await self.repo.upsert_architect_draft_file(new_main)
                by_path[target_main_rel] = new_main
                lower_path_map[target_main_rel.lower()] = target_main_rel
                if target_main_rel not in changed_paths:
                    changed_paths.append(target_main_rel)
                applied_counts["unlock_to_main"] += 1

            elif action == "keep_back_only":
                if main_rec is not None:
                    back_rec = retained_worldbook_copy(main_rec, back_rec, actual_back_rel)
                if back_rec is not None:
                    updated_back = back_rec.model_copy(
                        update={
                            "is_deleted": False,
                            "summary": reason or back_rec.summary or "仅导演侧保留（剧透/后期设定）",
                        }
                    )
                    await self.repo.upsert_architect_draft_file(updated_back)
                    by_path[actual_back_rel] = updated_back
                    lower_path_map[actual_back_rel.lower()] = actual_back_rel
                    if actual_back_rel not in changed_paths:
                        changed_paths.append(actual_back_rel)
                if main_rec is not None:
                    updated_main = main_rec.model_copy(
                        update={
                            "is_deleted": True,
                            "summary": reason or "仅导演侧保留，已从演员侧移除",
                        }
                    )
                    await self.repo.upsert_architect_draft_file(updated_main)
                    by_path[actual_main_rel] = updated_main
                    if actual_main_rel not in deleted_paths:
                        deleted_paths.append(actual_main_rel)
                applied_counts["keep_back_only"] += 1

            else:
                # merged_delete / discard_garbage
                default_reason = (
                    "已完整融入常驻核心人设文件"
                    if action == "merged_delete"
                    else "前端/残余无效词条已剔除"
                )
                note = reason or default_reason
                targets: list[tuple[str, ArchitectDraftFileRecord | None]] = [
                    (actual_back_rel, back_rec),
                    (actual_main_rel, main_rec),
                ]
                # 保护性防误删：执行 merged_delete 清理旧 Back 原件时，若 Main 侧已存在独立重写/定制的活跃副本，
                # 严禁静默连带删掉 Main 副本，只删 Back 并在提示中说明（需要删除 Main 请显式调用 delete_draft_file）。
                if (
                    action == "merged_delete"
                    and back_rec is not None
                    and main_rec is not None
                    and not main_rec.is_deleted
                    and main_rec.draft_content.strip()
                    and main_rec.draft_content.strip() != back_rec.draft_content.strip()
                ):
                    targets = [(actual_back_rel, back_rec)]
                    errors.append(
                        f"已删除 {actual_back_rel}，但保留了独立编写的 {actual_main_rel}（内容与 Back 原件不同，防误删）；"
                        "若确实也要删除 Main 副本，请显式调用 delete_draft_file。"
                    )

                for target_rel, target_rec in targets:
                    if target_rec is None:
                        continue
                    if target_rec.is_locked:
                        errors.append(f"词条 {target_rel} 已锁定，禁止删除")
                        continue
                    updated_rec = target_rec.model_copy(
                        update={"is_deleted": True, "summary": note}
                    )
                    await self.repo.upsert_architect_draft_file(updated_rec)
                    by_path[target_rel] = updated_rec
                    if target_rel not in deleted_paths:
                        deleted_paths.append(target_rel)
                applied_counts[action] += 1

        total_applied = sum(applied_counts.values())
        if total_applied > 0:
            await self.repo.update_architect_session_fields(session_id, has_dirty_changes=True)
            await self._broadcast_draft_update(
                session_id=session_id,
                changed_paths=changed_paths,
                deleted_paths=deleted_paths,
            )

        summary_str = (
            f"解封双端 {applied_counts['unlock_to_main']} 条，"
            f"仅留导演 {applied_counts['keep_back_only']} 条，"
            f"合并删除 {applied_counts['merged_delete']} 条，"
            f"剔除垃圾 {applied_counts['discard_garbage']} 条"
        )
        return ArchitectToolExecutionOutcome(
            result_text=json.dumps(
                {
                    "ok": total_applied > 0 or not errors,
                    "applied_total": total_applied,
                    "counts": applied_counts,
                    "errors": errors,
                },
                ensure_ascii=False,
            ),
            is_error=(total_applied == 0 and bool(errors)),
            label=f"已完成 {total_applied} 条世界书分层",
            target_path="worldbook",
            summary=summary_str,
            changed_paths=changed_paths,
            deleted_paths=deleted_paths,
        )

    async def _tool_update_greetings(
        self,
        session_id: str,
        args: dict[str, Any],
    ) -> ArchitectToolExecutionOutcome:
        raw_list = args.get("greetings")
        if not isinstance(raw_list, list):
            raise DraftValidationError("update_greetings 的 greetings 必须为数组")

        session = await self.repo.get_active_architect_session()
        if session is None or session.id != session_id:
            raise FileNotFoundError("构建师会话不存在")

        old_by_idx: dict[int, dict[str, Any]] = {}
        for pos, item in enumerate(session.greetings):
            if isinstance(item, dict):
                old_idx = item.get("index", pos)
                if isinstance(old_idx, int):
                    old_by_idx[old_idx] = item

        normalized_greetings: list[dict[str, Any]] = []
        for pos, item in enumerate(raw_list):
            if not isinstance(item, dict):
                raise DraftValidationError(f"greetings[{pos}] 必须为对象")
            cleaned = str(item.get("cleaned_text") or "").strip()
            if cleaned and (_BARE_PLACEHOLDER_RE.search(cleaned) or _ST_MACRO_OR_EJS_RE.search(cleaned)):
                raise DraftValidationError(
                    f"greetings[{pos}].cleaned_text 仍含未净化的 {{{{user}}}}/{{{{char}}}} 占位符或 ST 宏标签，请先替换为自然人称后再提交。"
                )
            old_match = old_by_idx.get(item.get("index", pos), {}) if isinstance(item.get("index", pos), int) else {}
            raw_text = (
                str(item["raw_text"])
                if isinstance(item.get("raw_text"), str)
                else str(old_match.get("raw_text", cleaned))
            )
            label = (
                str(item.get("label") or "").strip()
                or str(old_match.get("label") or "").strip()
                or ("主开场白" if pos == 0 else f"备用开场白 #{pos}")
            )
            raw_notes = item.get("strip_notes")
            if isinstance(raw_notes, list):
                strip_notes = [str(n).strip() for n in raw_notes if str(n).strip()]
            else:
                strip_notes = list(old_match.get("strip_notes") or [])
            was_cleaned = cleaned != raw_text.replace("\r\n", "\n").replace("\r", "\n").strip()
            normalized_greetings.append(
                {
                    "index": pos,
                    "label": label,
                    "raw_text": raw_text,
                    "cleaned_text": cleaned,
                    "was_cleaned": was_cleaned,
                    "strip_notes": strip_notes,
                }
            )

        selected_greeting: str | None
        if "selected_index" in args:
            sel_idx = args.get("selected_index")
            if sel_idx is None:
                selected_greeting = None
            else:
                if not isinstance(sel_idx, int) or sel_idx < 0 or sel_idx >= len(normalized_greetings):
                    raise DraftValidationError(
                        f"selected_index 超出范围: {sel_idx!r}（候选总数: {len(normalized_greetings)}）"
                    )
                selected_greeting = normalized_greetings[sel_idx]["cleaned_text"] or None
        else:
            selected_greeting = (
                normalized_greetings[0]["cleaned_text"] or None
                if normalized_greetings
                else None
            )

        changed_yaml = await sync_draft_yaml(self.repo, session_id, selected=selected_greeting)
        await self.repo.update_architect_session_fields(
            session_id,
            greetings=normalized_greetings,
            selected_greeting=selected_greeting,
            has_dirty_changes=True,
        )
        await self._broadcast_draft_update(
            session_id=session_id, greetings_updated=True, changed_paths=["card.yaml"] if changed_yaml else [],
        )

        return ArchitectToolExecutionOutcome(
            result_text=json.dumps(
                {
                    "ok": True,
                    "greetings_count": len(normalized_greetings),
                    "selected_greeting_length": len(selected_greeting or ""),
                    "has_selected_greeting": selected_greeting is not None,
                },
                ensure_ascii=False,
            ),
            label=f"已更新 {len(normalized_greetings)} 条候选开场白",
            target_path="greetings",
            summary="已更新候选开场白并同步默认选中项",
            greetings_updated=True,
        )
