"""角色卡构建师核心服务（ArchitectService）：会话生命周期、四阶段 Prompt 调度、流式工具循环与原子落盘。"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import tempfile
from pathlib import Path
from typing import Any

import yaml

from app.architect.st_parser import ParsedSTCard, STParseError, parse_st_upload
from app.architect.tools import (
    _BARE_PLACEHOLDER_RE,
    _ST_MACRO_OR_EJS_RE,
    ArchitectToolExecutor,
    DraftLockedError,
    DraftValidationError,
    audit_draft_workspace,
    build_architect_tool_defs,
    extract_protected_ending_titles,
    extract_worldbook_frontmatter_info,
    greeting_fields_from_yaml,
    retained_worldbook_copy,
    sanitize_main_worldbook_markdown,
    sync_draft_yaml,
    validate_draft_content,
    validate_draft_rel_path,
)
from app.config import Settings
from app.db.models import (
    ArchitectDraftFileRecord,
    ArchitectMode,
    ArchitectReviewStatus,
    ArchitectSessionRecord,
    CardRecord,
    STCardGalleryRecord,
    TurnRecord,
    card_settings_from_yaml,
    new_uuid7,
    now_ts,
    parse_optional_bool,
)
from app.db.repositories import Repository
from app.engine.context_assembler import ensure_frozen_system_prompt
from app.engine.orchestrator import TurnOrchestrator, _read_card_yaml, _validate_card_id
from app.engine.trigger import sample_next_threshold
from app.llm.registry import LLMRegistry, SlotResolutionError
from app.llm.types import (
    AssistantMessage,
    LLMContext,
    Message,
    ResolvedSlot,
    StreamDoneEvent,
    StreamErrorEvent,
    StreamOptions,
    TextBlock,
    TextDeltaEvent,
    ThinkingBlock,
    ThinkingDeltaEvent,
    ToolCallBlock,
    ToolResultMessage,
    Usage,
    UserMessage,
)
from app.llm.utils import parse_json_with_repair
from app.narrative import role_fields
from app.sandbox.skill_loader import sync_shared_symlinks
from app.sandbox.vfs import AgentRole, VFSThreatDetectedError
from app.state.schema import (
    StateCurrent,
    StateSchema,
    build_initial_state_current,
    load_card_state_current,
    load_card_state_schema,
    validate_owner_migration,
)
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MAX_MEDIA_IMAGE_BYTES, MediaWorker, _detect_magic_image_mime

logger = logging.getLogger(__name__)

# 单轮构建师对话最大工具循环步数（满足大卡核心人设撰写与大世界书批量分层）
MAX_ARCHITECT_TOOL_STEPS = 36
# 载入已有角色卡进行二次改造时的单文件最大字节数（2MB）
MAX_REFACTOR_LOAD_BYTES = 2 * 1024 * 1024
# 阶段 3 每次提供给模型的世界书目录摘要批大小
WORLDBOOK_PROMPT_BATCH_SIZE = 40
# 阶段 4 独立只读 Critic 审查超时（秒）与最多保留条数（兼容深度思考模型审查大卡所需时间）
STAGE4_CRITIC_TIMEOUT_SECONDS = 300.0
MAX_STAGE4_CRITIC_FINDINGS = 8

STAGE4_CRITIC_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "findings": {
            "type": "array",
            "description": "仅列出高置信度、切实影响游玩的语义缺陷；若无重大问题请返回空数组",
            "items": {
                "type": "object",
                "properties": {
                    "severity": {
                        "type": "string",
                        "enum": ["high", "medium"],
                    },
                    "category": {
                        "type": "string",
                        "description": "遗漏设定 | 前台剧透 | 矛盾脑补 | 机制错位 | 状态不一致 | 游玩引导与防死锁",
                    },
                    "file": {
                        "type": "string",
                        "description": "涉及的目标草稿路径（如 MainAgentWorkSpace/SOUL.md 或 card.yaml）",
                    },
                    "issue": {
                        "type": "string",
                        "description": "简洁明确指出具体缺陷与原卡依据（不超过 120 字）",
                    },
                    "suggestion": {
                        "type": "string",
                        "description": "具体可执行的最小修改方案（不超过 100 字）",
                    },
                },
                "required": ["severity", "category", "file", "issue", "suggestion"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["findings"],
    "additionalProperties": False,
}

STAGE4_CRITIC_SYSTEM_PROMPT = (
    "你是 Traveler 角色卡构建系统的独立只读质量审查官（Critic）。\n"
    "你的任务是站在客观第三方视角，对照【原卡素材】逐项核查【当前草稿】，只揪出高置信度、切实影响游玩的真实缺陷（宁缺毋滥，没有硬伤就返回空数组）。\n"
    "重点审查以下 6 个维度：\n"
    "1. 【遗漏设定】：原卡 description / system_prompt / post_history_instructions / 核心世界书中明确强调的人物反应逻辑、节奏铁律（如反派逐一错峰登场、禁止同场混战、慢热边界）、关键关系约束或特殊机制，是否被构建师遗漏未写入对应文件？\n"
    "2. 【前台剧透】：card.yaml（特别是 player.identity，它每轮都会常驻进入 MainAgent System Prompt！）、MainAgentWorkSpace 核心文件或 Main 侧世界书，是否提前泄露了主角不该知道的魂穿真相、前世死因、幕后凶手、未登场暗线人物或第四面墙词（如「原主」）？\n"
    "3. 【矛盾脑补】：草稿是否自行编造了与原卡核心设定冲突的私房钱、道具、人物经历或人际关系？\n"
    "4. 【机制错位】：Traveler 中 BackAgent 的 VIBE/NUDGE/STATE_SHIFT note 是发给前台演员 MainAgent 的演出指导（玩家正常界面看不到、反而演员会读到），且 BackAgent 无权直接修改 State/ 文件（由 StateAgent 自动结算）。检查草稿是否错误地指示导演把上帝视角小剧场/机密档案写进 VIBE note 给玩家看（场外未知暗线的正确做法是建为 State/schema.json 的 hidden=false, visible_to_main=false 字段），或反过来误把单主角视角下视角主角自身的心声/情绪/信任量表设为了 visible_to_main=false 导致前台演员看不见自己的内心状态，或错误要求导演直接修改 State。\n"
    "5. 【状态不一致】：BackAgentWorkSpace/AGENTS.md 或世界书中引用的状态字段名、枚举值、阈值，是否与 State/schema.json 存在不一致或引用不存在字段？\n"
    "6. 【游玩引导与防死锁】：站在“玩家没有上帝视角、看不到幕后世界书和隐藏条件”的真实游玩立场审查：\n"
    "   - card.yaml 的 `player_brief`（仅给玩家与导演看、不进 MainAgent）是否缺失或信息不足，导致玩家开局不知道自己是谁/现实约束（如穷困、身体状态、基础关系网）/故事前提而无目的闲聊或设定穿帮？同时核查 `player_brief` 是否越界剧透了主角保密过去、幕后反派剧本或隐藏结局！\n"
    "   - State/schema.json 是否因卡制宜贴合题材（不硬套无关模板），且玩家本人贴身可感知的基础约束（如现金余额、生计、自身伤势/躯壳状态）是否合理设为 `hidden: false`（而非被误藏导致玩家无感知）？\n"
    "   - BackAgentWorkSpace/AGENTS.md 是否过度消极（如写“能不出手就不出手 / 绝大多数轮次 PASS / 玩家不主动碰就不推”），导致纯靠玩家硬推剧情？\n"
    "   - card.yaml 的 trigger_config 是否间隔过疏（如 min_turns>=6 或 max_turns>=10），或 keywords/regexes 全是玩家无上帝视角不可能在早期说出的后期剧透词、缺少正常日常转折触发词？\n"
    "   - 条件事件与阶段跃迁是否存在闭环死锁（如所有暗线/事件都依赖二幕，却没有明确由导演或日常推进进入二幕的入口，或把唯一入口绑死在极窄巧合动作上）？\n"
    "   - MainAgentWorkSpace/AGENTS.md 是否误写“宁短不拖 / 尽量简短”等压制篇幅的指令（短信/聊天体等短对话特色卡除外），导致对话越写越短？\n"
    "严禁吹毛求疵，严禁对合理文学润色挑刺。仅输出符合 Schema 的严格 JSON 对象。"
)

STAGE4_CRITIC_SELF_CHECK_SYSTEM_PROMPT = (
    "你是 Traveler 角色卡构建系统的独立只读质量审查官（Critic）。\n"
    "当前会话为原创新建或二次改造角色卡（无外部酒馆原卡素材）。请站在客观第三方与真实游玩视角，审查【当前草稿】自身的结构自洽性，只揪出高置信度、切实影响游玩的真实缺陷（宁缺毋滥，没有硬伤就返回空数组）。\n"
    "重点审查以下 4 个维度：\n"
    "1. 【前台剧透】：card.yaml（特别是 player.identity，它每轮都会常驻进入 MainAgent System Prompt）、MainAgentWorkSpace 核心文件或 Main 侧世界书，是否提前泄露了主角不该知道的魂穿真相、前世死因、幕后凶手、未登场暗线人物或第四面墙词（如「原主」）？\n"
    "2. 【机制错位】：Traveler 中 BackAgent 的 VIBE/NUDGE/STATE_SHIFT note 是发给前台演员 MainAgent 的演出指导（玩家正常界面看不到、反而演员会读到），且 BackAgent 无权直接修改 State/ 文件（由 StateAgent 自动结算）。检查草稿是否错误地指示导演把上帝视角小剧场/机密档案写进 VIBE note 给玩家看（场外未知暗线的正确做法是建为 State/schema.json 的 hidden=false, visible_to_main=false 字段），或反过来误把单主角视角下视角主角自身的心声/情绪/信任量表设为了 visible_to_main=false 导致前台演员失明，或错误要求导演直接修改 State，或 State/schema.json 的 update_rule 误写“由导演层推进”导致 StateAgent 不敢结算？\n"
    "3. 【状态不一致】：BackAgentWorkSpace/AGENTS.md 或世界书中引用的状态字段名、枚举值、阈值，是否与 State/schema.json 存在不一致或引用不存在字段？\n"
    "4. 【游玩引导与防死锁】：站在“玩家没有上帝视角、看不到幕后世界书和隐藏条件”的真实游玩立场审查：\n"
    "   - card.yaml 的 `player_brief`（仅给玩家与导演看、不进 MainAgent）是否缺失或漏掉关键初始处境/已知关系，或越界剧透了主角保密过去/幕后暗线？\n"
    "   - State/schema.json 是否因卡制宜，且玩家本人贴身可感知的基础约束（如余额、生计、自身伤势/状态）是否合理对玩家可见（`hidden: false`）？\n"
    "   - BackAgentWorkSpace/AGENTS.md 是否过度消极（如写“能不出手就不出手 / 绝大多数轮次 PASS / 玩家不主动碰就不推”），导致纯靠玩家硬推剧情？\n"
    "   - card.yaml 的 trigger_config 是否间隔过疏（如 min_turns>=6 或 max_turns>=10），或 keywords/regexes 全是玩家无上帝视角不可能在早期说出的后期剧透词、缺少正常日常转折触发词？\n"
    "   - 条件事件与阶段跃迁是否存在闭环死锁（如所有暗线/事件都依赖二幕，却没有明确由导演或日常推进进入二幕的入口，或把唯一入口绑死在极窄巧合动作上）？\n"
    "   - MainAgentWorkSpace/AGENTS.md 是否误写“宁短不拖 / 尽量简短”等压制篇幅的指令（短信/聊天体等短对话特色卡除外），导致对话越写越短？\n"
    "严禁吹毛求疵，严禁对合理文学润色挑刺。仅输出符合 Schema 的严格 JSON 对象。"
)

_SAFE_CARD_ID_RE = re.compile(r"[^A-Za-z0-9_\u4e00-\u9fff-]+")
_WINDOWS_RESERVED_CARD_IDS: frozenset[str] = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)
_BACK_WB_PREFIX = "BackAgentWorkSpace/Worldbook/"
_MAIN_WB_PREFIX = "MainAgentWorkSpace/Worldbook/"


class ArchitectError(RuntimeError):
    """构建师服务基础业务异常。"""


class ArchitectNotFoundError(LookupError):
    """构建师会话、草稿文件或目标角色卡不存在时抛出。"""


class ArchitectValidationError(ValueError):
    """参数不合法、解析失败、模型未配置或校验不通过时抛出。"""


class ArchitectLockedError(PermissionError):
    """尝试修改或删除已锁定保护文件时抛出。"""


class ArchitectConflictError(ArchitectError):
    """脏草稿覆写保护或二次改造乐观锁冲突时抛出（携带结构化 detail 字典）。"""

    def __init__(self, detail: dict[str, Any]) -> None:
        super().__init__(str(detail.get("message") or "操作发生冲突"))
        self.detail = detail


def _empty_usage() -> dict[str, Any]:
    """返回零值 Token 计量字典。"""
    return {
        "input": 0,
        "output": 0,
        "cache_read": 0,
        "cache_write": 0,
        "cache_write_1h": 0,
        "reasoning": 0,
        "total_tokens": 0,
        "cost": 0.0,
    }


def _accumulate_usage(acc: dict[str, Any], usage: Usage | dict[str, Any] | None) -> None:
    """累加单次流式调用的 Token 与费用统计。"""
    if usage is None:
        return
    data = usage.model_dump() if isinstance(usage, Usage) else dict(usage)
    for k in ("input", "output", "cache_read", "cache_write", "cache_write_1h", "reasoning", "total_tokens"):
        acc[k] = int(acc.get(k, 0)) + int(data.get(k, 0) or 0)
    acc["cost"] = round(float(acc.get("cost", 0.0)) + float(data.get("cost", 0.0) or 0.0), 8)


def _is_memory_path(rel_path: str) -> bool:
    """USER.md 与长期、每日记忆同属动态资料，二次改造均需明确解锁。"""
    workspace, _, path = rel_path.partition("/")
    return workspace in ("MainAgentWorkSpace", "BackAgentWorkSpace") and (
        path.lower() == "user.md" or path.lower().startswith("memories/")
    )


def _sanitize_card_id_candidate(raw_name: str) -> str:
    """将角色卡名称或建议标识清洗为安全合法的目录名候选。"""
    cleaned = _SAFE_CARD_ID_RE.sub("_", (raw_name or "").strip())
    cleaned = re.sub(r"_+", "_", cleaned).strip("._- ")
    if not cleaned:
        cleaned = "Card"
    if len(cleaned) > 48:
        cleaned = cleaned[:48].rstrip("._- ") or "Card"
    if cleaned.split(".", 1)[0].upper() in _WINDOWS_RESERVED_CARD_IDS:
        cleaned = f"{cleaned}_card"
    return cleaned


def _atomic_write_bytes(target: Path, data: bytes) -> None:
    """原子写入二进制文件（先写临时文件刷盘再 os.replace）。"""
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=str(target.parent),
            prefix=f".{target.name}.",
            suffix=".tmp",
            delete=False,
        ) as fp:
            tmp_path = Path(fp.name)
            fp.write(data)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(str(tmp_path), str(target))
        tmp_path = None
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def _extract_state_enabled_from_drafts(
    session: ArchitectSessionRecord,
    drafts: list[ArchitectDraftFileRecord],
) -> bool:
    """从草稿 card.yaml 或会话 blueprint 解析当前角色卡的状态追踪开关状态。"""
    for f in drafts:
        if f.rel_path == "card.yaml" and not f.is_deleted:
            try:
                loaded = yaml.safe_load(f.draft_content)
            except yaml.YAMLError:
                loaded = None
            if isinstance(loaded, dict) and isinstance(loaded.get("state_config"), dict):
                if "enabled" in loaded["state_config"]:
                    return bool(loaded["state_config"]["enabled"])
    if "state_enabled" in session.blueprint:
        return bool(session.blueprint["state_enabled"])
    return True


def _serialize_draft_meta(rec: ArchitectDraftFileRecord) -> dict[str, Any]:
    """序列化单条草稿文件元数据（对齐前后端锁定契约 ArchitectDraftFileMeta）。"""
    has_base = rec.base_content is not None
    is_modified = (has_base and rec.draft_content != rec.base_content) or rec.is_deleted
    return {
        "rel_path": rec.rel_path,
        "source_type": rec.source_type,
        "review_status": rec.review_status,
        "is_locked": rec.is_locked,
        "is_deleted": rec.is_deleted,
        "summary": rec.summary or "",
        "char_count": len(rec.draft_content),
        "has_base_content": has_base,
        "is_modified_from_base": is_modified,
        "updated_at": rec.updated_at,
    }


def _serialize_draft_detail(rec: ArchitectDraftFileRecord) -> dict[str, Any]:
    """序列化单条草稿文件完整详情（对齐 ArchitectDraftFileDetail）。"""
    return {
        **_serialize_draft_meta(rec),
        "base_content": rec.base_content,
        "draft_content": rec.draft_content,
    }


def _build_worldbook_views(
    drafts: list[ArchitectDraftFileRecord],
) -> list[dict[str, Any]]:
    """按 slug 聚合双工作区世界书草稿，输出前端世界书解封勾选面板数据结构。"""
    back_map: dict[str, ArchitectDraftFileRecord] = {}
    main_map: dict[str, ArchitectDraftFileRecord] = {}
    slug_order: list[str] = []
    seen: set[str] = set()

    for f in drafts:
        if f.is_deleted:
            continue
        if f.rel_path.startswith(_BACK_WB_PREFIX) and f.rel_path.lower().endswith(".md"):
            slug = f.rel_path[len(_BACK_WB_PREFIX) : -3]
            if "/" not in slug:
                back_map[slug] = f
                if slug not in seen:
                    seen.add(slug)
                    slug_order.append(slug)
        elif f.rel_path.startswith(_MAIN_WB_PREFIX) and f.rel_path.lower().endswith(".md"):
            slug = f.rel_path[len(_MAIN_WB_PREFIX) : -3]
            if "/" not in slug:
                main_map[slug] = f
                if slug not in seen:
                    seen.add(slug)
                    slug_order.append(slug)

    entries: list[dict[str, Any]] = []
    for slug in slug_order:
        back_rec = back_map.get(slug)
        main_rec = main_map.get(slug)
        primary = back_rec or main_rec
        assert primary is not None
        meta = extract_worldbook_frontmatter_info(primary.draft_content, slug)
        entries.append(
            {
                "slug": slug,
                "title": meta["title"],
                "keywords": meta["keywords"],
                "constant": bool(meta["constant"]),
                "in_back": back_rec is not None,
                "in_main": main_rec is not None,
                "back_path": f"{_BACK_WB_PREFIX}{slug}.md",
                "main_path": f"{_MAIN_WB_PREFIX}{slug}.md" if main_rec is not None else None,
                "source_type": primary.source_type,
                "review_status": primary.review_status,
                "char_count": len(primary.draft_content),
                "preview": meta["preview"],
            }
        )
    return entries


def _find_selected_greeting_index(
    greetings: list[dict[str, Any]],
    selected_greeting: str | None,
) -> int | None:
    """根据当前选中的开场白文本反查候选列表索引。"""
    if selected_greeting is None:
        return None
    for idx, item in enumerate(greetings):
        if isinstance(item, dict) and item.get("cleaned_text") == selected_greeting:
            raw_idx = item.get("index", idx)
            return int(raw_idx) if isinstance(raw_idx, int) else idx
    return None


class ArchitectService:
    """角色卡构建师全生命周期服务：草稿管理、四阶段流式工具调用与双分支原子落盘。"""

    def __init__(
        self,
        *,
        settings: Settings,
        repo: Repository,
        llm_registry: LLMRegistry,
        orchestrator: TurnOrchestrator,
        media_worker: MediaWorker,
        ws_manager: WSManager,
        scheduler: Any | None = None,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.llm_registry = llm_registry
        self.orchestrator = orchestrator
        self.media_worker = media_worker
        self.ws_manager = ws_manager
        self.scheduler = scheduler
        self.tool_executor = ArchitectToolExecutor(repo=repo, ws_manager=ws_manager)

        self.mutation_lock = asyncio.Lock()
        self._chat_lock = asyncio.Lock()
        self._is_generating: bool = False
        self._abort_event: asyncio.Event | None = None
        self._active_chat_task: asyncio.Task[Any] | None = None

    @property
    def temp_dir(self) -> Path:
        """构建师受控临时目录（存放未落盘的候选头像）。"""
        return (self.settings.data_dir / "architect_tmp").resolve()

    @property
    def is_generating(self) -> bool:
        """当前构建师是否正在流式生成中。"""
        return self._is_generating

    # =========================================================================
    # 临时头像管理与序列化
    # =========================================================================

    def _safe_unlink_temp_avatar(self, avatar_temp_path: str | None) -> bool:
        """仅当路径位于受控 architect_tmp 目录下时执行安全删除，防止误删外部文件。"""
        if not avatar_temp_path:
            return False
        try:
            target = Path(avatar_temp_path).resolve()
            root = self.temp_dir
            target.relative_to(root)
        except (ValueError, OSError):
            return False
        if target.is_file():
            try:
                target.unlink()
                return True
            except OSError as exc:
                logger.warning("清理构建师临时头像失败 (%s): %s", target, exc)
        return False

    def _save_temp_avatar_bytes(self, data: bytes) -> tuple[str, str]:
        """校验图片体积与真实文件魔数，原子保存至受控临时目录并返回 (abs_path, mime_type)。"""
        if not data:
            raise ArchitectValidationError("上传的头像文件不能为空")
        if len(data) > MAX_MEDIA_IMAGE_BYTES:
            raise ArchitectValidationError("头像图片体积超过 20MB 上限")
        mime_type = _detect_magic_image_mime(data)
        if mime_type is None:
            raise ArchitectValidationError("头像文件魔数校验失败，仅支持 PNG/JPEG/WEBP/GIF 图片")
        ext = {
            "image/png": ".png",
            "image/jpeg": ".jpg",
            "image/webp": ".webp",
            "image/gif": ".gif",
        }.get(mime_type, ".png")
        target = (self.temp_dir / f"avatar_{new_uuid7()}{ext}").resolve()
        _atomic_write_bytes(target, data)
        return str(target), mime_type

    async def resolve_avatar_file(self) -> tuple[Path, str]:
        """解析当前会话可预览的候选头像路径与 MIME（优先临时头像，其次改造目标卡现有头像）。"""
        session = await self.repo.get_active_architect_session()
        if session is None:
            raise ArchitectNotFoundError("当前不存在活跃的构建师会话")

        if session.avatar_temp_path:
            try:
                candidate = Path(session.avatar_temp_path).resolve()
                candidate.relative_to(self.temp_dir)
                if candidate.is_file():
                    raw_head = await asyncio.to_thread(lambda: candidate.read_bytes()[:32])
                    mime = _detect_magic_image_mime(raw_head) or "image/png"
                    return candidate, mime
            except (ValueError, OSError):
                pass

        # 回退检查关联角色卡的持久化头像（refactor 或已落盘后）
        if session.target_card_id:
            card = await self.repo.get_card(session.target_card_id)
            if card is not None and card.avatar_media_id:
                asset = await self.repo.get_media_asset(card.avatar_media_id)
                if asset is not None and asset.status == "ready":
                    media_root = self.settings.media_dir.resolve()
                    media_file = (media_root / asset.rel_path).resolve()
                    try:
                        media_file.relative_to(media_root)
                        if media_file.is_file():
                            return media_file, asset.mime_type
                    except ValueError:
                        pass

        raise ArchitectNotFoundError("当前构建师会话尚无候选头像")

    async def _has_previewable_avatar(self, session: ArchitectSessionRecord) -> bool:
        """判断当前会话是否存在可供前端展示的头像。"""
        if session.avatar_temp_path:
            try:
                p = Path(session.avatar_temp_path).resolve()
                p.relative_to(self.temp_dir)
                if p.is_file():
                    return True
            except (ValueError, OSError):
                pass
        if session.target_card_id:
            card = await self.repo.get_card(session.target_card_id)
            if card is not None and card.avatar_media_id:
                asset = await self.repo.get_media_asset(card.avatar_media_id)
                if asset is not None and asset.status == "ready":
                    return True
        return False

    async def serialize_session(
        self,
        session: ArchitectSessionRecord | None,
    ) -> dict[str, Any] | None:
        """将活跃构建师会话及关联草稿/世界书视图完整序列化为前后端锁定契约结构。"""
        if session is None:
            return None
        drafts = await self.repo.list_architect_draft_files(session.id)
        has_avatar = await self._has_previewable_avatar(session)
        avatar_url = f"/api/v1/architect/avatar?v={session.updated_at}" if has_avatar else None
        selected_idx = _find_selected_greeting_index(session.greetings, session.selected_greeting)
        state_enabled = _extract_state_enabled_from_drafts(session, drafts)
        return {
            "id": session.id,
            "revision": session.revision,
            "mode": session.mode,
            "target_card_id": session.target_card_id,
            "base_commit_sha": session.base_commit_sha,
            "stage": session.stage,
            "status": session.status,
            "model_id": session.model_id,
            "player_name": session.player_name,
            "gallery_item_id": session.gallery_item_id,
            "raw_source": session.raw_source,
            "has_avatar": has_avatar,
            "avatar_preview_url": avatar_url,
            "greetings": session.greetings,
            "selected_greeting": session.selected_greeting,
            "selected_greeting_index": selected_idx,
            "messages": session.messages,
            "blueprint": session.blueprint,
            "has_dirty_changes": session.has_dirty_changes,
            "is_generating": self._is_generating,
            "state_enabled": state_enabled,
            "updated_at": session.updated_at,
            "audit": audit_draft_workspace(session, drafts) if session.stage == 4 else None,
            "files": [_serialize_draft_meta(f) for f in drafts],
            "worldbook_entries": _build_worldbook_views(drafts),
        }

    async def get_session_payload(self) -> dict[str, Any]:
        """获取当前唯一活跃构建师会话响应体 `{session: ... | null}`。"""
        session = await self.repo.get_active_architect_session()
        return {"session": await self.serialize_session(session)}

    # =========================================================================
    # 会话启动、配置更新与清理
    # =========================================================================

    def _scan_card_files_for_refactor(self, card_dir: Path) -> list[tuple[str, str]]:
        """扫描已有角色卡目录下的受控文本文件（严格排除 .git、Skills/、符号链接与超大二进制）。"""
        root = card_dir.resolve()
        collected: list[tuple[str, str]] = []

        def _try_add(abs_file: Path, rel_posix: str) -> None:
            try:
                if abs_file.is_symlink():
                    return
                is_junction = getattr(abs_file, "is_junction", None)
                if callable(is_junction) and is_junction():
                    return
                resolved = abs_file.resolve()
                resolved.relative_to(root)
                if not resolved.is_file():
                    return
                if resolved.stat().st_size > MAX_REFACTOR_LOAD_BYTES:
                    return
                raw = resolved.read_bytes()
                if b"\x00" in raw:
                    return
                text = raw.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
                canonical_rel = validate_draft_rel_path(rel_posix)
                collected.append((canonical_rel, text))
            except Exception:
                return

        # 1. card.yaml 与 State/{schema,current}.json
        for fixed_rel in ("card.yaml", "State/schema.json", "State/current.json"):
            candidate = root / fixed_rel
            if candidate.is_file():
                _try_add(candidate, fixed_rel)

        # 2. 双工作区所有受控文本文件（跳过 Skills/ 与 .git）
        for ws_name in ("MainAgentWorkSpace", "BackAgentWorkSpace"):
            ws_dir = root / ws_name
            if not ws_dir.is_dir():
                continue
            for dirpath, dirnames, filenames in os.walk(ws_dir):
                # 原地过滤跳过 Skills 与隐藏元数据目录
                dirnames[:] = sorted(
                    d for d in dirnames if d.lower() not in ("skills", ".git", "__pycache__")
                )
                for fname in sorted(filenames):
                    fpath = Path(dirpath) / fname
                    rel_posix = fpath.relative_to(root).as_posix()
                    _try_add(fpath, rel_posix)

        collected.sort(key=lambda pair: pair[0])
        return collected

    @staticmethod
    def _clean_player_name(raw: str | None) -> str | None:
        """校验并规范化构建师中的 {{user}} 玩家姓名字段，留空返回 None。"""
        cleaned = (raw or "").strip()
        if not cleaned:
            return None
        if len(cleaned) > 96:
            raise ArchitectValidationError("玩家姓名长度不能超过 96 个字符")
        if re.search(r"[\x00-\x1f<>{}]", cleaned):
            raise ArchitectValidationError("玩家姓名不能包含控制符、尖括号或花括号")
        if cleaned in {"我", "你", "您", "他", "她", "主角"}:
            raise ArchitectValidationError("玩家姓名不能使用代词或「主角」，请填写具体称呼或留空")
        return cleaned

    @staticmethod
    def _build_yaml_greetings_payload(
        greetings: list[dict[str, Any]],
        selected_greeting: str | None,
        existing_yaml_greetings: Any = None,
    ) -> tuple[list[dict[str, Any]], int]:
        """从会话开场白列表提取已净化且可用于首聊切换的多开局配置，保留已有 state_overrides。"""
        existing_overrides_by_content: dict[str, dict[str, Any]] = {}
        existing_overrides_by_label: dict[str, dict[str, Any]] = {}
        if isinstance(existing_yaml_greetings, list):
            for item in existing_yaml_greetings:
                if not isinstance(item, dict):
                    continue
                ov = item.get("state_overrides")
                if not isinstance(ov, dict) or not ov:
                    continue
                c = str(item.get("content") or "").strip()
                lbl = str(item.get("label") or "").strip()
                if c:
                    existing_overrides_by_content[c] = ov
                if lbl:
                    existing_overrides_by_label[lbl] = ov

        clean_items: list[dict[str, Any]] = []
        seen_contents: set[str] = set()
        for idx, g in enumerate(greetings):
            if not isinstance(g, dict):
                continue
            content = str(g.get("cleaned_text") or g.get("content") or "").strip()
            if not content or content in seen_contents:
                continue
            if _BARE_PLACEHOLDER_RE.search(content) or _ST_MACRO_OR_EJS_RE.search(content):
                continue
            seen_contents.add(content)
            label = str(g.get("label") or "").strip() or ("主开场白" if idx == 0 else f"备用开场白 #{idx}")
            entry: dict[str, Any] = {"label": label, "content": content}
            ov = g.get("state_overrides")
            if not isinstance(ov, dict) or not ov:
                ov = existing_overrides_by_content.get(content) or existing_overrides_by_label.get(label)
            if isinstance(ov, dict) and ov:
                entry["state_overrides"] = ov
            clean_items.append(entry)

        sel_text = (selected_greeting or "").strip()
        if sel_text and sel_text not in seen_contents:
            if not (_BARE_PLACEHOLDER_RE.search(sel_text) or _ST_MACRO_OR_EJS_RE.search(sel_text)):
                clean_items.insert(0, {"label": "默认开场白", "content": sel_text})

        sel_idx = 0
        if sel_text:
            for i, entry in enumerate(clean_items):
                if entry["content"] == sel_text:
                    sel_idx = i
                    break
        return clean_items, sel_idx

    async def archive_st_card_to_gallery(
        self,
        *,
        file_bytes: bytes,
        filename: str = "",
        card_id: str | None = None,
        parsed_st: ParsedSTCard | None = None,
    ) -> STCardGalleryRecord:
        """将上传的酒馆原始角色卡（PNG/JSON/.charx）持久化归档到画廊并返回记录。"""
        if not file_bytes:
            raise ArchitectValidationError("上传的角色卡文件内容为空")

        sha256_hex = hashlib.sha256(file_bytes).hexdigest()
        existing = await self.repo.get_gallery_item_by_sha256(sha256_hex)
        gallery_root = self.settings.gallery_dir.resolve()
        self.settings.ensure_workspace_layout()

        if existing is not None:
            existing_path = (gallery_root / existing.stored_rel_path).resolve()
            try:
                existing_path.relative_to(gallery_root)
                file_ok = existing_path.is_file()
            except ValueError:
                file_ok = False
            if file_ok:
                if card_id and existing.card_id != card_id:
                    linked = await self.repo.link_gallery_item_to_card(existing.id, card_id)
                    if linked is not None:
                        return linked
                return existing

        local_parsed = parsed_st
        if local_parsed is None:
            try:
                with tempfile.TemporaryDirectory(prefix="gallery_parse_") as td:
                    local_parsed = await asyncio.to_thread(
                        parse_st_upload,
                        file_bytes,
                        filename=filename,
                        temp_dir=Path(td),
                    )
            except STParseError as exc:
                raise ArchitectValidationError(str(exc)) from exc

        source_format = str(local_parsed.source_format or "json").lower()
        ext_map = {
            "png": (".png", "image/png"),
            "charx": (".charx", "application/zip"),
            "json": (".json", "application/json"),
        }
        ext, mime_type = ext_map.get(source_format, (".bin", "application/octet-stream"))
        orig_name = (filename or "").strip() or f"{local_parsed.card_name}{ext}"
        item_id = existing.id if existing is not None else new_uuid7()
        rel_path = f"{item_id}{ext}"
        target_path = (gallery_root / rel_path).resolve()
        target_path.relative_to(gallery_root)
        await asyncio.to_thread(_atomic_write_bytes, target_path, file_bytes)

        fields = local_parsed.raw_source.get("fields") if isinstance(local_parsed.raw_source, dict) else {}
        if not isinstance(fields, dict):
            fields = {}
        raw_tags = fields.get("tags")
        tags = [str(t).strip() for t in raw_tags if str(t).strip()] if isinstance(raw_tags, list) else []
        greeting_previews = [
            {
                "index": int(g.get("index", i)),
                "label": str(g.get("label") or f"开场白 #{i + 1}"),
                "preview": str(g.get("cleaned_text") or g.get("raw_text") or "").strip()[:240],
            }
            for i, g in enumerate(local_parsed.greetings[:12])
            if isinstance(g, dict)
        ]
        wb_titles = [wb.title for wb in local_parsed.worldbook_drafts[:60]]

        record = STCardGalleryRecord(
            id=item_id,
            card_id=card_id or (existing.card_id if existing is not None else None),
            card_name=local_parsed.card_name or Path(orig_name).stem or "未命名角色卡",
            creator=str(fields.get("creator") or "").strip(),
            character_version=str(fields.get("character_version") or "").strip(),
            card_spec=str(local_parsed.raw_source.get("card_spec") or "").strip(),
            source_format=source_format,
            original_filename=orig_name,
            stored_rel_path=rel_path,
            mime_type=mime_type,
            file_size=len(file_bytes),
            sha256=sha256_hex,
            tags=tags,
            scenario=str(fields.get("scenario") or "").strip(),
            creator_notes=str(fields.get("creator_notes") or "").strip()[:4000],
            greetings_count=len(local_parsed.greetings),
            worldbook_count=len(local_parsed.worldbook_drafts),
            has_cover_image=(source_format == "png"),
            metadata={
                "greetings_preview": greeting_previews,
                "worldbook_titles": wb_titles,
            },
            created_at=existing.created_at if existing is not None else now_ts(),
        )
        return await self.repo.upsert_gallery_item(record)

    async def start_session(
        self,
        *,
        mode: ArchitectMode,
        card_id: str | None = None,
        force: bool = False,
        model_id: str | None = None,
        player_name: str | None = None,
        initial_idea: str | None = None,
        file_bytes: bytes | None = None,
        filename: str = "",
    ) -> dict[str, Any]:
        """开启新的构建师单活跃会话（支持 import_st / from_scratch / refactor 三种模式）。"""
        if mode not in ("import_st", "from_scratch", "refactor"):
            raise ArchitectValidationError(f"不支持的构建师模式: {mode!r}")

        cleaned_player_name = self._clean_player_name(player_name)

        cleaned_model_id = (model_id or "").strip() or None
        if cleaned_model_id is not None:
            if await self.repo.get_model(cleaned_model_id) is None:
                raise ArchitectValidationError(f"指定的模型不存在: {cleaned_model_id}")

        # 1. 脏草稿覆写二次确认保护
        existing = await self.repo.get_active_architect_session()
        if existing is not None and existing.has_dirty_changes and not force:
            raise ArchitectConflictError(
                {
                    "code": "dirty_draft_exists",
                    "session_id": existing.id,
                    "mode": existing.mode,
                    "message": "当前存在尚未落盘的构建师草稿，开启新会话将覆盖当前进度；如确认覆盖请传 force=true",
                }
            )

        # 2. 前置参数校验（校验失败时不破坏现有旧会话！）
        parsed_st = None
        gallery_item: STCardGalleryRecord | None = None
        target_card: CardRecord | None = None
        refactor_files: list[tuple[str, str]] = []
        refactor_head: str | None = None
        refactor_card_meta: dict[str, Any] = {}

        if mode == "import_st":
            if not file_bytes:
                raise ArchitectValidationError("import_st 模式必须上传酒馆角色卡或世界书文件")
            try:
                parsed_st = await asyncio.to_thread(
                    parse_st_upload,
                    file_bytes,
                    filename=filename,
                    temp_dir=self.temp_dir,
                    player_name=cleaned_player_name,
                )
            except STParseError as exc:
                raise ArchitectValidationError(str(exc)) from exc
            gallery_item = await self.archive_st_card_to_gallery(
                file_bytes=file_bytes,
                filename=filename,
                parsed_st=parsed_st,
            )

        elif mode == "refactor":
            raw_cid = (card_id or "").strip()
            if not raw_cid:
                raise ArchitectValidationError("refactor 二次改造模式必须指定 target card_id")
            try:
                validated_cid = _validate_card_id(raw_cid)
            except ValueError as exc:
                raise ArchitectValidationError(str(exc)) from exc
            target_card = await self.repo.get_card(validated_cid)
            if target_card is None:
                raise ArchitectNotFoundError(f"目标角色卡不存在: {validated_cid}")

            async with self.orchestrator.get_card_lock(validated_cid):
                git_tracker = self.orchestrator.get_git_tracker(validated_cid)
                if not (git_tracker.card_dir / '.git').exists():
                    await git_tracker.ensure_repo()
                refactor_head = await git_tracker.head_commit()
                refactor_files = await asyncio.to_thread(
                    self._scan_card_files_for_refactor, git_tracker.card_dir,
                )
                refactor_card_meta = await asyncio.to_thread(_read_card_yaml, git_tracker.card_dir)

        # 3. 清理旧会话及遗留临时头像（先中断在途生成）
        self.abort_chat()
        if existing is not None:
            self._safe_unlink_temp_avatar(existing.avatar_temp_path)
        await self.repo.delete_all_architect_sessions()

        session_id = new_uuid7()

        # 4. 按模式落库新会话与初始虚拟草稿
        if mode == "import_st":
            assert parsed_st is not None
            bp_with_player = dict(parsed_st.blueprint)
            if cleaned_player_name:
                bp_with_player["player_name"] = cleaned_player_name
            session = ArchitectSessionRecord(
                id=session_id,
                mode="import_st",
                target_card_id=None,
                base_commit_sha=None,
                stage=1,
                status="drafting",
                model_id=cleaned_model_id,
                player_name=cleaned_player_name,
                gallery_item_id=gallery_item.id if gallery_item is not None else None,
                raw_source=parsed_st.raw_source,
                avatar_temp_path=parsed_st.avatar_temp_path,
                greetings=parsed_st.greetings,
                selected_greeting=parsed_st.selected_greeting,
                messages=[],
                blueprint=bp_with_player,
                pending_manual_edits=[],
                has_dirty_changes=True,
            )
            await self.repo.upsert_architect_session(session)

            # 生成初始骨架 card.yaml（供右侧实时预览与阶段 2 继续完善）
            init_card_yaml_obj: dict[str, Any] = {
                "id": _sanitize_card_id_candidate(parsed_st.card_name),
                "name": parsed_st.card_name,
                "player": {"id": "player", "name": cleaned_player_name or "用户"},
                "state_config": {"enabled": True},
            }
            if parsed_st.selected_greeting:
                init_card_yaml_obj["initial_greeting"] = parsed_st.selected_greeting
            init_card_yaml_text = yaml.safe_dump(
                init_card_yaml_obj,
                allow_unicode=True,
                sort_keys=False,
            )
            await self.repo.upsert_architect_draft_file(
                ArchitectDraftFileRecord(
                    session_id=session_id,
                    rel_path="card.yaml",
                    base_content=None,
                    draft_content=init_card_yaml_text,
                    source_type="converted",
                    review_status="pending",
                    is_locked=False,
                    is_deleted=False,
                    summary="导入阶段生成的初始卡片配置骨架",
                )
            )

            # 1:1 零损耗写入全部预转写世界书草稿
            for wb in parsed_st.worldbook_drafts:
                wb_summary = (
                    f"原卡世界书 1:1 预转写（{'常驻蓝灯' if wb.constant else '关键词触发'}，{wb.char_count} 字）"
                )
                await self.repo.upsert_architect_draft_file(
                    ArchitectDraftFileRecord(
                        session_id=session_id,
                        rel_path=wb.rel_path,
                        base_content=wb.content_markdown,
                        draft_content=wb.content_markdown,
                        source_type="converted",
                        review_status="approved",
                        is_locked=False,
                        is_deleted=False,
                        summary=wb_summary,
                    )
                )

        elif mode == "from_scratch":
            idea_text = (initial_idea or "").strip()
            scratch_bp: dict[str, Any] = {"initial_idea": idea_text, "state_enabled": True}
            if cleaned_player_name:
                scratch_bp["player_name"] = cleaned_player_name
            session = ArchitectSessionRecord(
                id=session_id,
                mode="from_scratch",
                target_card_id=None,
                base_commit_sha=None,
                stage=1,
                status="drafting",
                model_id=cleaned_model_id,
                player_name=cleaned_player_name,
                raw_source={"initial_idea": idea_text},
                avatar_temp_path=None,
                greetings=[],
                selected_greeting=None,
                messages=[],
                blueprint=scratch_bp,
                pending_manual_edits=[],
                has_dirty_changes=bool(idea_text or cleaned_player_name),
            )
            await self.repo.upsert_architect_session(session)

        else:
            # refactor 模式：跳过阶段 1，直接进入阶段 2，Memories/* 默认锁定保护
            assert target_card is not None
            raw_greetings_yaml = refactor_card_meta.get("greetings")
            raw_greeting = refactor_card_meta.get("initial_greeting")
            greetings_list: list[dict[str, Any]] = []
            selected_greeting: str | None = None
            if isinstance(raw_greetings_yaml, list) and raw_greetings_yaml:
                for g_idx, item in enumerate(raw_greetings_yaml):
                    if not isinstance(item, dict):
                        continue
                    g_content = str(item.get("content") or "").strip()
                    if not g_content:
                        continue
                    g_label = str(item.get("label") or "").strip() or (
                        "主开场白" if g_idx == 0 else f"备用开场白 #{g_idx}"
                    )
                    entry_dict: dict[str, Any] = {
                        "index": len(greetings_list),
                        "label": g_label,
                        "raw_text": g_content,
                        "cleaned_text": g_content,
                        "was_cleaned": False,
                        "strip_notes": [],
                    }
                    if isinstance(item.get("state_overrides"), dict) and item["state_overrides"]:
                        entry_dict["state_overrides"] = item["state_overrides"]
                    greetings_list.append(entry_dict)
                sel_idx_yaml = refactor_card_meta.get("selected_greeting_index")
                if isinstance(sel_idx_yaml, int) and 0 <= sel_idx_yaml < len(greetings_list):
                    selected_greeting = greetings_list[sel_idx_yaml]["cleaned_text"]
                elif isinstance(raw_greeting, str) and raw_greeting.strip():
                    selected_greeting = raw_greeting.strip()
                elif greetings_list:
                    selected_greeting = greetings_list[0]["cleaned_text"]
            elif isinstance(raw_greeting, str) and raw_greeting.strip():
                cleaned_g = raw_greeting.strip()
                greetings_list.append(
                    {
                        "index": 0,
                        "label": "当前默认开场白",
                        "raw_text": cleaned_g,
                        "cleaned_text": cleaned_g,
                        "was_cleaned": False,
                        "strip_notes": [],
                    }
                )
                selected_greeting = cleaned_g

            existing_player_name = (
                cleaned_player_name
                or (
                    target_card.role_contract.player.name
                    if target_card.role_contract.player.name and target_card.role_contract.player.name != "用户"
                    else None
                )
            )
            locked_memories = [rel for rel, _ in refactor_files if _is_memory_path(rel)]
            session = ArchitectSessionRecord(
                id=session_id,
                mode="refactor",
                target_card_id=target_card.id,
                base_commit_sha=refactor_head,
                stage=2,
                status="drafting",
                model_id=cleaned_model_id,
                player_name=existing_player_name,
                raw_source={
                    "card_id": target_card.id,
                    "card_name": target_card.name,
                    "base_commit_sha": refactor_head,
                    "loaded_file_count": len(refactor_files),
                    "locked_memory_files": locked_memories,
                },
                avatar_temp_path=None,
                greetings=greetings_list,
                selected_greeting=selected_greeting,
                messages=[],
                blueprint={
                    "card_name": target_card.name,
                    "state_enabled": target_card.state_config.enabled,
                    "base_commit_sha": refactor_head,
                    **({"player_name": existing_player_name} if existing_player_name else {}),
                },
                pending_manual_edits=[],
                has_dirty_changes=False,
            )
            await self.repo.upsert_architect_session(session)

            for rel_path, text in refactor_files:
                locked = _is_memory_path(rel_path)
                await self.repo.upsert_architect_draft_file(
                    ArchitectDraftFileRecord(
                        session_id=session_id,
                        rel_path=rel_path,
                        base_content=text,
                        draft_content=text,
                        source_type="existing",
                        review_status="approved",
                        is_locked=locked,
                        is_deleted=False,
                        summary="记忆文件默认锁定保护" if locked else "载入自现有角色卡",
                    )
                )

        fresh = await self.repo.get_active_architect_session()
        return {"session": await self.serialize_session(fresh)}

    async def patch_session(
        self,
        *,
        model_id: Any = ...,
        player_name: Any = ...,
        stage: int | None = None,
        selected_greeting: Any = ...,
        selected_greeting_index: Any = ...,
        greetings: list[dict[str, Any]] | None = None,
        state_enabled: bool | None = None,
        avatar_bytes: bytes | None = None,
    ) -> dict[str, Any]:
        """更新构建师会话的模型选择、阶段、开场白、状态开关或手工替换头像。"""
        session = await self.repo.get_active_architect_session()
        if session is None:
            raise ArchitectNotFoundError("当前不存在活跃的构建师会话")

        updates: dict[str, Any] = {}
        changed_paths: list[str] = []
        greetings_updated = False
        blueprint_updated = False
        manual_edits = list(session.pending_manual_edits)

        if model_id is not ...:
            if model_id is None or str(model_id).strip() == "":
                updates["model_id"] = None
            else:
                cleaned_mid = str(model_id).strip()
                if await self.repo.get_model(cleaned_mid) is None:
                    raise ArchitectValidationError(f"指定的模型不存在: {cleaned_mid}")
                updates["model_id"] = cleaned_mid

        if stage is not None:
            if stage not in (1, 2, 3, 4):
                raise ArchitectValidationError(f"无效的阶段编号: {stage}（必须为 1-4）")
            updates["stage"] = stage

        effective_greetings = list(session.greetings)
        if greetings is not None:
            normalized: list[dict[str, Any]] = []
            for idx, item in enumerate(greetings):
                if not isinstance(item, dict):
                    raise ArchitectValidationError(f"greetings[{idx}] 必须为对象")
                cleaned_txt = str(item.get("cleaned_text") or "").strip()
                raw_txt = str(item.get("raw_text") if isinstance(item.get("raw_text"), str) else cleaned_txt)
                label = str(item.get("label") or "").strip() or ("主开场白" if idx == 0 else f"备用开场白 #{idx}")
                raw_notes = item.get("strip_notes")
                notes = [str(n) for n in raw_notes if str(n).strip()] if isinstance(raw_notes, list) else []
                normalized.append(
                    {
                        "index": idx,
                        "label": label,
                        "raw_text": raw_txt,
                        "cleaned_text": cleaned_txt,
                        "was_cleaned": cleaned_txt != raw_txt.replace("\r\n", "\n").replace("\r", "\n").strip(),
                        "strip_notes": notes,
                    }
                )
            effective_greetings = normalized
            updates["greetings"] = normalized
            updates["has_dirty_changes"] = True
            greetings_updated = True
            self._append_manual_edit_notice(manual_edits, "greetings", "用户手动编辑了候选开场白列表")

        if greetings is not None and selected_greeting_index is ... and selected_greeting is ...:
            idx = _find_selected_greeting_index(session.greetings, session.selected_greeting)
            if idx is not None:
                selected_greeting_index = idx if idx < len(effective_greetings) else None

        if selected_greeting_index is not ...:
            if selected_greeting_index is None:
                updates["selected_greeting"] = None
            else:
                if (
                    not isinstance(selected_greeting_index, int)
                    or selected_greeting_index < 0
                    or selected_greeting_index >= len(effective_greetings)
                ):
                    raise ArchitectValidationError(
                        f"selected_greeting_index 超出范围: {selected_greeting_index!r}"
                    )
                updates["selected_greeting"] = effective_greetings[selected_greeting_index]["cleaned_text"] or None
            updates["has_dirty_changes"] = True
            greetings_updated = True

        if selected_greeting is not ...:
            if selected_greeting is None:
                updates["selected_greeting"] = None
            else:
                cleaned_sel = str(selected_greeting).strip()
                updates["selected_greeting"] = cleaned_sel or None
            updates["has_dirty_changes"] = True
            greetings_updated = True
            self._append_manual_edit_notice(manual_edits, "selected_greeting", "用户手动修改了默认开场白")

        if player_name is not ...:
            cleaned_pn = self._clean_player_name(None if player_name is None else str(player_name))
            updates["player_name"] = cleaned_pn
            bp = dict(updates.get("blueprint") or session.blueprint)
            if cleaned_pn:
                bp["player_name"] = cleaned_pn
            else:
                bp.pop("player_name", None)
            updates["blueprint"] = bp
            updates["has_dirty_changes"] = True
            blueprint_updated = True
            self._append_manual_edit_notice(
                manual_edits,
                "player_name",
                f"用户将 {{{{user}}}} 玩家姓名设置为「{cleaned_pn or '用户'}」",
            )

        if state_enabled is not None:
            bp = dict(updates.get("blueprint") or session.blueprint)
            bp["state_enabled"] = bool(state_enabled)
            updates["blueprint"] = bp
            updates["has_dirty_changes"] = True
            blueprint_updated = True

        if "selected_greeting" in updates or state_enabled is not None or "player_name" in updates:
            try:
                if await sync_draft_yaml(
                    self.repo, session.id, selected=updates.get("selected_greeting", ...),
                    state_enabled=state_enabled,
                    player_name=updates.get("player_name", ...),
                    manual=True,
                ):
                    changed_paths.append("card.yaml")
            except DraftLockedError as exc:
                raise ArchitectLockedError(str(exc)) from exc
            except (DraftValidationError, yaml.YAMLError) as exc:
                raise ArchitectValidationError(str(exc)) from exc

        if avatar_bytes is not None:
            new_avatar_path, _ = await asyncio.to_thread(self._save_temp_avatar_bytes, avatar_bytes)
            old_avatar_path = session.avatar_temp_path
            updates["avatar_temp_path"] = new_avatar_path
            updates["has_dirty_changes"] = True
            if old_avatar_path and old_avatar_path != new_avatar_path:
                self._safe_unlink_temp_avatar(old_avatar_path)

        if manual_edits != session.pending_manual_edits:
            updates["pending_manual_edits"] = manual_edits

        updated = await self.repo.update_architect_session_fields(session.id, **updates)
        if changed_paths or greetings_updated or blueprint_updated:
            await self.ws_manager.broadcast_transient(
                "architect_draft_updated",
                {
                    "session_id": session.id,
                    "changed_paths": changed_paths,
                    "deleted_paths": [],
                    "greetings_updated": greetings_updated,
                    "blueprint_updated": blueprint_updated,
                },
            )
        return {"session": await self.serialize_session(updated)}

    async def delete_session(self) -> dict[str, Any]:
        """放弃并清空当前活跃构建师草稿，同时安全清理受控临时头像文件。"""
        self.abort_chat()
        existing = await self.repo.get_active_architect_session()
        if existing is not None:
            self._safe_unlink_temp_avatar(existing.avatar_temp_path)
        deleted_count = await self.repo.delete_all_architect_sessions()
        return {"deleted": deleted_count > 0}

    # =========================================================================
    # 单文件读写、用户人工编辑与世界书一键解封切换
    # =========================================================================

    @staticmethod
    def _append_manual_edit_notice(
        queue: list[dict[str, Any]],
        rel_path: str,
        summary: str,
    ) -> None:
        """去重追加一条用户人工编辑通知，供下一轮发消息时自动提醒构建师。"""
        queue[:] = [item for item in queue if item.get("rel_path") != rel_path]
        queue.append({"rel_path": rel_path, "summary": summary, "edited_at": now_ts()})

    async def get_draft_file_detail(self, rel_path: str) -> dict[str, Any]:
        """读取单个虚拟草稿文件的完整详情（含 base_content 与 draft_content）。"""
        session = await self.repo.get_active_architect_session()
        if session is None:
            raise ArchitectNotFoundError("当前不存在活跃的构建师会话")
        try:
            canonical = validate_draft_rel_path(rel_path)
        except DraftValidationError as exc:
            raise ArchitectValidationError(str(exc)) from exc
        rec = await self.repo.get_architect_draft_file(session.id, canonical)
        if rec is None:
            raise ArchitectNotFoundError(f"草稿文件不存在: {canonical}")
        return {**_serialize_draft_detail(rec), "session_id": session.id, "revision": session.revision}

    async def update_draft_file(
        self,
        rel_path: str,
        *,
        content: str | None = None,
        review_status: ArchitectReviewStatus | None = None,
        is_locked: bool | None = None,
        unlock_confirm: bool = False,
        is_deleted: bool | None = None,
        worldbook_unlock_to_main: bool | None = None,
        summary: str | None = None,
    ) -> dict[str, Any]:
        """用户手动编辑草稿、确认审核、二次确认解锁或一键切换世界书双端解封状态。"""
        session = await self.repo.get_active_architect_session()
        if session is None:
            raise ArchitectNotFoundError("当前不存在活跃的构建师会话")
        try:
            canonical = validate_draft_rel_path(rel_path)
        except DraftValidationError as exc:
            raise ArchitectValidationError(str(exc)) from exc

        if canonical == "card.yaml" and is_deleted:
            raise ArchitectValidationError("不能删除 card.yaml")
        greeting_updates: dict[str, Any] = {}
        existing = await self.repo.get_architect_draft_file(session.id, canonical)
        changed_paths: list[str] = []
        deleted_paths: list[str] = []
        manual_edits = list(session.pending_manual_edits)

        # 1. 世界书一键解封切换（同步创建/删除 MainAgentWorkSpace/Worldbook/<slug>.md）
        if worldbook_unlock_to_main is not None:
            if any(value is not None for value in (content, review_status, is_locked, is_deleted)):
                raise ArchitectValidationError('分层操作与文件编辑需要分开提交')
            if canonical.startswith(_BACK_WB_PREFIX) and canonical.lower().endswith(".md"):
                slug = canonical[len(_BACK_WB_PREFIX) : -3]
            elif canonical.startswith(_MAIN_WB_PREFIX) and canonical.lower().endswith(".md"):
                slug = canonical[len(_MAIN_WB_PREFIX) : -3]
            else:
                raise ArchitectValidationError(
                    f"worldbook_unlock_to_main 仅适用于 Worldbook/*.md 文件，收到: {canonical}"
                )

            back_rel = f"{_BACK_WB_PREFIX}{slug}.md"
            main_rel = f"{_MAIN_WB_PREFIX}{slug}.md"
            back_rec = await self.repo.get_architect_draft_file(session.id, back_rel)
            main_rec = await self.repo.get_architect_draft_file(session.id, main_rel)

            if not main_rec and not back_rec:
                raise ArchitectNotFoundError(f"世界书词条不存在: {slug}")
            if (main_rec and main_rec.is_locked) or (back_rec and back_rec.is_locked):
                raise ArchitectLockedError(f"词条 {slug} 存在已锁定的副本")
            if worldbook_unlock_to_main:
                src = main_rec or back_rec
                if src is None:
                    raise ArchitectNotFoundError(f"世界书词条不存在: {slug}")
                try:
                    validate_draft_content(main_rel, src.draft_content)
                except (DraftValidationError, VFSThreatDetectedError) as exc:
                    raise ArchitectValidationError(f"无法解封世界书 {slug}: {exc}") from exc
                cleaned_main_md, _ = sanitize_main_worldbook_markdown(src.draft_content, slug)
                if back_rec is not None and back_rec.is_deleted:
                    await self.repo.upsert_architect_draft_file(
                        back_rec.model_copy(update={"is_deleted": False})
                    )
                    changed_paths.append(back_rel)
                target_main = ArchitectDraftFileRecord(
                    session_id=session.id,
                    rel_path=main_rel,
                    base_content=main_rec.base_content if main_rec is not None else None,
                    draft_content=cleaned_main_md,
                    source_type="manual",
                    review_status="approved",
                    is_locked=False,
                    is_deleted=False,
                    summary=summary or "用户手动解封至演员侧世界书",
                )
                await self.repo.upsert_architect_draft_file(target_main)
                changed_paths.append(main_rel)
                self._append_manual_edit_notice(manual_edits, main_rel, f"用户将世界书 {slug} 设为初始解封（双端保留）")
            else:
                if main_rec is not None:
                    if back_rec is None or back_rec.is_deleted:
                        await self.repo.upsert_architect_draft_file(
                            retained_worldbook_copy(main_rec, back_rec, back_rel)
                        )
                        changed_paths.append(back_rel)
                    await self.repo.upsert_architect_draft_file(
                        main_rec.model_copy(
                            update={
                                "is_deleted": True,
                                "summary": summary or "用户设为仅导演侧保留",
                            }
                        )
                    )
                    deleted_paths.append(main_rel)
                    self._append_manual_edit_notice(manual_edits, back_rel, f"用户将世界书 {slug} 设为仅导演侧保留")

            # 刷新现有记录引用
            existing = await self.repo.get_architect_draft_file(session.id, canonical)

        # 2. 常规字段更新（解锁 / 内容编辑 / 审核确认 / 标记删除）
        wants_regular_update = any(
            v is not None for v in (content, review_status, is_locked, is_deleted, summary)
        )
        if wants_regular_update:
            if existing is None and content is None:
                raise ArchitectNotFoundError(f"草稿文件不存在: {canonical}")

            current_locked = existing.is_locked if existing is not None else False
            next_locked = current_locked

            if is_locked is not None:
                if current_locked and not is_locked:
                    if not unlock_confirm:
                        raise ArchitectLockedError(
                            f"草稿文件 {canonical} 处于锁定保护状态，解锁需传入 unlock_confirm=true 二次确认"
                        )
                    next_locked = False
                else:
                    next_locked = bool(is_locked)

            if (content is not None or is_deleted is True) and next_locked:
                raise ArchitectLockedError(
                    f"草稿文件 {canonical} 当前处于锁定保护状态，请先二次确认解锁后再修改或删除"
                )

            if content is not None:
                schema_content: str | None = None
                if canonical == "State/current.json":
                    s_rec = await self.repo.get_architect_draft_file(session.id, "State/schema.json")
                    if s_rec is not None and not s_rec.is_deleted:
                        schema_content = s_rec.draft_content
                try:
                    validate_draft_content(
                        canonical,
                        content,
                        existing_schema_content=schema_content,
                        protected_secret_titles=extract_protected_ending_titles(session.raw_source),
                    )
                except (DraftValidationError, VFSThreatDetectedError) as exc:
                    raise ArchitectValidationError(str(exc)) from exc

            next_content = content if content is not None else (existing.draft_content if existing else "")
            next_source_type = (
                "manual"
                if content is not None
                else (existing.source_type if existing is not None else "manual")
            )
            next_review_status: ArchitectReviewStatus = (
                review_status
                if review_status is not None
                else (
                    "approved"
                    if content is not None
                    else (existing.review_status if existing is not None else "approved")
                )
            )
            next_deleted = (
                bool(is_deleted)
                if is_deleted is not None
                else (False if content is not None else (existing.is_deleted if existing else False))
            )
            next_summary = (
                summary.strip()[:240]
                if summary is not None
                else (existing.summary if existing is not None else "用户手动编辑")
            )

            saved_rec = ArchitectDraftFileRecord(
                session_id=session.id,
                rel_path=canonical,
                base_content=existing.base_content if existing is not None else None,
                draft_content=next_content,
                source_type=next_source_type,
                review_status=next_review_status,
                is_locked=next_locked,
                is_deleted=next_deleted,
                summary=next_summary,
            )
            if canonical == "card.yaml" and content is not None:
                greeting_updates = await greeting_fields_from_yaml(self.repo, session.id, content)
            await self.repo.upsert_architect_draft_file(saved_rec)
            existing = saved_rec

            if next_deleted:
                if canonical not in deleted_paths:
                    deleted_paths.append(canonical)
            else:
                if canonical not in changed_paths:
                    changed_paths.append(canonical)

            if content is not None:
                self._append_manual_edit_notice(
                    manual_edits,
                    canonical,
                    next_summary or "用户手动编辑了该草稿文件",
                )

        await self.repo.update_architect_session_fields(
            session.id,
            has_dirty_changes=True,
            pending_manual_edits=manual_edits,
            **greeting_updates,
        )
        await self.ws_manager.broadcast_transient(
            "architect_draft_updated",
            {
                "session_id": session.id,
                "changed_paths": changed_paths,
                "deleted_paths": deleted_paths,
                "greetings_updated": bool(greeting_updates),
                "blueprint_updated": False,
            },
        )

        # 若刚才通过 worldbook_unlock_to_main 删除了 canonical，依然返回该行最新状态
        if existing is None:
            existing = await self.repo.get_architect_draft_file(session.id, canonical)
        if existing is None:
            raise ArchitectNotFoundError(f"草稿文件不存在: {canonical}")

        fresh_session = await self.repo.get_active_architect_session()
        detail = {**_serialize_draft_detail(existing), "session_id": session.id,
                  "revision": fresh_session.revision if fresh_session else session.revision}
        return {
            **detail,
            "file": detail,
            "session": await self.serialize_session(fresh_session),
        }

    # =========================================================================
    # 模型解析与四阶段 Prompt 构建
    # =========================================================================

    def _resolve_architect_model(
        self,
        session: ArchitectSessionRecord,
        override_model_id: str | None = None,
    ) -> ResolvedSlot:
        """解析构建师模型：优先 override/session.model_id -> 全局 architect 槽位 -> 全局 main 槽位。"""
        preferred_id = (override_model_id or session.model_id or "").strip()
        if preferred_id:
            try:
                return self.llm_registry.resolve_model(preferred_id, temperature=0.7)
            except SlotResolutionError as exc:
                raise ArchitectValidationError(f"选用的构建师模型不可用: {exc}") from exc

        for slot_name in ("architect", "main"):
            try:
                return self.llm_registry.resolve_slot(None, slot_name)  # type: ignore[arg-type]
            except SlotResolutionError:
                continue

        raise ArchitectValidationError(
            "尚未配置构建师模型：请在工作台顶部模型下拉框中选择已注册模型，或在全局设置中配置 architect 或 main 槽位。"
        )

    def _build_raw_source_summary(self, session: ArchitectSessionRecord) -> str:
        """构建紧凑且零遗漏的 raw_source 摘要文本，注入构建师系统提示词。"""
        rs = session.raw_source or {}
        if session.mode == "from_scratch":
            idea = str(rs.get("initial_idea") or "").strip()
            return f"【从零灵感建卡模式】\n用户初始灵感：\n{idea or '（待与用户对话收集）'}"

        if session.mode == "refactor":
            locked_list = rs.get("locked_memory_files") or []
            return (
                f"【二次改造模式】\n"
                f"- 目标角色卡：{rs.get('card_name')} ({rs.get('card_id')})\n"
                f"- 载入基线 Commit：{rs.get('base_commit_sha')}\n"
                f"- 已载入文件数：{rs.get('loaded_file_count', 0)}\n"
                f"- 默认锁定记忆文件（严禁在未解锁前修改）：{', '.join(locked_list) if locked_list else '无'}"
            )

        # import_st 模式：完整呈现原卡各字段、空字段、depth_prompt、已剥离组件、常驻词条与 extra_fields
        lines: list[str] = [
            f"【酒馆角色卡导入模式】（格式: {rs.get('source_format')} / 规格: {rs.get('card_spec')} / 文件名: {rs.get('filename')}）"
        ]
        fields_map = rs.get("fields") if isinstance(rs.get("fields"), dict) else {}
        empty_fields = rs.get("empty_fields") if isinstance(rs.get("empty_fields"), list) else []
        lines.append(f"- 角色名称：{fields_map.get('name', '')}（昵称：{fields_map.get('nickname', '') or '无'}）")
        lines.append(
            f"- 作者：{fields_map.get('creator') or '未知'} | 版本：{fields_map.get('character_version') or '未标注'} "
            f"| 标签：{', '.join(fields_map.get('tags') or []) or '无'}"
        )
        date_parts = [
            f"{dk}={fields_map.get(dk)}"
            for dk in ("create_date", "creation_date", "modification_date")
            if fields_map.get(dk)
        ]
        if date_parts or fields_map.get("source"):
            src_list = fields_map.get("source") or []
            lines.append(
                f"- 溯源元信息：{', '.join(date_parts) if date_parts else '无时间戳'}"
                + (f" | source={', '.join(str(x) for x in src_list[:5])}" if src_list else "")
            )
        if empty_fields:
            lines.append(f"- 原卡为空的标准字段：{', '.join(empty_fields)}")

        # 输出所有非空标准文本字段（按宽松上限展示，截断时明确提示可调用 read_raw_source 读全）
        for field_key, label, cap in (
            ("description", "description 角色描述", 24000),
            ("personality", "personality 性格", 6000),
            ("scenario", "scenario 场景", 6000),
            ("system_prompt", "system_prompt 系统提示", 6000),
            ("post_history_instructions", "post_history_instructions 后置指令", 6000),
            ("creator_notes", "creator_notes 作者备注", 3000),
            ("mes_example", "mes_example 对话示例", 4000),
        ):
            val = str(fields_map.get(field_key) or "").strip()
            if val:
                truncated = (
                    val[:cap]
                    + (
                        f"\n...（已截断，原文共 {len(val)} 字；如需全文请调用 read_raw_source(section='fields', key_or_index='{field_key}', offset={cap})）"
                        if len(val) > cap
                        else ""
                    )
                )
                lines.append(f"\n### 原卡 {label}（{len(val)} 字）\n{truncated}")

        multilingual_notes = fields_map.get("creator_notes_multilingual")
        if isinstance(multilingual_notes, dict) and multilingual_notes:
            ml_items = [f"{lang}: {str(txt)[:300]}" for lang, txt in list(multilingual_notes.items())[:6]]
            lines.append("\n### 多语言作者备注 (creator_notes_multilingual)\n" + "\n".join(f"- {x}" for x in ml_items))

        ext = rs.get("extensions") if isinstance(rs.get("extensions"), dict) else {}
        ext_meta_parts: list[str] = []
        if ext.get("world"):
            ext_meta_parts.append(f"world={ext.get('world')}")
        if ext.get("talkativeness") not in (None, ""):
            ext_meta_parts.append(f"talkativeness={ext.get('talkativeness')}")
        if ext.get("fav") is not None:
            ext_meta_parts.append(f"fav={ext.get('fav')}")
        cb_meta = rs.get("character_book_meta") if isinstance(rs.get("character_book_meta"), dict) else {}
        if cb_meta:
            ext_meta_parts.append(f"character_book_meta={json.dumps(cb_meta, ensure_ascii=False)}")
        wb_stats = rs.get("worldbook_stats") if isinstance(rs.get("worldbook_stats"), dict) else {}
        if wb_stats:
            ext_meta_parts.append(
                f"世界书统计(原始={wb_stats.get('total_raw', 0)}, 有效转写={wb_stats.get('active_converted', 0)}, "
                f"常驻={wb_stats.get('constant_count', 0)}, 禁用={wb_stats.get('disabled_count', 0)}, "
                f"MVU状态规格={wb_stats.get('mvu_spec_count', 0)}, "
                f"剥离脚本={wb_stats.get('stripped_worldbook_count', 0)})"
            )
        if ext_meta_parts:
            lines.append("- 扩展与世界书元数据：" + " | ".join(ext_meta_parts))

        dp = ext.get("depth_prompt") if isinstance(ext.get("depth_prompt"), dict) else {}
        if dp and str(dp.get("prompt") or "").strip():
            dp_text = str(dp["prompt"])
            dp_suffix = (
                f"\n...（已截断，共 {len(dp_text)} 字，可调 read_raw_source(section='depth_prompt', offset=6000)）"
                if len(dp_text) > 6000
                else ""
            )
            lines.append(
                f"\n### 重点关注：extensions.depth_prompt（depth={dp.get('depth')}, role={dp.get('role')}）\n"
                f"{dp_text[:6000]}{dp_suffix}"
            )

        emb = rs.get("embedded_assets") if isinstance(rs.get("embedded_assets"), dict) else {}
        if emb:
            lines.append(f"- CharX 内嵌资产摘要：{json.dumps(emb, ensure_ascii=False)[:400]}")

        stripped = rs.get("stripped_artifacts") if isinstance(rs.get("stripped_artifacts"), list) else []
        if stripped:
            lines.append(f"\n### 已由后端确定性剥离的前端正则/美化脚本（共 {len(stripped)} 项）")
            for item in stripped[:20]:
                clues = item.get("state_field_clues") or []
                clue_str = f"；状态线索: {', '.join(clues[:10])}" if clues else ""
                lines.append(
                    f"- [{item.get('kind')}] {item.get('name')}（{item.get('char_count', 0)} 字）：{item.get('reason', '')}{clue_str}"
                )
                vis = str(item.get("visible_text_summary") or "").strip()
                if vis:
                    lines.append(f"  - 剥离模板中的可读文案参考：{vis[:1000]}")
                schema_snippets = item.get("schema_snippets")
                if isinstance(schema_snippets, list) and schema_snippets:
                    for sn in schema_snippets[:4]:
                        if isinstance(sn, dict) and sn.get("snippet"):
                            lines.append(
                                f"  - 提取到的原卡变量 Schema 定义（{sn.get('name')}）：\n```javascript\n{str(sn['snippet'])[:4000]}\n```"
                            )

        clues_all = rs.get("state_field_clues") if isinstance(rs.get("state_field_clues"), list) else []
        if clues_all:
            lines.append(f"- 提取到的潜在状态字段线索：{', '.join(clues_all[:40])}")

        mvu_specs = rs.get("mvu_state_specs") if isinstance(rs.get("mvu_state_specs"), list) else []
        if mvu_specs:
            lines.append(
                f"\n### 重点关注：原卡 MVU 变量初值与更新规则（共 {len(mvu_specs)} 项，已自动从世界书隔离，请直接转写进 State/schema.json 与 State/current.json，严禁写回任何 Worldbook/！）"
            )
            for idx_ms, ms in enumerate(mvu_specs[:20]):
                lines.append(f"- [#{idx_ms}] `{ms.get('name')}`（{ms.get('char_count', 0)} 字）：")
                ms_content = str(ms.get("content") or "").strip()
                if ms_content:
                    ms_tail = (
                        f"\n...（已截断，原文共 {len(ms_content)} 字，可调 read_raw_source(section='mvu_state_specs', key_or_index={idx_ms}, offset=6000)）"
                        if len(ms_content) > 6000
                        else ""
                    )
                    lines.append(f"```text\n{ms_content[:6000]}{ms_tail}\n```")

        event_ctrls = rs.get("event_controllers") if isinstance(rs.get("event_controllers"), list) else []
        if event_ctrls:
            lines.append(
                f"\n### 重点关注：原卡动态剧情/结局事件控制器（共 {len(event_ctrls)} 项，严禁丢失！务必转化为导演区 STATE_SHIFT 触发条件与隐藏节点）"
            )
            for idx_ec, ec in enumerate(event_ctrls[:20]):
                refs = ec.get("referenced_entries") or []
                ref_str = f" | 动态拉取词条: {', '.join(str(r) for r in refs)}" if refs else ""
                lines.append(f"- [#{idx_ec}] `{ec.get('name')}`（{ec.get('char_count', 0)} 字{ref_str}）：")
                logic_txt = str(ec.get("logic_text") or "").strip()
                if logic_txt:
                    ec_tail = (
                        f"\n...（已截断，原文共 {len(logic_txt)} 字，可调 read_raw_source(section='event_controllers', key_or_index={idx_ec}, offset=6000)）"
                        if len(logic_txt) > 6000
                        else ""
                    )
                    lines.append(f"```text\n{logic_txt[:6000]}{ec_tail}\n```")

        const_entries = rs.get("constant_entries") if isinstance(rs.get("constant_entries"), list) else []
        if const_entries:
            lines.append(
                f"\n### 重点关注：constant=true 常驻蓝灯世界书词条（共 {len(const_entries)} 条，请务必用 read_draft_file 完整读取融合进核心文件，并在阶段 3 归并删除防重复召回！）"
            )
            for ce in const_entries[:30]:
                lines.append(
                    f"- `{ce.get('rel_path')}` | 标题: {ce.get('title')} | 字数: {ce.get('char_count')} | 预览: {str(ce.get('preview') or '')[:100]}"
                )

        disabled_wb = rs.get("disabled_worldbook_entries") if isinstance(rs.get("disabled_worldbook_entries"), list) else []
        if disabled_wb:
            lines.append(
                f"\n### 原卡 enabled=false 未默认启用的世界书词条（共 {len(disabled_wb)} 条，注意甄别：被事件控制器引用的条目是条件解锁的关键剧情/结局，绝非废稿！）"
            )
            for idx_de, de in enumerate(disabled_wb[:30]):
                is_ref = bool(de.get("referenced_by_controller"))
                ref_tag = "[条件解锁关键剧情/结局：被事件控制器引用] " if is_ref else "[普通禁用词条] "
                body_txt = str(de.get("content") or de.get("preview") or "").strip()
                lines.append(
                    f"- [#{idx_de}] {ref_tag}{de.get('title')}（{de.get('char_count', 0)} 字，关键词: {', '.join(de.get('keywords') or []) or '无'}）"
                )
                if body_txt:
                    de_tail = (
                        f"\n...（已截断，共 {len(body_txt)} 字，可调 read_raw_source(section='disabled_worldbook_entries', key_or_index={idx_de}, offset=3000)）"
                        if len(body_txt) > 3000
                        else ""
                    )
                    lines.append(f"  原文内容：\n```text\n{body_txt[:3000]}{de_tail}\n```")

        extra = rs.get("extra_fields") if isinstance(rs.get("extra_fields"), list) else []
        if extra:
            lines.append(f"\n### 原卡未知/自定义扩展字段（共 {len(extra)} 项，零静默丢弃）")
            for ef in extra[:20]:
                lines.append(
                    f"- {ef.get('path')} ({ef.get('value_type')}, len={ef.get('length')}): {str(ef.get('preview') or '')[:200]}"
                )

        if session.greetings:
            lines.append(f"\n### 候选开场白（共 {len(session.greetings)} 条）")
            for g in session.greetings[:12]:
                notes = g.get("strip_notes") or []
                note_str = f"（已预清洗：{'; '.join(notes)}）" if notes else ""
                full_g = str(g.get("cleaned_text") or "")
                preview = full_g[:6000] + (
                    f"...（已截断，原文共 {len(full_g)} 字，可调 read_raw_source(section='greetings', key_or_index={g.get('index', 0)}, offset=6000)）"
                    if len(full_g) > 6000
                    else ""
                )
                lines.append(f"- #{g.get('index')} {g.get('label')}{note_str}：{preview}")

        return "\n".join(lines)

    def _build_draft_inventory_summary(self, drafts: list[ArchitectDraftFileRecord]) -> str:
        """构建当前虚拟草稿区的文件状态概览。"""
        if not drafts:
            return "当前虚拟草稿区尚无文件。"
        lines: list[str] = []
        non_wb = [
            f
            for f in drafts
            if not f.rel_path.startswith(_BACK_WB_PREFIX) and not f.rel_path.startswith(_MAIN_WB_PREFIX)
        ]
        wb_back = [f for f in drafts if f.rel_path.startswith(_BACK_WB_PREFIX) and not f.is_deleted]
        wb_main = [f for f in drafts if f.rel_path.startswith(_MAIN_WB_PREFIX) and not f.is_deleted]

        lines.append(f"核心与配置文件（{len(non_wb)} 个）：")
        for f in non_wb:
            flags: list[str] = [f.source_type, f.review_status]
            if f.is_locked:
                flags.append("LOCKED")
            if f.is_deleted:
                flags.append("DELETED")
            lines.append(f"- `{f.rel_path}` ({len(f.draft_content)} 字) [{', '.join(flags)}] {f.summary}")

        lines.append(
            f"世界书词条统计：BackAgentWorkSpace/Worldbook/ 活跃 {len(wb_back)} 条，"
            f"MainAgentWorkSpace/Worldbook/ 已解封 {len(wb_main)} 条。"
        )
        return "\n".join(lines)

    def _build_stage3_worldbook_catalog(self, drafts: list[ArchitectDraftFileRecord]) -> str:
        """为阶段 3 构建世界书词条目录索引（每批最多 40 条，含 slug、关键词、常驻标记与前 120 字预览）。"""
        views = _build_worldbook_views(drafts)
        if not views:
            return "当前草稿区暂无世界书词条，如为从零建卡模式请使用 upsert_draft_file 编写带 YAML Frontmatter 的 Worldbook/*.md。"

        unclassified = [v for v in views if not v["in_main"]]
        lines: list[str] = [
            f"世界书词条目录（总计 {len(views)} 条，其中尚未解封至 Main 的有 {len(unclassified)} 条）："
        ]
        # 超过 40 条时分批展示（每批 40 条），先展示未解封批次再展示其余
        ordered = unclassified + [v for v in views if v["in_main"]]
        total_batches = (len(ordered) + WORLDBOOK_PROMPT_BATCH_SIZE - 1) // WORLDBOOK_PROMPT_BATCH_SIZE
        for batch_idx in range(min(total_batches, 3)):
            start = batch_idx * WORLDBOOK_PROMPT_BATCH_SIZE
            batch = ordered[start : start + WORLDBOOK_PROMPT_BATCH_SIZE]
            lines.append(f"\n[世界书批次 {batch_idx + 1}/{total_batches}，共 {len(batch)} 条]")
            for item in batch:
                const_flag = "常驻" if item["constant"] else "按需"
                loc_flag = "双端已解封" if item["in_main"] else "仅Back"
                kw_str = ", ".join(item["keywords"][:8]) if item["keywords"] else "无"
                preview_120 = str(item["preview"] or "")[:120]
                lines.append(
                    f"- slug=`{item['slug']}` | 标题: {item['title']} | {const_flag} | {loc_flag} | "
                    f"关键词: [{kw_str}] | {item['char_count']}字 | 预览: {preview_120}"
                )
        if total_batches > 3:
            lines.append(
                f"\n（其余 {len(ordered) - 3 * WORLDBOOK_PROMPT_BATCH_SIZE} 条请先处理完前三批后，通过 list_draft_files / search_draft_files 继续分批处理）"
            )
        return "\n".join(lines)

    def _build_system_prompt(
        self,
        session: ArchitectSessionRecord,
        drafts: list[ArchitectDraftFileRecord],
        *,
        critic_findings: list[dict[str, Any]] | None = None,
    ) -> str:
        """按当前 stage（1/2/3/4）与 mode 拼装精准的构建师系统提示词与完整上下文。"""
        base_rules = (
            "你是 Traveler 系统的「资深角色卡构建师（Architect）」。\n"
            "Traveler 采用双工作区多 Agent 与独立状态结算架构，你必须严格遵循每个文件的真实运行时加载与 SSOT（单一真相源）职责：\n\n"
            "### 一、文件白名单与精准职责分工（严禁越权创建引擎不加载的孤儿文件如 DIRECTOR.md！）\n"
            "1. **MainAgentWorkSpace（前台演员区，以下 4 文件冻结进 MainAgent System Prompt 每轮常驻）**：\n"
            "   - `MainAgentWorkSpace/IDENTITY.md`：**主角基础身份档案（精简）**。写主角姓名、年龄、外貌特征、核心穿着习惯、公开身份、与玩家的基础关系、日常作息概览，以及主角亲历并构成其性格动机的个人过去。**禁止**塞进完整衣柜清单、配角完整档案或大段舞台百科（这些应放入 `MainAgentWorkSpace/Worldbook/` 按需召回）。\n"
            "   - `MainAgentWorkSpace/SOUL.md`：**主角灵魂、性格内核、语言风格与行为模式**。写性格构成、内在矛盾、三面性及过渡细节、典型语料口癖、拒绝与动摇的小动作。**绝对严禁**出现任何隐藏结局词条标题、状态数值阈值或系统结算/解封元信息（防止防剧透破防）。\n"
            "   - `MainAgentWorkSpace/AGENTS.md`：**前台演出纪律**。视角只引用运行时角色契约，不另定人称。写同场配角外部观察边界（限知视角禁写配角心理，禁让不在场角色凭空瞬移）、主角个人秘密不主动坦白纪律、不代写玩家、禁输出数值与双花括号占位符，以及**工具协作说明**（允许按需自然调用系统授权的技能或 MCP 插画工具，严禁写出禁止调用工具的条款）。**篇幅与文笔纪律铁律**：除原卡明确属于短信/即时聊天等短消息体裁外，严禁写“宁短不拖 / 越短越好 / 尽量简短”等会引发模型输出越聊越短的压制性措辞！应明确写出充实自然的叙事标准（例如日常互动写足环境质感、细微动作、身体感受与对话潜台词，建议约 600–900 字；关键情绪或冲突场景充分展开至 900–1200 字，结尾停在具体动作或开放画面、不停在问句上）。\n"
            "   - `MainAgentWorkSpace/USER.md`：**主角主观视角下对用户/玩家的认知与印象**（动态记忆沉淀区，后续由 Dreamer 维护）。全篇必须以具体姓名或玩家作第三人称客观记录，写主角知道的玩家身份、印象和旧记忆，标题与正文不得用我、你、您，**严禁**写成第二人称给玩家看的玩法手册，**严禁**重复 `AGENTS.md` 的演出禁令。\n"
            "   - `MainAgentWorkSpace/Worldbook/*.md`：**已对演员解封的按需参考世界书（Traveler 仅支持 SQLite FTS5 按需召回，不存在 `constant: true` 自动常驻机制！）**。放独立配角表层档案、细分地点/舞台细节、详细衣柜清单；YAML Frontmatter 仅保留 `title` 与精准 `keywords`（剔除过泛单汉字词），正文绝不残留 `{{user}}` / `{{char}}`；凡已并入 `IDENTITY.md`/`SOUL.md` 的常驻人设必须在阶段 3 `merged_delete` 删除！\n"
            "2. **BackAgentWorkSpace（幕后导演区，仅以下 5 文件由 BackAgent 自动加载，严禁创建 DIRECTOR.md 等孤儿文件！）**：\n"
            "   - `BackAgentWorkSpace/IDENTITY.md`：**极简导演身份与权限边界**（3~10 行：明确你是幕后全局导演，负责节奏、氛围、配角调度与条件解封；不写正文、不碰 `State/`、不改 `Memories/daily/`）。\n"
            "   - `BackAgentWorkSpace/SOUL.md`：**导演美学、克制原则与深层戏剧结构**。写核心戏剧冲突、长线故事弧线、配角幕后暗线与真实动机、气氛物象灵感库、克制留白哲学。\n"
            "   - `BackAgentWorkSpace/AGENTS.md`：**导演操作规程、防原地打转引导与条件解封铁律**。写四档微干预（`PASS` 无输出 / `VIBE<=120字` / `NUDGE<=150字` / `STATE_SHIFT<=200字`）触发时机、从玩家行为与停滞轮次评估出手轻重的观察维度、原卡节奏铁律（如日常与悬疑主次平衡、冲突源逐一错峰登场、冲突后留出治愈期）、原卡事件控制器的精确阈值与互斥优先级，以及明确的 `STATE_SHIFT` 解封动作（核实 `BackAgentWorkSpace/Worldbook/<slug>.md` 整篇可公开后，用 `unlock_worldbook(filename)` 申请解封同名副本，禁止直接写盘，再在 `note` 下发当轮即时引导）。\n"
            "   - **【极重要·玩家无上帝视角与防死锁铁律】**：\n"
            "     1) 玩家**没有上帝视角**——玩家看不到 `BackAgentWorkSpace`、隐藏状态与暗线触发条件，绝不会凭空说出后期剧透词或主动走到某个未曝光场景！因此**严禁**在 `BackAgentWorkSpace/AGENTS.md` 中写“绝大多数轮次属于 PASS / 能不出手就不出手 / 玩家在做小事就一律 PASS / 玩家不主动碰就绝不推”等导致导演瘫痪、剧情全靠玩家硬推的条款！\n"
            "     2) 必须明确写出**反原地打转的主动递钩子规则**：当最近连续 3~5 轮都是平稳日常互动且无外部新变量，而场外已有待机压力源（经济/家庭/配角动向）或未触及的暗线线索时，导演**必须主动选用 `NUDGE` 或 `STATE_SHIFT`**，通过敲门、手机来电/短信、电视/广播半句新闻、邻里议论、熟人偶遇等世界内自然渠道，把外部钩子错峰递到玩家眼前（每次只抛一方，只写入口不代写玩家选择）。\n"
            "     3) **反条件事件闭环死锁**：检查每一条 `STATE_SHIFT` 解封条件与阶段推进条件（如一幕→二幕），必须保证存在由正常日常互动或导演主动递钩子就能顺畅达成的推进路径，严禁把所有主线入口都锁死在极窄巧合动作或无人推动的中间阶段上。\n"
            "   - **【极重要·三视角真实信息流铁律】**：\n"
            "     1) `BackAgent` 的 `VIBE / NUDGE / STATE_SHIFT` 的 `note` 是**发给前台演员 `MainAgent` 的内部演出指导**，玩家正常界面看不到、反而演员会直接读到！因此**严禁把原卡的上帝视角小剧场、机密档案或凶手暗巷镜头写进 `VIBE` / `note` 里企图给玩家看**（这会导致前台演员瞬间被剧透！）。\n"
            "     2) 若原卡带有「上帝视角机密档案 / 暗线小剧场 / 幕后播报」类模块，正确做法是在 `State/schema.json` 中建对应 `text` 字段并设置 **`hidden: false, visible_to_main: false`**（玩家在状态面板可见，前台演员 `MainAgent` 完全不可见，由独立 `StateAgent` 自动结算更新）。\n"
            "     3) `BackAgent` **无权直接修改 `State/` 文件**，严禁在 `BackAgentWorkSpace/AGENTS.md` 写“由导演同步更新 State”；导演只需在 `note` 中落地场景或人物入口，状态字段由独立 `StateAgent` 根据正文描写自动结算。\n"
            "     4) `BackAgentWorkSpace/AGENTS.md` 与 `Worldbook/*.md` 中引用的每一个状态字段名必须真实存在于 `State/schema.json`，引用的每一个待解封 `.md` 文件名必须与实际 `BackAgentWorkSpace/Worldbook/` 文件名逐字一致。\n"
            "   - `BackAgentWorkSpace/HEARTBEAT.md`：**现实长时间空闲时的主动问候准则与情境灵感**（仅 Heartbeat 模式加载，绝不是每 N 轮触发的剧情事件库！写何时 `SKIP`、何时 `SEND`、不同时段/关系阶段给演员的情境引导灵感，以及防打扰边界）。\n"
            "   - `BackAgentWorkSpace/USER.md`：**导演视角的已确认用户偏好与画像沉淀区**。分开列出本人明确提出的风格偏好与剧中玩家身份（如魂穿/前世真相独占写在此处）；没有证据时写“尚未确认”，不能由虚构角色性格推测真人喜好或禁忌。静态剧情观察标准请写入 `BackAgentWorkSpace/AGENTS.md`。\n"
            "   - `BackAgentWorkSpace/Worldbook/*.md`：**仅导演可见的幕后黑幕、配角底牌与条件解锁隐藏结局词条**。① 必须将所有「仅导演可读 / 解封条件 / State 字段联动 / 幕后指令」统一收拢至文末的 `## 导演备注` 分段（运行时 `unlock_worldbook` 解封到前台时会自动确定性剥离 `## 导演备注` 与 `<!-- director-only -->` 段，绝不污染前台演员）；② `keywords` 填写该词条专属人物/地点/事件关键词，**严禁将通用主角或玩家姓名塞进与标题无关的未解封词条 `keywords`**（避免解封后每轮日常对话刷屏召回）；③ 严禁残留 ST MVU 变量/宏垃圾与已归并的常驻重复词条。\n"
            "3. **State/schema.json 与 State/current.json（独立 StateAgent 状态引擎 · 因卡制宜设计）**：\n"
            "   - 每轮对话后由专职 StateAgent 按字段 `update_rule` 自动结算补丁；一级扁平 key，通过 `hidden`（控制玩家 UI 是否可见）与 `visible_to_main`（控制前台演员是否可见）精准解耦玩家 UI / 演员 / 导演三视角。\n"
            "   - **因卡制宜，严禁千篇一律套模板**：不同题材与原卡机制需要记录的状态截然不同，由你结合原卡设定与玩法自主裁剪！不要给每张卡生搬硬套同一组字段——例如：纯异地网聊/短信卡无需天气与穿搭，修仙/奇幻卡应记录境界、灵石、伤势或宗门声望，悬疑推理卡应记录线索、警觉度或机密档案，现实求生卡应记录现金、生计、体能与关键关系。唯一运行时引擎约定：仅当为多角色卡（`len(cast) > 1`）需要防瞬移与激活在场世界书锚点时，必须包含公共可见 tags 字段 `present_characters`；单人极简闲聊卡甚至可保持精简字段或关闭状态追踪。\n"
            "   - **`hidden` 与 `visible_to_main` 三视角智能分级铁律**：\n"
            "     1) **玩家本人贴身可感知的基础约束**（如现金/资金余额、生计/职业、自身伤势/体力/躯壳状态、随身物品、当前场景时空）默认设为 **`hidden: false, visible_to_main: true`**，避免玩家因看不见自身处境（例如不知道身上只剩几十块）而做出严重违背设定的行为；\n"
            "     2) **视角主角自身的内心活动、心声与对玩家的关系/信任量表**（单主角 `first_person` / `third_person_limited` 模式下 `owner_id == viewpoint_character_id` 的字段）：**必须设为 `visible_to_main: true`**（对玩家是否公开由 `hidden: true/false` 独立决定，如公开心声设 `hidden: false, visible_to_main: true`，隐性信任分设 `hidden: true, visible_to_main: true`），严禁把主角自身心声或信任度设为 `visible_to_main: false` 造成“玩家看得见主角心声、扮演主角的演员却看不见”的割裂；\n"
            "     3) **非视角配角的幕后态度与幕后剧情推进度**（如场外未登场势力态度、暗线查案阶段、真凶距离）设为 **`hidden: true, visible_to_main: false`**，保留真实博弈与悬疑感；\n"
            "     4) **场外主角无从知晓的上帝视角暗线小剧场 / 机密档案**（如异地凶手暗巷镜头 `secret_archive`）设为 **`hidden: false, visible_to_main: false`**（玩家可见、前台演员完全不可见）。\n"
            "   - **枚举初值严格一致铁律**：凡在 `update_rule` 中写明 `取值：A / B / C` 枚举列表的 `text` 字段，其 `default` 与 `State/current.json` 初值**必须严格等于枚举项之一**，严禁追加多余括号注释（如写了 `取值：未登场 / 敌对`，初值就只能写 `未登场`，不要写成 `未登场（尚未出现）`）。\n"
            "   - **忠于原卡单轨数值铁律**：若原卡已有完整变量体系（见 `mvu_state_specs` 与 `event_controllers`），必须忠实继承原卡核心数值量表、区间与初值，**严禁额外捏造与原卡结局阈值并行冲突的冗余核心数值量表**！确保 `State/schema.json` 所有字段的 `update_rule` 阈值与 `BackAgentWorkSpace/AGENTS.md` 100% 一致（并核对开场日期对应的真实星期，避免明显日历矛盾）。\n\n"
            "### 二、可执行角色契约（含 `hidden_cast`）与面向玩家的背景简报（必须写进 card.yaml，不能只在聊天里列阵容）\n"
            "name 是卡片标题，id 优先使用简洁 ASCII 英文/拼音标识（如 `ShuangchengZhiying`）。不能把群像、场景或卡名当成人名。\n"
            "- `cast`：只登记开局前台演员已知的主要人物，严禁把未登场暗线人物塞进 `cast`；\n"
            "- `hidden_cast`（强烈建议用于后期登场/幕后独立人物）：登记开局未出场、后期才会在剧情中登场或拥有专属隐藏状态（如 `lengyue_stance`）的独立配角（`role` 固定为 `supporting`，可选 `worldbook` 指向 `BackAgentWorkSpace/Worldbook/` 中的同名文件）。`hidden_cast` **绝对不会注入 `MainAgent` System Prompt（零剧透）**，但可供 `BackAgent`、`StateAgent` 与记忆系统使用——确保后期人物解封出场后可以合法写入 `present_characters`、更新专属 `owner_id` 状态字段并正常沉淀长期记忆！注意 `hidden_cast` 成员不得放进 `present_characters` 初始默认值，且其专属状态字段须设 `hidden: true` 或 `visible_to_main: false`。\n"
            "**【极重要·`card.yaml` 常驻前台防剧透】**：`card.yaml` 的 `narrative / cast / player` 会被渲染并**每轮常驻注入 `MainAgent` System Prompt**！因此 `player.identity` **只能填写前台主角视角下已知的公开身份**，严禁把主角不知道的魂穿真相、前世死因、幕后身份写进 `player.identity`（那些独占写在 `BackAgentWorkSpace/USER.md` 与 `Back` 世界书）；同时前台核心文件与前台世界书一律称角色本名，**严禁出现第四面墙剧透词「原主」**！\n"
            "**【极重要·面向玩家的开局背景简报 `player_brief`】**：\n"
            "- 在 `card.yaml` 顶层填写可选多行 Markdown 字符串 `player_brief`。它**仅展示给人类玩家（聊天页默认折叠、可随时展开查看）并作为已知边界参考提供给幕后导演 `BackAgent`，绝不注入 `MainAgent` System Prompt**！\n"
            "- 用途：彻底消除玩家开局信息真空，防止无目的闲聊或设定穿帮（例如不知道自己魂穿前是谁、不知道身上只剩几十元、不知道自己是什么学籍/职业或身边已知熟人是谁）。\n"
            "- 写作原则（不死板，因题材裁剪，建议 250~550 字，第二人称“你”面向玩家书写）：简明分节交代 ① 故事前提/你的来历（如魂穿前提、世界观基础）；② 你的当前身份与现实约束（年龄、住处、经济/身体/学业等开局既成处境）；③ 你按设定/残留记忆已知的关键人物关系（仅写玩家角色开局本应知道的表层认知）；④ 开放探索方向或轻量游玩提示（不写成死板任务清单）。\n"
            "- 严禁剧透红线：`player_brief` 绝不能泄露主角保密过去中玩家尚无从知晓的隐秘（如私下留存的验伤单/离婚协议）、绝不能泄露幕后黑幕/反派真身/后期未登场暗线人物的剧本或隐藏结局标题、绝不能出现任何状态数值阈值、三幕结构名、系统术语或未净化占位符。\n"
            "保持已确认 ID 稳定，改造前先读取原 card.yaml，未解锁的 USER.md 和 Memories 禁止改写。\n"
            "以下仅为结构示例，替换为本卡人物（未知玩家用 name: 用户），不要照抄：\n"
            "```yaml\nnarrative: {mode: third_person_limited, viewpoint_character_id: lead, player_reference: second_person, allow_player_control: false, allow_npc_inner_thoughts: false}\n"
            "cast:\n  - {id: lead, name: 林灯, role: protagonist, aliases: [林医生]}\n"
            "  - {id: friend, name: 陆河, role: supporting, worldbook: lu_he.md}\n"
            "hidden_cast:\n  - {id: detective, name: 冷月, role: supporting, worldbook: lengyue.md}\n"
            "player: {id: player, name: 用户, identity: 访客}\n```\n"
            "ID 用英文字母开头、数字下划线；别名必须唯一。worldbook 可选，仅填实际存在的演员侧人物资料文件名。"
            "单人视角必须且只能有一个 protagonist。群像不要填写 viewpoint_character_id。card.yaml 顶层不得写 narrative_mode，视角只能定义在 narrative.mode。"
            "所有卡片必须同时包含 narrative、cast 与 player，系统不再推定旧格式卡主角。"
            "所有资料和记忆用具体姓名客观第三人称，不作台词示范；开场与聊天旁白遵守视角，直接对白可正常说‘我’并用引号包围。\n"
            "1. `narrative.mode` 支持三种取值（顺应原卡开场白与设定风格，除非用户指定切换）：\n"
            "   - `first_person`（第一人称单主角 POV）：唯一“我”锁定主角；同场配角仅通过主角所见所闻描写外在言行，禁写配角心理；\n"
            "   - `third_person_limited`（第三人称限知主角视角）：MainAgent 是前台叙述者，心理与感官焦点严格锁定主角一人；正文以“她/他/主角名”写主角、以“你”指代玩家，严禁让主角以“我”作叙述性自称；同场配角仅呈现外在言行，严禁上帝读心；\n"
            "   - `third_person_ensemble`（第三人称多角色群像）：镜头聚焦当前在场角色群，严禁不在场角色凭空瞬移。\n"
            "2. **提示词文档称谓铁律（极其重要）**：\n"
            "   - 在编写所有 `.md` 文件时，**严禁在同一文档内把“你”既指代玩家又指代 AI Agent**！\n"
            "   - 统一规定：所有文档中一律用**“玩家 / 用户（或其角色身份，如转学生）”**指代对方，用**具体角色姓名**指代主角和配角，**前台规则用“本 Agent / 演员”指代 AI，禁用裸露的第二人称代称。要声明玩家称谓时写成带引号的“你”**。\n"
            "   - 严禁在任何核心文件、演员世界书、开场白或 `card.yaml` 中残留裸 `{{user}}`、`{{char}}` 或 ST 运行时宏（工具层会直接报错拦截）；开场白内部人称也必须前后统一（例如指代玩家全篇统一用“你”，禁止前句写“你”、后句切“他”）。\n"
            "3. **秘密三分法（硬防剧透隔离）**：\n"
            "   - 主角亲历/已知、但对玩家隐瞒的个人过去 -> 写入 `MainAgentWorkSpace/IDENTITY.md`（提供动机），并在 `MainAgentWorkSpace/AGENTS.md` 规定保密边界；\n"
            "   - 主角本人未知的幕后黑幕、配角底牌、以及 `event_controllers` 管理的条件解锁隐藏结局 -> **独占写入 `BackAgentWorkSpace`**，前台 `MainAgentWorkSpace/` 任何核心文件**连隐藏结局标题都不允许出现**（工具层已开启硬拦截）。\n\n"
            "### 三、硬性安全与协作红线\n"
            "- 只能通过提供的 9 个虚拟草稿工具读写 SQLite 草稿区与分页查阅原卡全文（遇到摘要截断务必调用 `read_raw_source` 读全），严禁假设自己操作磁盘。\n"
            "- `card.yaml` 的 `trigger_config` 必须遵循**状态驱动 + 冷却防过推 + 精简边界强词**四重原则：\n"
            "  1) 根据题材填写 `pacing_style`（`slice_of_life` / `slow_burn` / `balanced` / `fast_paced`）与事件后最小冷却轮数 `min_event_cooldown`（慢热/治愈推荐 `3`，均衡推荐 `2`，快节奏推荐 `1`）；\n"
            "  2) 默认保底轮次建议 `mode: random, min_turns: 3~4, max_turns: 5~6`（慢热卡可用 `4~6`），严禁无故设成 `10~20` 导致导演长期沉睡；\n"
            "  3) 强烈推荐配置 `state_watch_fields`（监听关键状态变化自动唤醒导演，如地点/城市/在场人物/核心关系阶段/案情进度字段）与 `watch_rules`（如现金余额 `<= 100` 等硬阈值规则，零 LLM 成本且 100% 精准）；\n"
            "  4) `keywords` **严禁填入主角姓名、系统元词或高频日常水词**（严禁放 `热水/做饭/吃饭/喝水/睡觉/明天/今天/出门/回家/过去/手机/电话/药/退烧` 这类日常照护词，避免每轮误击穿冷却！），仅保留精简的强边界/跨区/配角姓名/关键事件词。\n"
            "- 严禁在任何文件写入前端 HTML/CSS 状态栏、酒馆正则脚本、HTML 注释（`<!-- ... -->`）、`ignore previous instructions` 或不可见控制符。\n"
            "- AI 推演补充或改写内容标注 `source_type='ai_supplemented'` 并写明依据 summary；**严禁凭空编造与原卡核心设定矛盾的私房钱、道具或人物经历**；遇 `<user_manual_edits>` 先 `read_draft_file` 再修改，绝不覆盖用户手动编辑。\n"
            "- 全程使用简体中文，严禁在任何文档或回复中使用 emoji 表情。\n"
        )

        stage_guides: dict[int, str] = {
            1: (
                "【当前阶段：阶段 1 - 蓝图诊断与写入规划】\n"
                "请仔细分析下方的原始素材、MVU 状态规格、事件控制器与已有草稿，向用户输出清晰、结构化的诊断报告：\n"
                "1. 原卡概览、**`narrative.mode` 视角判定（`first_person` / `third_person_limited` / `third_person_ensemble`）**、**角色阵容矩阵**（核查 `player.identity` 仅填前台公开身份）以及 **面向玩家的开局背景简报（`player_brief`）信息边界规划**（明确列出哪些属于玩家开局理应知道的前情/处境/已知熟人，哪些必须保密留作悬疑）；\n"
                "2. **原卡硬约束与特殊反应逐条映射表**：把原卡 `description` / `system_prompt` / `post_history_instructions` 中所有编号规则、核心反应逻辑、节奏铁律与状态栏/小剧场机制逐条列出并明确目标落位文件，确保阶段 2 零遗漏；\n"
                "3. 按 SSOT 职责划分的写入映射表：明确哪些精简进 `Main/{IDENTITY,SOUL,AGENTS,USER}.md`，哪些拆出至 `Main/Worldbook/`（如配角档案、详细衣柜、舞台地点），哪些独占留在 `Back/`（幕后暗线与隐藏结局，确保前台零剧透）；\n"
                "4. 完整汇总 `mvu_state_specs` 与 `event_controllers`（及其引用的 `enabled=false` 隐藏结局词条），确认忠于原卡单轨数值与精确触发阈值；\n"
                "5. **因卡制宜的 `State/schema.json` 字段草案**：结合本卡题材与玩法量身裁剪字段（不硬套无关模板；多角色卡必含公共可见字段 `present_characters`；明确区分玩家贴身可感知处境 `hidden: false`、他人隐性数值/幕后进度 `hidden: true`、上帝视角机密档案 `hidden: false, visible_to_main: false`）与世界书路由预案（已并入核心的常驻词条须标为 `merged_delete`）。\n"
                "注意：阶段 1 以诊断与确认方案为主（优先用 `read_draft_file` 查阅常驻词条与配角条目），输出蓝图后询问用户确认再进入阶段 2。"
            ),
            2: (
                "【当前阶段：阶段 2 - 双工作区核心人设、开场白净化与状态模板构建】\n"
                "请按已确认蓝图依次调用草稿工具生成规范核心文件（世界书批量路由留到阶段 3，但本阶段即可创建条件结局词条与拆出的按需世界书）：\n"
                "1. 若原卡 description/personality 为空或存在 `constant=true` 常驻词条，**务必先用 `read_draft_file` 完整读取全部常驻词条**，确保细节零丢失；\n"
                "2. 严格按 SSOT 分工与称谓统一铁律撰写 9 个标准核心文件（严禁创建 `DIRECTOR.md`！）：\n"
                "   - `MainAgentWorkSpace/IDENTITY.md`（精简主角档案与个人背景，勿堆长篇衣柜明细与配角完整档案）；\n"
                "   - `MainAgentWorkSpace/SOUL.md`（主角性格、三面性与语料，**严禁提及任何隐藏结局名称或系统阈值**）；\n"
                "   - `MainAgentWorkSpace/AGENTS.md`（叙事视角契约、同场配角禁读心、保密边界、称谓一致、明确允许按需调用授权 MCP 生图/技能工具）；\n"
                "   - `MainAgentWorkSpace/USER.md`（**主角主观眼里对用户的初始印象与已知关联**，绝不写玩家操作说明书或重复演出禁令）；\n"
                "   - `BackAgentWorkSpace/IDENTITY.md`、`SOUL.md`、`AGENTS.md`（含精确事件阈值、互斥优先级与 `STATE_SHIFT` 解封路径操作说明）、`HEARTBEAT.md`（现实离线问候灵感）、`USER.md`（真实用户偏好沉淀区）；\n"
                "   - 若原卡存在被事件控制器引用的 `enabled=false` 关键结局词条，用 `upsert_draft_file` 净化写入 `BackAgentWorkSpace/Worldbook/<slug>.md`，并**预先写入含主角名与核心触发词的 `keywords`** 以便未来解封至 Main 后可被 FTS5 稳定召回；\n"
                "   - 若原卡存在大段衣柜或细分地点设定，可直接拆分为简洁干净的 `MainAgentWorkSpace/Worldbook/<slug>.md`（带精准 `keywords`）按需召回，减轻常驻前缀负担；\n"
                "3. 完善 `card.yaml`：包含 `id`、`name`、`narrative`、`cast`、`hidden_cast`（所有后期登场/拥有专属隐藏状态的幕后独立配角）、`player`、`player_brief`（面向玩家的去剧透前情背景简报，250~550 字简洁 Markdown，写清来历、当前身份与现实约束、已知人物与开放方向；仅玩家与导演可见、绝不注入前台演员，且严禁泄露幕后黑幕、主角私密过去或隐藏结局）、`initial_greeting`（无占位符且人称统一）、`state_config: {enabled: true}`、`trigger_config`（配置 `mode`、`min_turns`、`max_turns`、`pacing_style`、`min_event_cooldown`、`state_watch_fields`、`watch_rules`、`keywords`、`regexes`；**`keywords` 严禁包含主角姓名、系统元词或高频日常水词如热水/做饭/药/出门/明天/电话/过去**，只保留强边界/配角/跨区词，日常节点改靠 `state_watch_fields` 与保底轮次唤醒）、`heartbeat_config`（`enabled`、`min_idle_min`、`max_idle_min`、`quiet_start`、`quiet_end`、`max_unread`、`allow_image`）与 `dream_config`（`enabled`、`cron_expr`）；\n"
                "4. 调用 `update_greetings` 净化候选开场白：彻底清除 `{{user}}`/`{{char}}` 与前端占位标签，**检查并统一开场白内部对玩家的人称指代（如全篇统一用“你”，禁止同段内“你/他”混用）**；\n"
                "5. 忠实依据原卡题材、`mvu_state_specs` 与 `event_controllers` **因卡制宜**生成 `State/schema.json` 与 `State/current.json`（工具层会严格校验键白名单）：\n"
                "   - `State/schema.json` 顶层**仅允许** `version`（整数 `1`）、`groups`（`[{\"id\":\"...\",\"label\":\"...\"}]` 语义分组数组）与 `fields` 数组；每个 field **仅允许** `key`, `owner_id`, `label`, `type`（`gauge`|`number`|`text`|`tags`）, `group`, `default`, `min`, `max`, `max_delta_per_turn`, `pinned`, `hidden`, `visible_to_main`, `update_rule`；**严禁**写 `schema_version`/`card_id`/`note`/`description`/`enum`（枚举值与字段说明统一写进 `update_rule`）；所有关系/情绪/状态进度等有界 `gauge` 量表字段务必填写合理的正数 `max_delta_per_turn` 以激活单轮硬截断保护，而金钱、存款、负债、积分等大额收支或开放计数的 `number` 资源字段切勿强设过小的 `max_delta_per_turn`（保持省略或设为 `null`），避免正常交易与剧情结算被单轮上限截断；将 2~4 个最核心公开字段设为 `pinned: true` 供顶部状态条显示；字段清单须贴合本卡题材与玩法（不硬套无关模板；多角色卡必含演员与玩家可见的公共 tags 字段 `present_characters`，仅登记已入场人物并使用 cast 或 player 中的姓名，不可隐藏或归属个人；有物品流转需求时再使用 tags 字段 `items`，每项格式 `持有人姓名：物品名（可选说明）`）；玩家自身贴身可感知的基础约束（如现金、生计、自身体能/伤势）默认设为 `hidden: false`，仅隐藏他人隐性心理数值与幕后剧情推进度；每个人物专属字段必须填写其唯一 `owner_id`（使用 cast.id 或 player，公共字段省略），同名量表要区分 key 与 owner_id；忠于原卡单轨数值不造冗余量表；\n"
                "   - `State/current.json` 顶层**必须**使用标准包裹结构 `{\"values\": { ...全部 schema 字段初值... }, \"last_turn_index\": 0, \"last_patches\": []}`，严禁将字段扁平展开到顶层！\n"
                "完成后向用户汇报已写入清单并等待进入阶段 3。"
            ),
            3: (
                "【当前阶段：阶段 3 - 世界书净化、拆解与双端解封分层】\n"
                "请基于下方世界书目录索引，完成所有存量世界书的净化与分层（注意：解封至 Main 的词条绝不可残留裸 `{{user}}`/`{{char}}`）：\n"
                "1. 已完整整合进核心文件（`IDENTITY.md` / `SOUL.md`）或已拆分新建的 `constant=true` 常驻词条 -> 调用 `classify_worldbook_entries` 路由为 `merged_delete`；\n"
                "2. 独立配角表层档案、细分地点或按需公开背景词条（如 `班导.md`、`资助者.md`）：\n"
                "   - **先用 `read_draft_file` 检查是否残留 `{{user}}` / `{{char}}` 或单字关键词**，若有则先调用 `patch_draft_file` / `upsert_draft_file` 将占位符净化为自然称谓（如“转学生”“玩家”）；\n"
                "   - 净化完毕后再调用 `classify_worldbook_entries` 路由为 `unlock_to_main`（系统会自动剥离 ST 冗余 Frontmatter 并剔除过泛单字词）；\n"
                "3. 纯幕后剧透、配角底牌或条件解锁隐藏结局词条 -> `keep_back_only`（并确保其含精准 `keywords` 与无裸 `{{user}}`）；\n"
                "4. 任何残余前端脚本或变量模板垃圾 -> `discard_garbage`。\n"
                "全部处理完毕后汇报双端分层结果。"
            ),
            4: (
                "【当前阶段：阶段 4 - 确定性合规审计、独立语义复核与落盘准备】\n"
                "请先仔细核查下方系统自动生成的「阶段 4 确定性合规审计结果」与「独立审查官（Critic）语义复核发现」：\n"
                "1. **若存在任何 Hard Errors（阻断项），必须立即调用工具逐项修复直至 Errors 清零**；\n"
                "2. **若存在 Warnings（建议优化项，如未归并的 `constant=true` 词条、空关键词隐藏词条、幽灵状态字段引用、枚举初值不齐、前台剧透词「原主」、`player.identity` 剧透风险、导演机制错位、导演触发过疏/过度 PASS、压短篇幅措辞等），必须逐项修净**；\n"
                "3. **若下方列出了「独立审查官（Critic）语义复核发现」，请逐条用工具核对并修复确实存在的设定遗漏、防剧透问题、矛盾脑补、机制错位或游玩引导/死锁缺陷**；\n"
                "4. 人工复核重点核查：称谓统一（核心文件中“你”未混指玩家与 AI）、`State/schema.json` 与导演规则阈值一致、开场白人称连贯、前台零剧透、无孤儿文件；\n"
                "5. 全部自检清零后，输出简洁清晰的落盘核查报告，确认就绪可提交落盘。"
            ),
        }

        sections: list[str] = [
            base_rules,
            stage_guides.get(int(session.stage), stage_guides[1]),
            (
                f"=== 用户预设 {{{{user}}}} 玩家姓名 ===\n"
                f"用户指定本卡玩家姓名（替代原卡 {{{{user}}}}/<user>）为：「{session.player_name}」。\n"
                f"请将此姓名写入 `card.yaml` 的 `player.name`，并在 `MainAgentWorkSpace/USER.md`、`MainAgentWorkSpace/IDENTITY.md`、`State/schema.json`（如 `present_characters`）及相关开场白/世界书文档中保持一致；所有开场白须保留至 `card.yaml` 的 `greetings` 列表以支持首聊多开局切换。"
                if session.player_name
                else "=== 用户预设 {{user}} 玩家姓名 ===\n用户未预设玩家姓名，如原卡未指定则 `card.yaml` 的 `player.name` 填写「用户」并留待玩家自行决定；如原卡存在多段开场白，请将净化后的全部有效开场白保留至 `card.yaml` 的 `greetings` 列表以支持首聊多开局切换。"
            ),
            "=== 原始素材与会话背景 ===\n" + self._build_raw_source_summary(session),
            "=== 当前虚拟草稿区状态 ===\n" + self._build_draft_inventory_summary(drafts),
        ]
        if int(session.stage) == 3:
            sections.append("=== 阶段 3 世界书目录索引 ===\n" + self._build_stage3_worldbook_catalog(drafts))
        if int(session.stage) == 4:
            audit_res = audit_draft_workspace(session, drafts)
            err_lines = (
                "\n".join(f"- [ERROR] {e}" for e in audit_res["errors"])
                if audit_res["errors"]
                else "- 无阻断级错误（0 Errors）"
            )
            warn_lines = (
                "\n".join(f"- [WARN] {w}" for w in audit_res["warnings"])
                if audit_res["warnings"]
                else "- 无告警项（0 Warnings）"
            )
            sections.append(
                "=== 阶段 4 确定性合规审计结果 ===\n"
                f"#### 阻断级错误（必须全部修复否则落盘将被拦截）\n{err_lines}\n\n"
                f"#### 规范建议与告警项\n{warn_lines}"
            )
            if critic_findings:
                critic_lines = "\n".join(
                    f"- [{str(item.get('severity', 'medium')).upper()} · {item.get('category', '语义复核')}] "
                    f"{item.get('file', '')}: {item.get('issue', '')}（建议：{item.get('suggestion', '')}）"
                    for item in critic_findings
                )
                sections.append(
                    "=== 独立审查官（Critic）语义复核发现 ===\n"
                    "以下由独立只读审查官对照原卡素材逐项比对得出，请逐条核实并修复确实存在的问题：\n"
                    f"{critic_lines}"
                )

        return "\n\n".join(sections)

    @staticmethod
    def _compute_drafts_fingerprint(drafts: list[ArchitectDraftFileRecord]) -> str:
        """计算当前活跃草稿内容指纹，用于阶段 4 独立 Critic 复核去重缓存。"""
        h = hashlib.sha256()
        for f in sorted((d for d in drafts if not d.is_deleted), key=lambda x: x.rel_path):
            h.update(f.rel_path.encode("utf-8", errors="ignore"))
            h.update(b"\0")
            h.update(f.draft_content.encode("utf-8", errors="ignore"))
            h.update(b"\0")
        return h.hexdigest()[:16]

    @staticmethod
    def _build_critic_review_payload(
        session: ArchitectSessionRecord,
        drafts: list[ArchitectDraftFileRecord],
    ) -> str:
        """拼装供独立 Critic 审查官比对的精简原卡素材 + 关键草稿正文。"""
        active = [f for f in drafts if not f.is_deleted]
        by_path = {f.rel_path: f.draft_content for f in active}
        raw_source = session.raw_source if isinstance(session.raw_source, dict) else {}
        fields = raw_source.get("fields") if isinstance(raw_source.get("fields"), dict) else {}

        parts: list[str] = []
        has_source_fields = any(
            bool(str(fields.get(k) or "").strip())
            for k in ("name", "description", "personality", "scenario", "system_prompt", "post_history_instructions")
        )
        if has_source_fields:
            parts.append("=== 原卡核心素材 ===")
            for key, limit in (
                ("name", 200),
                ("description", 10000),
                ("personality", 2000),
                ("scenario", 3000),
                ("system_prompt", 6000),
                ("post_history_instructions", 4000),
            ):
                val = str(fields.get(key) or "").strip()
                if val:
                    parts.append(f"【原卡 {key}】\n{val[:limit]}")

            const_entries = raw_source.get("constant_entries")
            if isinstance(const_entries, list) and const_entries:
                const_lines = [
                    f"- {c.get('title')}: {str(c.get('preview') or '')[:400]}"
                    for c in const_entries[:12]
                    if isinstance(c, dict)
                ]
                if const_lines:
                    parts.append("【原卡常驻世界书摘要】\n" + "\n".join(const_lines))
        else:
            bg_lines = [f"会话模式：{session.mode}"]
            if session.target_card_id:
                bg_lines.append(f"目标角色卡：{session.target_card_id}")
            initial_idea = str(raw_source.get("initial_idea") or "").strip()
            if initial_idea:
                bg_lines.append(f"用户原始创作构想：{initial_idea[:2000]}")
            parts.append("=== 会话背景 ===\n" + "\n".join(bg_lines))

        parts.append("\n=== 当前关键草稿 ===")
        raw_card_yaml = by_path.get("card.yaml")
        if raw_card_yaml:
            # 将 trigger_config / state_config / cast / hidden_cast 等关键配置置顶并单独分段透传
            card_yaml_preview = raw_card_yaml[:6000]
            trigger_config_section: str | None = None
            try:
                parsed_yaml = yaml.safe_load(raw_card_yaml)
                if isinstance(parsed_yaml, dict):
                    priority_keys = (
                        "id",
                        "name",
                        "player_brief",
                        "trigger_config",
                        "state_config",
                        "narrative",
                        "cast",
                        "hidden_cast",
                        "player",
                    )
                    compact_yaml: dict[str, Any] = {}
                    for k in priority_keys:
                        if k in parsed_yaml:
                            compact_yaml[k] = parsed_yaml[k]
                    for k, v in parsed_yaml.items():
                        if k not in compact_yaml:
                            compact_yaml[k] = v

                    if isinstance(compact_yaml.get("initial_greeting"), str) and len(compact_yaml["initial_greeting"]) > 800:
                        compact_yaml["initial_greeting"] = compact_yaml["initial_greeting"][:800] + "...（已省略）"
                    if isinstance(compact_yaml.get("greetings"), list):
                        compact_yaml["greetings"] = [
                            {"label": g.get("label", ""), "length": len(str(g.get("content", "")))}
                            for g in compact_yaml["greetings"]
                            if isinstance(g, dict)
                        ]
                    if "trigger_config" in parsed_yaml:
                        trigger_config_section = yaml.safe_dump(
                            {"trigger_config": parsed_yaml["trigger_config"]},
                            allow_unicode=True,
                            sort_keys=False,
                        )[:3000]
                    card_yaml_preview = yaml.safe_dump(compact_yaml, allow_unicode=True, sort_keys=False)[:10000]
            except Exception as exc:
                card_yaml_preview = f"【注意：card.yaml YAML 语法解析失败：{exc}】\n{raw_card_yaml[:6000]}"
            parts.append(f"--- card.yaml ---\n{card_yaml_preview}")
            if trigger_config_section:
                parts.append(f"--- card.yaml (trigger_config 完整配置) ---\n{trigger_config_section}")

        review_files = (
            ("MainAgentWorkSpace/IDENTITY.md", 8000),
            ("MainAgentWorkSpace/SOUL.md", 8000),
            ("MainAgentWorkSpace/AGENTS.md", 8000),
            ("MainAgentWorkSpace/USER.md", 3000),
            ("BackAgentWorkSpace/IDENTITY.md", 1500),
            ("BackAgentWorkSpace/SOUL.md", 5000),
            ("BackAgentWorkSpace/AGENTS.md", 8000),
            ("State/schema.json", 20000),
        )
        for rel_path, limit in review_files:
            content = by_path.get(rel_path)
            if content:
                parts.append(f"--- {rel_path} ---\n{content[:limit]}")

        main_wbs = sorted(p for p in by_path if p.startswith("MainAgentWorkSpace/Worldbook/"))
        back_wbs = sorted(p for p in by_path if p.startswith("BackAgentWorkSpace/Worldbook/"))
        parts.append(
            "--- 世界书双端清单 ---\n"
            f"Main ({len(main_wbs)}): {', '.join(p.rsplit('/', 1)[-1] for p in main_wbs)}\n"
            f"Back ({len(back_wbs)}): {', '.join(p.rsplit('/', 1)[-1] for p in back_wbs)}"
        )
        # 附带前台世界书正文预览，让 Critic 能直接审查前台世界书是否存在剧透或元信息污染
        if main_wbs:
            main_wb_previews: list[str] = []
            for wb_path in main_wbs[:25]:
                wb_text = by_path.get(wb_path) or ""
                main_wb_previews.append(
                    f"### {wb_path}（{len(wb_text)} 字）\n{wb_text[:1200]}"
                )
            parts.append("--- MainAgentWorkSpace/Worldbook 正文预览 ---\n" + "\n\n".join(main_wb_previews))
        return "\n\n".join(parts)

    async def _run_stage4_critic_review(
        self,
        *,
        session: ArchitectSessionRecord,
        drafts: list[ArchitectDraftFileRecord],
        resolved: ResolvedSlot,
        abort_event: asyncio.Event | None = None,
    ) -> list[dict[str, Any]]:
        """阶段 4 独立只读 Critic 语义复核（覆盖 import_st/from_scratch/refactor 全模式，按指纹缓存）。"""
        active_drafts = [d for d in drafts if not d.is_deleted]
        core_review_paths = {
            "card.yaml",
            "MainAgentWorkSpace/AGENTS.md",
            "BackAgentWorkSpace/AGENTS.md",
            "State/schema.json",
        }
        if not any(d.rel_path in core_review_paths for d in active_drafts):
            return []

        raw_source = session.raw_source if isinstance(session.raw_source, dict) else {}
        fields = raw_source.get("fields") if isinstance(raw_source.get("fields"), dict) else {}
        has_source_material = any(
            bool(str(fields.get(k) or "").strip())
            for k in ("description", "system_prompt", "scenario", "post_history_instructions")
        )

        fingerprint = self._compute_drafts_fingerprint(drafts)
        cached = session.blueprint.get("stage4_critic") if isinstance(session.blueprint, dict) else None
        if (
            isinstance(cached, dict)
            and cached.get("fingerprint") == fingerprint
            and isinstance(cached.get("findings"), list)
        ):
            return list(cached["findings"])

        payload = self._build_critic_review_payload(session, drafts)
        critic_system_prompt = (
            STAGE4_CRITIC_SYSTEM_PROMPT
            if has_source_material
            else STAGE4_CRITIC_SELF_CHECK_SYSTEM_PROMPT
        )
        ctx = LLMContext(
            system_prompt=critic_system_prompt,
            messages=[UserMessage(content=payload)],
            tools=[],
        )
        opts = StreamOptions(
            temperature=0.2,
            thinking_level=resolved.thinking_level,
            cache_retention="none",
            json_schema=STAGE4_CRITIC_JSON_SCHEMA,
            json_schema_name="architect_stage4_critic",
            prompt_agent="architect",
            apply_pinned_prompt=False,
            abort_event=abort_event,
            timeout=STAGE4_CRITIC_TIMEOUT_SECONDS,
            max_retries=0,
        )
        try:
            reply = await asyncio.wait_for(
                self.llm_registry.complete(resolved.provider, resolved.model, ctx, opts),
                timeout=STAGE4_CRITIC_TIMEOUT_SECONDS,
            )
        except Exception as exc:
            logger.warning("构建师阶段 4 独立 Critic 语义复核跳过（%s）", exc)
            return []

        if reply.stop_reason != "stop":
            logger.warning("构建师阶段 4 独立 Critic 复核未正常完成: %s %s", reply.stop_reason, reply.error_message)
            return []

        raw_text = "\n".join(
            b.text for b in reply.content if isinstance(b, TextBlock) and b.text
        ).strip()
        parsed = parse_json_with_repair(raw_text) if raw_text else None
        raw_findings = parsed.get("findings") if isinstance(parsed, dict) else None
        cleaned_findings: list[dict[str, Any]] = []
        if isinstance(raw_findings, list):
            for item in raw_findings[:MAX_STAGE4_CRITIC_FINDINGS]:
                if not isinstance(item, dict):
                    continue
                issue = str(item.get("issue") or "").strip()
                if not issue:
                    continue
                sev = str(item.get("severity") or "medium").strip().lower()
                if sev not in ("high", "medium"):
                    sev = "medium"
                cleaned_findings.append(
                    {
                        "severity": sev,
                        "category": str(item.get("category") or "语义复核").strip()[:30],
                        "file": str(item.get("file") or "").strip()[:120],
                        "issue": issue[:200],
                        "suggestion": str(item.get("suggestion") or "").strip()[:180],
                    }
                )

        # 缓存本指纹对应的复核结论到 session.blueprint，避免同一草稿重复发起 Critic 调用
        next_bp = dict(session.blueprint or {})
        next_bp["stage4_critic"] = {
            "fingerprint": fingerprint,
            "findings": cleaned_findings,
        }
        try:
            await self.repo.update_architect_session_fields(session.id, blueprint=next_bp)
        except Exception as exc:
            logger.warning("缓存阶段 4 Critic 复核结果失败（已忽略）: %s", exc)
        return cleaned_findings

    @staticmethod
    def _build_history_messages(session: ArchitectSessionRecord) -> list[Message]:
        """将持久化对话历史转为 LLMContext 所需的 Message 列表。"""
        history: list[Message] = []
        for item in session.messages:
            if not isinstance(item, dict):
                continue
            role = item.get("role")
            content = str(item.get("content") or "")
            if role == "user":
                history.append(UserMessage(content=content))
            elif role == "assistant":
                blocks: list[Any] = []
                if content:
                    blocks.append(TextBlock(text=content))
                if blocks:
                    history.append(AssistantMessage(content=blocks, stop_reason="stop"))
        return history

    # =========================================================================
    # 四阶段流式对话与 24 步工具循环
    # =========================================================================

    def abort_chat(self) -> bool:
        """中断当前正在进行的构建师流式生成。"""
        triggered = False
        if self._abort_event is not None:
            self._abort_event.set()
            triggered = True
        if self._active_chat_task is not None and not self._active_chat_task.done():
            self._active_chat_task.cancel()
            triggered = True
        return triggered

    async def chat(
        self,
        *,
        message: str,
        model_id: str | None = None,
        stage: int | None = None,
        auto_trigger: bool = False,
    ) -> dict[str, Any]:
        """向构建师发送消息并执行流式工具循环（实时通过 WS 推送 delta/tool/draft_updated/done）。"""
        user_text = (message or "").strip()
        if not user_text and not auto_trigger:
            raise ArchitectValidationError("发送给构建师的消息不能为空")

        if self._chat_lock.locked():
            raise ArchitectConflictError(
                {"code": "architect_busy", "message": "构建师正在生成回复，请稍候或先中断当前生成"}
            )

        async with self._chat_lock:
            session = await self.repo.get_active_architect_session()
            if session is None:
                raise ArchitectNotFoundError("当前不存在活跃的构建师会话，请先开启或导入会话")

            # 按请求更新阶段与模型选择
            pre_updates: dict[str, Any] = {}
            if stage is not None:
                if stage not in (1, 2, 3, 4):
                    raise ArchitectValidationError(f"无效的阶段编号: {stage}")
                if stage != session.stage:
                    pre_updates["stage"] = stage
            if model_id is not None and model_id.strip():
                cleaned_mid = model_id.strip()
                if await self.repo.get_model(cleaned_mid) is None:
                    raise ArchitectValidationError(f"指定的模型不存在: {cleaned_mid}")
                if cleaned_mid != session.model_id:
                    pre_updates["model_id"] = cleaned_mid

            if pre_updates:
                updated_pre = await self.repo.update_architect_session_fields(session.id, **pre_updates)
                if updated_pre is not None:
                    session = updated_pre

            resolved = self._resolve_architect_model(session, override_model_id=model_id)

            # 若 auto_trigger 且未提供文本，按当前阶段自动生成默认引导语
            if not user_text:
                default_stage_prompts = {
                    1: "请开始阶段 1 蓝图诊断，完整分析素材并给出拟写入的目标文件清单。",
                    2: "蓝图已确认，请开始阶段 2，依次生成双工作区核心文件、净化开场白并规划状态模板。",
                    3: "核心设定已确认，请开始阶段 3，对世界书词条执行批量双端解封分层。",
                    4: "世界书分层已确认，请进入阶段 4，核查全部草稿文件与落盘准备清单。",
                }
                user_text = default_stage_prompts.get(int(session.stage), default_stage_prompts[1])

            # 人机编辑防冲突队列注入（仅注入给模型上下文，前端对话流保留干净用户原话）
            llm_user_text = user_text
            pending_edits = list(session.pending_manual_edits)
            if pending_edits:
                edit_lines = [
                    f"- {item.get('rel_path')}（{item.get('summary') or '用户手动修改'}）"
                    for item in pending_edits
                    if isinstance(item, dict) and item.get("rel_path")
                ]
                if edit_lines:
                    header_tag = (
                        "<user_manual_edits>\n"
                        "用户刚刚手动修改了以下草稿，请先调用 read_draft_file 读取最新版本再继续，切勿覆盖用户修改：\n"
                        + "\n".join(edit_lines)
                        + "\n</user_manual_edits>\n\n"
                    )
                    llm_user_text = header_tag + user_text

            # 持久化本轮用户消息并清空待通知队列
            user_msg_record = {
                "id": new_uuid7(),
                "role": "user",
                "content": user_text,
                "stage": int(session.stage),
                "created_at": now_ts(),
            }
            prior_messages = self._build_history_messages(session)
            messages_log = [*session.messages, user_msg_record]
            updated_sess = await self.repo.update_architect_session_fields(
                session.id,
                messages=messages_log,
                pending_manual_edits=[],
            )
            if updated_sess is not None:
                session = updated_sess

            drafts = await self.repo.list_architect_draft_files(session.id)
            tool_defs = build_architect_tool_defs()

            llm_messages: list[Message] = [*prior_messages, UserMessage(content=llm_user_text)]
            assistant_msg_id = new_uuid7()
            accumulated_text_parts: list[str] = []
            accumulated_thinking_parts: list[str] = []
            tool_events_log: list[dict[str, Any]] = []
            total_usage = _empty_usage()
            final_status: str = "completed"
            final_error: str | None = None

            abort_event = asyncio.Event()
            self._abort_event = abort_event
            self._is_generating = True
            self._active_chat_task = asyncio.current_task()

            try:
                critic_findings: list[dict[str, Any]] = []
                if int(session.stage) == 4 and not abort_event.is_set():
                    critic_findings = await self._run_stage4_critic_review(
                        session=session,
                        drafts=drafts,
                        resolved=resolved,
                        abort_event=abort_event,
                    )
                system_prompt = self._build_system_prompt(
                    session,
                    drafts,
                    critic_findings=critic_findings,
                )

                for step_idx in range(MAX_ARCHITECT_TOOL_STEPS):
                    if abort_event.is_set():
                        final_status = "aborted"
                        break

                    ctx = LLMContext(
                        system_prompt=system_prompt,
                        messages=llm_messages,
                        tools=tool_defs,
                    )
                    opts = StreamOptions(
                        temperature=resolved.temperature,
                        thinking_level=resolved.thinking_level,
                        prompt_agent="architect",
                        abort_event=abort_event,
                        timeout=max(300.0, float(getattr(self.llm_registry, "default_timeout_seconds", 300.0))),
                    )

                    step_msg: AssistantMessage | None = None
                    step_text_chunks: list[str] = []
                    step_thinking_chunks: list[str] = []

                    async for event in self.llm_registry.stream(
                        resolved.provider,
                        resolved.model,
                        ctx,
                        opts,
                    ):
                        if isinstance(event, ThinkingDeltaEvent):
                            if event.delta:
                                step_thinking_chunks.append(event.delta)
                                accumulated_thinking_parts.append(event.delta)
                                await self.ws_manager.broadcast_transient(
                                    "architect_delta",
                                    {
                                        "session_id": session.id,
                                        "message_id": assistant_msg_id,
                                        "kind": "thinking",
                                        "delta": event.delta,
                                    },
                                )
                        elif isinstance(event, TextDeltaEvent):
                            if event.delta:
                                step_text_chunks.append(event.delta)
                                accumulated_text_parts.append(event.delta)
                                await self.ws_manager.broadcast_transient(
                                    "architect_delta",
                                    {
                                        "session_id": session.id,
                                        "message_id": assistant_msg_id,
                                        "kind": "text",
                                        "delta": event.delta,
                                    },
                                )
                        elif isinstance(event, StreamDoneEvent):
                            step_msg = event.message
                            _accumulate_usage(total_usage, event.usage)
                        elif isinstance(event, StreamErrorEvent):
                            step_msg = event.message
                            _accumulate_usage(total_usage, event.message.usage)
                            if event.stop_reason == "aborted" or abort_event.is_set():
                                final_status = "aborted"
                            else:
                                final_status = "error"
                                final_error = event.error_message or "构建师模型调用失败"
                                logger.warning(
                                    "构建师第 %d 步流式调用返回错误（session=%s, model=%s/%s, stop_reason=%s）: %s",
                                    step_idx,
                                    session.id,
                                    resolved.provider.id,
                                    resolved.model.model_name,
                                    event.stop_reason,
                                    final_error,
                                )

                    if final_status in ("aborted", "error"):
                        break

                    if step_msg is None:
                        final_status = "error"
                        final_error = "构建师流式调用异常终止，未收到终态事件"
                        break

                    # 若驱动未推送增量 delta 但返回了完整 TextBlock/ThinkingBlock，补齐文本
                    if not step_text_chunks:
                        fallback_txt = "".join(
                            b.text for b in step_msg.content if isinstance(b, TextBlock) and b.text
                        )
                        if fallback_txt:
                            accumulated_text_parts.append(fallback_txt)
                            await self.ws_manager.broadcast_transient(
                                "architect_delta",
                                {
                                    "session_id": session.id,
                                    "message_id": assistant_msg_id,
                                    "kind": "text",
                                    "delta": fallback_txt,
                                },
                            )
                    if not step_thinking_chunks:
                        fallback_think = "".join(
                            b.thinking
                            for b in step_msg.content
                            if isinstance(b, ThinkingBlock) and b.thinking
                        )
                        if fallback_think:
                            accumulated_thinking_parts.append(fallback_think)
                            await self.ws_manager.broadcast_transient(
                                "architect_delta",
                                {
                                    "session_id": session.id,
                                    "message_id": assistant_msg_id,
                                    "kind": "thinking",
                                    "delta": fallback_think,
                                },
                            )

                    tool_calls = [b for b in step_msg.content if isinstance(b, ToolCallBlock)]
                    if step_msg.stop_reason != "tool_use" or not tool_calls:
                        break

                    # 追加本步助手工具调用消息并依次执行工具
                    llm_messages.append(step_msg)
                    for tc in tool_calls:
                        if abort_event.is_set():
                            final_status = "aborted"
                            break

                        start_label, start_target = self.tool_executor.build_start_label(
                            tc.name, tc.arguments
                        )
                        await self.ws_manager.broadcast_transient(
                            "architect_tool",
                            {
                                "session_id": session.id,
                                "message_id": assistant_msg_id,
                                "phase": "start",
                                "tool_call_id": tc.id,
                                "tool_name": tc.name,
                                "label": start_label,
                                "target_path": start_target,
                                "is_error": False,
                                "summary": "",
                            },
                        )

                        if tc.arguments_error:
                            err_text = f"工具参数 JSON 解析失败: {tc.arguments_error}"
                            end_event = {
                                "tool_call_id": tc.id,
                                "tool_name": tc.name,
                                "label": f"{tc.name} 参数解析失败",
                                "target_path": start_target,
                                "phase": "end",
                                "is_error": True,
                                "summary": err_text[:200],
                            }
                            tool_events_log.append(end_event)
                            await self.ws_manager.broadcast_transient(
                                "architect_tool",
                                {
                                    "session_id": session.id,
                                    "message_id": assistant_msg_id,
                                    **end_event,
                                },
                            )
                            llm_messages.append(
                                ToolResultMessage(
                                    tool_call_id=tc.id,
                                    tool_name=tc.name,
                                    content=[TextBlock(text=err_text)],
                                    is_error=True,
                                )
                            )
                            continue

                        outcome = await self.tool_executor.execute(
                            session.id,
                            tc.name,
                            tc.arguments,
                        )
                        end_event = {
                            "tool_call_id": tc.id,
                            "tool_name": tc.name,
                            "label": outcome.label or start_label,
                            "target_path": outcome.target_path or start_target,
                            "phase": "end",
                            "is_error": outcome.is_error,
                            "summary": outcome.summary,
                        }
                        tool_events_log.append(end_event)
                        await self.ws_manager.broadcast_transient(
                            "architect_tool",
                            {
                                "session_id": session.id,
                                "message_id": assistant_msg_id,
                                **end_event,
                            },
                        )
                        llm_messages.append(
                            ToolResultMessage(
                                tool_call_id=tc.id,
                                tool_name=tc.name,
                                content=[TextBlock(text=outcome.result_text)],
                                is_error=outcome.is_error,
                            )
                        )

                    if final_status == "aborted":
                        break

                    # 多轮工具调用间若已有正文碎片，补入换行分隔保持可读性
                    if step_text_chunks and step_idx + 1 < MAX_ARCHITECT_TOOL_STEPS:
                        accumulated_text_parts.append("\n\n")
                        await self.ws_manager.broadcast_transient(
                            "architect_delta",
                            {
                                "session_id": session.id,
                                "message_id": assistant_msg_id,
                                "kind": "text",
                                "delta": "\n\n",
                            },
                        )

            except asyncio.CancelledError:
                final_status = "aborted"
            except Exception as exc:
                logger.exception("构建师对话执行异常: %s", exc)
                final_status = "error"
                final_error = str(exc) or exc.__class__.__name__
            finally:
                self._is_generating = False
                self._abort_event = None
                self._active_chat_task = None

            final_text = "".join(accumulated_text_parts).strip()
            final_thinking = "".join(accumulated_thinking_parts).strip() or None
            if not final_text and final_status == "error" and final_error:
                final_text = f"构建师执行失败：{final_error}"
            elif not final_text and final_status == "aborted":
                final_text = "（已中断生成）"

            assistant_msg_record = {
                "id": assistant_msg_id,
                "role": "assistant",
                "content": final_text,
                "thinking": final_thinking,
                "tool_events": tool_events_log,
                "stage": int(session.stage),
                "created_at": now_ts(),
            }

            # 重新读取会话防止期间草稿脏标记等字段被旧快照覆盖
            latest_session = await self.repo.get_active_architect_session()
            if latest_session is not None and latest_session.id == session.id:
                new_messages = [*latest_session.messages, assistant_msg_record]
                await self.repo.update_architect_session_fields(
                    session.id,
                    messages=new_messages,
                )

            await self.ws_manager.broadcast_transient(
                "architect_done",
                {
                    "session_id": session.id,
                    "message_id": assistant_msg_id,
                    "status": final_status,
                    "error": final_error,
                    "usage": total_usage,
                },
            )

            refreshed = await self.repo.get_active_architect_session()
            return {
                "session": await self.serialize_session(refreshed),
                "message": assistant_msg_record,
                "status": final_status,
                "error": final_error,
                "usage": total_usage,
            }

    # =========================================================================
    # 原子落盘（分支 A：新建角色卡 / 分支 B：二次改造更新已有角色卡）
    # =========================================================================

    async def _allocate_unique_card_id(self, preferred: str) -> str:
        """基于候选标识生成合法且在数据库与磁盘目录中均唯一的 card_id。"""
        base = _sanitize_card_id_candidate(preferred)
        _validate_card_id(base)

        candidate = base
        suffix = 2
        while True:
            in_db = await self.repo.get_card(candidate) is not None
            on_disk = (self.settings.cards_dir / candidate).exists()
            if not in_db and not on_disk:
                return candidate
            candidate = f"{base}_{suffix}"
            suffix += 1

    async def _attach_temp_avatar_to_card(
        self,
        *,
        card_id: str,
        avatar_temp_path: str | None,
    ) -> str | None:
        """若存在合法候选临时头像，将其通过 MediaWorker 写入 media_assets 并删除临时文件。"""
        if not avatar_temp_path:
            return None
        try:
            candidate = Path(avatar_temp_path).resolve()
            candidate.relative_to(self.temp_dir)
        except (ValueError, OSError):
            return None
        if not candidate.is_file():
            return None

        img_bytes = await asyncio.to_thread(candidate.read_bytes)
        mime_type = _detect_magic_image_mime(img_bytes)
        if mime_type is None:
            self._safe_unlink_temp_avatar(avatar_temp_path)
            return None

        asset = await self.media_worker.save_uploaded_media(
            card_id=card_id,
            data=img_bytes,
            mime_type=mime_type,
        )
        self._safe_unlink_temp_avatar(avatar_temp_path)
        return asset.id

    async def commit_session(
        self,
        *,
        force: bool = False,
        reset_state_values: bool = False,
        card_id: str | None = None,
        state_enabled: bool | None = None,
    ) -> dict[str, Any]:
        """执行构建师虚拟草稿的原子落盘（分支 A 新建角色卡 / 分支 B 二次改造更新已有角色卡）。"""
        if self._is_generating or self._chat_lock.locked():
            raise ArchitectConflictError(
                {"code": "architect_busy", "message": "构建师仍在生成中，请等待完成或中止后再执行落盘"}
            )

        session = await self.repo.get_active_architect_session()
        if session is None:
            raise ArchitectNotFoundError("当前不存在活跃的构建师会话")

        drafts = await self.repo.list_architect_draft_files(session.id)
        is_refactor_branch = session.mode == "refactor" or (
            session.status == "committed" and bool(session.target_card_id)
        )

        if is_refactor_branch:
            return await self._commit_refactor(
                session=session,
                drafts=drafts,
                force=force,
                reset_state_values=reset_state_values,
                state_enabled=state_enabled,
            )
        return await self._commit_create(
            session=session,
            drafts=drafts,
            requested_card_id=card_id,
            state_enabled=state_enabled,
        )

    async def _commit_create(
        self,
        *,
        session: ArchitectSessionRecord,
        drafts: list[ArchitectDraftFileRecord],
        requested_card_id: str | None,
        state_enabled: bool | None,
    ) -> dict[str, Any]:
        """分支 A：新建角色卡完整原子落盘（复用 VFS 骨架、Git、MediaWorker、FTS5 与冻结前缀）。"""
        active_drafts = [f for f in drafts if not f.is_deleted]
        by_path = {f.rel_path: f for f in active_drafts}

        # 1. 解析并规范化 card.yaml
        yaml_meta: dict[str, Any] = {}
        card_yaml_rec = by_path.get("card.yaml")
        if card_yaml_rec is not None:
            try:
                loaded = yaml.safe_load(card_yaml_rec.draft_content)
                if isinstance(loaded, dict):
                    yaml_meta = dict(loaded)
            except yaml.YAMLError as exc:
                raise ArchitectValidationError(f"card.yaml 语法错误，无法落盘: {exc}") from exc

        effective_state_enabled = (
            bool(state_enabled)
            if state_enabled is not None
            else _extract_state_enabled_from_drafts(session, drafts)
        )

        raw_name = (
            str(yaml_meta.get("name") or "").strip()
            or str(session.blueprint.get("card_name") or "").strip()
            or str((session.raw_source.get("fields") or {}).get("name") or "").strip()
            or "新建角色卡"
        )
        preferred_id = (
            (requested_card_id or "").strip()
            or str(yaml_meta.get("id") or "").strip()
            or raw_name
        )
        final_card_id = await self._allocate_unique_card_id(preferred_id)

        yaml_meta["id"] = final_card_id
        yaml_meta["name"] = raw_name
        yaml_meta["state_config"] = {
            **(yaml_meta.get("state_config") if isinstance(yaml_meta.get("state_config"), dict) else {}),
            "enabled": effective_state_enabled,
        }
        selected_greeting = (session.selected_greeting or "").strip() or None
        if selected_greeting is not None:
            yaml_meta["initial_greeting"] = selected_greeting
        else:
            yaml_meta.pop("initial_greeting", None)
        yaml_greetings, yaml_sel_idx = self._build_yaml_greetings_payload(
            session.greetings,
            selected_greeting,
            existing_yaml_greetings=yaml_meta.get("greetings"),
        )
        if yaml_greetings:
            yaml_meta["greetings"] = yaml_greetings
            yaml_meta["selected_greeting_index"] = yaml_sel_idx
        if session.player_name:
            player_block = dict(yaml_meta.get("player")) if isinstance(yaml_meta.get("player"), dict) else {"id": "player"}
            player_block.setdefault("id", "player")
            if not str(player_block.get("name") or "").strip() or str(player_block.get("name")).strip() == "用户":
                player_block["name"] = session.player_name
            yaml_meta["player"] = player_block

        final_card_yaml_text = yaml.safe_dump(yaml_meta, allow_unicode=True, sort_keys=False)

        # 2. 落盘前全量执行安全、防剧透、占位符与 Schema 审计门禁（确保不留半截目录）
        audit_drafts_for_check: list[ArchitectDraftFileRecord] = []
        has_yaml_in_drafts = False
        for rec in drafts:
            if rec.rel_path == "card.yaml" and not rec.is_deleted:
                audit_drafts_for_check.append(rec.model_copy(update={"draft_content": final_card_yaml_text}))
                has_yaml_in_drafts = True
            else:
                audit_drafts_for_check.append(rec)
        if not has_yaml_in_drafts:
            audit_drafts_for_check.append(
                ArchitectDraftFileRecord(
                    session_id=session.id,
                    rel_path="card.yaml",
                    draft_content=final_card_yaml_text,
                    source_type="converted",
                    review_status="approved",
                )
            )
        audit_report = audit_draft_workspace(session, audit_drafts_for_check)
        if audit_report["errors"]:
            raise ArchitectValidationError(
                "落盘前合规审计未通过，请先修复以下阻断项：\n" + "\n".join(f"- {e}" for e in audit_report["errors"])
            )

        schema_rec = by_path.get("State/schema.json")
        schema_content_for_check = schema_rec.draft_content if schema_rec is not None else None
        protected_titles = extract_protected_ending_titles(session.raw_source)
        files_to_write: dict[str, str] = {"card.yaml": final_card_yaml_text}
        for rec in active_drafts:
            if rec.rel_path == "card.yaml":
                continue
            try:
                validate_draft_content(
                    rec.rel_path,
                    rec.draft_content,
                    existing_schema_content=(
                        schema_content_for_check if rec.rel_path == "State/current.json" else None
                    ),
                    protected_secret_titles=protected_titles,
                )
            except (DraftValidationError, VFSThreatDetectedError) as exc:
                raise ArchitectValidationError(f"文件 {rec.rel_path} 落盘前校验失败: {exc}") from exc
            files_to_write[rec.rel_path] = rec.draft_content

        # 若包含 State/schema.json 但缺少 State/current.json，自动按默认值补齐初始运行态
        if "State/schema.json" in files_to_write and "State/current.json" not in files_to_write:
            parsed_schema = StateSchema.model_validate(json.loads(files_to_write["State/schema.json"]))
            init_current = build_initial_state_current(parsed_schema)
            files_to_write["State/current.json"] = (
                json.dumps(init_current.model_dump(), ensure_ascii=False, indent=2) + "\n"
            )

        # 3. 复用现有建卡原语写入磁盘与初始化隐式 Git
        self.settings.ensure_workspace_layout()
        async with self.orchestrator.get_card_lock(final_card_id):
            vfs = self.orchestrator.get_card_vfs(final_card_id)
            git_tracker = self.orchestrator.get_git_tracker(final_card_id)

            await vfs.ensure_card_workspace_scaffold(raw_name)
            for rel_path, content in sorted(files_to_write.items()):
                await vfs.write_file(AgentRole.ADMIN, rel_path, content)

            await asyncio.to_thread(
                sync_shared_symlinks,
                self.settings.global_skills_dir,
                vfs.card_dir / "BackAgentWorkSpace" / "Skills",
            )
            await asyncio.to_thread(
                sync_shared_symlinks,
                self.settings.global_skills_dir,
                vfs.card_dir / "MainAgentWorkSpace" / "Skills",
            )

            await git_tracker.ensure_repo()
            init_commit = await git_tracker.commit_snapshot(
                "feat(architect): initial create",
                allow_empty=True,
            )

            # 4. 先写入 cards 表，再将候选临时头像通过 MediaWorker 写入 media_assets 并绑定 avatar_media_id
            settings = card_settings_from_yaml(yaml_meta)
            use_pinned = parse_optional_bool(yaml_meta.get("use_pinned_system_prompts"), default=True)
            card_rec = CardRecord(
                id=final_card_id,
                **role_fields(yaml_meta),
                **settings,
                use_pinned_system_prompts=use_pinned,
                avatar_media_id=None,
                turns_since_back=0,
                next_back_threshold=sample_next_threshold(settings['trigger_config']),
            )
            saved_card = await self.repo.upsert_card(card_rec)
            self.llm_registry.set_card_pinned_prompts_enabled(
                saved_card.id,
                saved_card.use_pinned_system_prompts,
            )

            avatar_media_id = await self._attach_temp_avatar_to_card(
                card_id=final_card_id,
                avatar_temp_path=session.avatar_temp_path,
            )
            if avatar_media_id:
                updated_avatar_card = await self.repo.update_card_fields(
                    final_card_id,
                    avatar_media_id=avatar_media_id,
                )
                if updated_avatar_card is not None:
                    saved_card = updated_avatar_card

            # 5. 重建 FTS5 索引并立即预热 Frozen System Prompt
            await vfs.rebuild_fts_index()
            has_img_tools = self.orchestrator.has_main_image_tools()
            _, saved_card = await ensure_frozen_system_prompt(
                repo=self.repo,
                card=saved_card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                force_rebuild=True,
                has_image_tools=has_img_tools,
            )

            # 6. 若存在默认开场白，插入 turn_index = 1 初始轮次
            created_initial_greeting = False
            if selected_greeting is not None:
                await self.repo.create_turn(
                    TurnRecord(
                        card_id=final_card_id,
                        turn_index=1,
                        origin="proactive",
                        user_content=[],
                        assistant_content=[{"type": "text", "text": selected_greeting}],
                        pre_turn_commit=init_commit,
                        post_back_commit=init_commit,
                        post_turn_commit=init_commit,
                        status="completed",
                        role_snapshot=await self.orchestrator.initial_snapshot(saved_card),
                        state_patches=[],
                    )
                )
                created_initial_greeting = True

        # 7. 锁外关联画廊条目、注册调度器定时任务与广播 card_updated 同步事件
        if session.gallery_item_id:
            try:
                await self.repo.link_gallery_item_to_card(session.gallery_item_id, final_card_id)
            except Exception as exc:
                logger.warning("关联画廊条目 %s 至角色卡 %s 失败: %s", session.gallery_item_id, final_card_id, exc)
        if self.scheduler is not None:
            try:
                await self.scheduler.ensure_dream_job(final_card_id)
                await self.scheduler.ensure_heartbeat_job(saved_card)
            except Exception as exc:
                logger.warning("新卡 %s 注册调度任务失败: %s", final_card_id, exc)

        await self.ws_manager.emit_sync_event(
            self.repo,
            "card_updated",
            {
                "card_id": final_card_id,
                "reason": "architect_created",
                "commit_sha": init_commit,
                "created_initial_greeting": created_initial_greeting,
            },
            card_id=final_card_id,
        )

        # 8. 保留草稿并同步基线状态，方便用户选择“留在此处继续微调”
        for rec in drafts:
            if rec.is_deleted:
                await self.repo.delete_architect_draft_file_row(session.id, rec.rel_path)
            else:
                written_content = files_to_write.get(rec.rel_path, rec.draft_content)
                await self.repo.upsert_architect_draft_file(
                    rec.model_copy(
                        update={
                            "base_content": written_content,
                            "draft_content": written_content,
                            "is_locked": rec.is_locked or _is_memory_path(rec.rel_path),
                            "source_type": "existing",
                            "review_status": "approved",
                        }
                    )
                )
        for extra_rel in ("card.yaml", "State/current.json"):
            if extra_rel in files_to_write and extra_rel not in by_path:
                await self.repo.upsert_architect_draft_file(
                    ArchitectDraftFileRecord(
                        session_id=session.id,
                        rel_path=extra_rel,
                        base_content=files_to_write[extra_rel],
                        draft_content=files_to_write[extra_rel],
                        source_type="existing",
                        review_status="approved",
                        is_locked=False,
                        is_deleted=False,
                        summary="落盘自动补齐并同步基线",
                    )
                )

        updated_sess = await self.repo.update_architect_session_fields(
            session.id,
            target_card_id=final_card_id,
            base_commit_sha=init_commit,
            status="committed",
            has_dirty_changes=False,
            avatar_temp_path=None,
            pending_manual_edits=[],
        )

        default_ratio = await self.repo.get_default_compact_ratio()
        card_payload = saved_card.model_dump()
        card_payload["effective_compact_ratio"] = (
            float(saved_card.compact_ratio)
            if saved_card.compact_ratio is not None
            else float(default_ratio)
        )
        return {
            "card_id": final_card_id,
            "mode": session.mode,
            "commit_sha": init_commit,
            "created_initial_greeting": created_initial_greeting,
            "audit_warnings": audit_report["warnings"],
            "card": card_payload,
            "session": await self.serialize_session(updated_sess),
        }

    async def _commit_refactor(
        self,
        *,
        session: ArchitectSessionRecord,
        drafts: list[ArchitectDraftFileRecord],
        force: bool,
        reset_state_values: bool,
        state_enabled: bool | None,
    ) -> dict[str, Any]:
        """分支 B：二次改造更新已有角色卡（单卡锁、乐观锁冲突检测、状态非破坏性合并与冻结前缀即时刷新）。"""
        card_id = (session.target_card_id or "").strip()
        if not card_id:
            raise ArchitectValidationError("当前会话缺少目标 target_card_id")
        existing_card = await self.repo.get_card(card_id)
        if existing_card is None:
            raise ArchitectNotFoundError(f"目标角色卡不存在: {card_id}")

        by_path = {f.rel_path: f for f in drafts}
        modified_drafts: list[ArchitectDraftFileRecord] = []
        deleted_drafts: list[ArchitectDraftFileRecord] = []

        for f in drafts:
            if f.is_deleted:
                if f.base_content is not None:
                    deleted_drafts.append(f)
            else:
                if f.source_type != "existing" or f.base_content is None or f.draft_content != f.base_content:
                    modified_drafts.append(f)

        # 若显式传入 state_enabled 或在草稿中修改了 selected_greeting，确保同步至 card.yaml
        card_yaml_override_text: str | None = None
        base_yaml_rec = by_path.get("card.yaml")
        yaml_source_text = (
            base_yaml_rec.draft_content
            if base_yaml_rec is not None and not base_yaml_rec.is_deleted
            else ""
        )
        try:
            loaded_yaml_check = yaml.safe_load(yaml_source_text) if yaml_source_text.strip() else {}
            if not isinstance(loaded_yaml_check, dict):
                loaded_yaml_check = {}
        except yaml.YAMLError as exc:
            raise ArchitectValidationError(f"card.yaml 语法错误: {exc}") from exc

        existing_greeting_in_yaml = (
            str(loaded_yaml_check.get("initial_greeting")).strip()
            if isinstance(loaded_yaml_check.get("initial_greeting"), str)
            and str(loaded_yaml_check.get("initial_greeting")).strip()
            else None
        )
        target_greeting = (session.selected_greeting or "").strip() or None
        greeting_changed = target_greeting != existing_greeting_in_yaml

        yaml_greetings, yaml_sel_idx = self._build_yaml_greetings_payload(
            session.greetings,
            target_greeting,
            existing_yaml_greetings=loaded_yaml_check.get("greetings"),
        )
        greetings_list_changed = bool(yaml_greetings) and (
            yaml_greetings != loaded_yaml_check.get("greetings")
            or yaml_sel_idx != loaded_yaml_check.get("selected_greeting_index")
        )

        if state_enabled is not None or greeting_changed or greetings_list_changed:
            loaded_yaml = dict(loaded_yaml_check)
            if state_enabled is not None:
                sc = dict(loaded_yaml.get('state_config') or {})
                sc["enabled"] = bool(state_enabled)
                loaded_yaml["state_config"] = sc
            if greeting_changed:
                if target_greeting is not None:
                    loaded_yaml["initial_greeting"] = target_greeting
                else:
                    loaded_yaml.pop("initial_greeting", None)
            if greetings_list_changed:
                loaded_yaml["greetings"] = yaml_greetings
                loaded_yaml["selected_greeting_index"] = yaml_sel_idx
            if loaded_yaml != loaded_yaml_check:
                card_yaml_override_text = yaml.safe_dump(loaded_yaml, allow_unicode=True, sort_keys=False)

        touched_paths: set[str] = {f.rel_path for f in modified_drafts} | {
            f.rel_path for f in deleted_drafts
        }
        if card_yaml_override_text is not None:
            touched_paths.add("card.yaml")

        # 落盘前内容与合规审计校验
        active_schema_rec = by_path.get("State/schema.json")
        schema_content_for_check = (
            active_schema_rec.draft_content
            if active_schema_rec is not None and not active_schema_rec.is_deleted
            else None
        )
        protected_titles = extract_protected_ending_titles(session.raw_source)
        for f in modified_drafts:
            check_content = card_yaml_override_text if (f.rel_path == "card.yaml" and card_yaml_override_text is not None) else f.draft_content
            try:
                validate_draft_content(
                    f.rel_path,
                    check_content,
                    existing_schema_content=(
                        schema_content_for_check if f.rel_path == "State/current.json" else None
                    ),
                    protected_secret_titles=protected_titles,
                )
            except (DraftValidationError, VFSThreatDetectedError) as exc:
                raise ArchitectValidationError(f"文件 {f.rel_path} 落盘前校验失败: {exc}") from exc
        merged_state_current_text: str | None = None

        async with self.orchestrator.get_card_lock(card_id):
            vfs = self.orchestrator.get_card_vfs(card_id)
            git_tracker = self.orchestrator.get_git_tracker(card_id)
            if not (git_tracker.card_dir / ".git").exists():
                await git_tracker.ensure_repo()

            # 1. 同时覆盖工作区 API 与用户在系统编辑器里未提交的修改。
            disk = dict(await asyncio.to_thread(self._scan_card_files_for_refactor, vfs.card_dir))
            conflicts = sorted(path for path in touched_paths if path in by_path and disk.get(path) != by_path[path].base_content)
            if conflicts and not force:
                raise ArchitectConflictError({
                    'code': 'commit_conflict', 'conflict_files': conflicts,
                    'message': '编辑期间以下文件发生了磁盘变动：' + '、'.join(conflicts),
                })

            # 2. 判断是否修改/新增了 State/schema.json（或显式要求重置状态），并执行 State/current.json 合并/重置
            schema_was_modified = any(f.rel_path == "State/schema.json" for f in modified_drafts)
            current_was_modified = any(f.rel_path == "State/current.json" for f in modified_drafts)
            if (schema_was_modified or reset_state_values) and active_schema_rec is not None and not active_schema_rec.is_deleted:
                new_schema = StateSchema.model_validate(json.loads(active_schema_rec.draft_content))
                if not reset_state_values:
                    try:
                        validate_owner_migration(await asyncio.to_thread(load_card_state_schema, vfs.card_dir), new_schema)
                    except ValueError as exc:
                        raise ArchitectValidationError(str(exc)) from exc
                    # 从磁盘最新 State/current.json 非破坏性合并：同名兼容字段保留运行态值并按新 [min, max] 钳位，新增填 default，删除自然剔除
                    merged_current = await asyncio.to_thread(
                        load_card_state_current,
                        vfs.card_dir,
                        new_schema,
                    )
                else:
                    # 显式要求重置状态数值：若本轮同时编辑了草稿 State/current.json 则使用新定制值，否则一律重置为新 Schema 默认值
                    draft_cur = by_path.get("State/current.json")
                    if current_was_modified and draft_cur is not None and not draft_cur.is_deleted:
                        try:
                            parsed_draft_cur = StateCurrent.model_validate(
                                json.loads(draft_cur.draft_content)
                            )
                            baseline = build_initial_state_current(new_schema)
                            merged_vals = dict(baseline.values)
                            for fld in new_schema.fields:
                                if fld.key in parsed_draft_cur.values:
                                    merged_vals[fld.key] = parsed_draft_cur.values[fld.key]
                            merged_current = StateCurrent(
                                values=merged_vals,
                                last_turn_index=0,
                                last_patches=[],
                            )
                        except Exception:
                            merged_current = build_initial_state_current(new_schema)
                    else:
                        merged_current = build_initial_state_current(new_schema)

                merged_state_current_text = (
                    json.dumps(merged_current.model_dump(), ensure_ascii=False, indent=2) + "\n"
                )

            # 审计实际要写入的合成版本，而非可能已过期的 YAML 和旧版状态初值。
            effective = {
                path: ArchitectDraftFileRecord(
                    session_id=session.id, rel_path=path, base_content=text, draft_content=text,
                    source_type='existing', review_status='approved', is_locked=_is_memory_path(path),
                ) for path, text in disk.items()
            }
            effective.update({f.rel_path: f for f in (*modified_drafts, *deleted_drafts)})
            for path, text in (('card.yaml', card_yaml_override_text), ('State/current.json', merged_state_current_text)):
                if text is not None:
                    effective[path] = ArchitectDraftFileRecord(session_id=session.id, rel_path=path, draft_content=text)
            refactor_audit = audit_draft_workspace(session, list(effective.values()))
            if 'card.yaml' in effective:
                try:
                    role_fields(yaml.safe_load(effective['card.yaml'].draft_content))
                except (ValueError, yaml.YAMLError, AttributeError) as exc:
                    raise ArchitectValidationError(f'角色契约必须保持有效：{exc}') from exc
            if refactor_audit["errors"]:
                raise ArchitectValidationError("改造审计未通过：\n" + "\n".join(refactor_audit["errors"]))

            # 3. 仅写入实际变动文件与删除待删文件（非破坏性合并开启时忽略草稿中可能陈旧的 State/current.json）
            for f in modified_drafts:
                if f.rel_path == "State/current.json" and schema_was_modified and not reset_state_values:
                    continue
                content_to_write = (
                    card_yaml_override_text
                    if (f.rel_path == "card.yaml" and card_yaml_override_text is not None)
                    else f.draft_content
                )
                await vfs.write_file(AgentRole.ADMIN, f.rel_path, content_to_write)

            if card_yaml_override_text is not None and not any(
                f.rel_path == "card.yaml" for f in modified_drafts
            ):
                await vfs.write_file(AgentRole.ADMIN, "card.yaml", card_yaml_override_text)

            if merged_state_current_text is not None:
                await vfs.write_file(AgentRole.ADMIN, "State/current.json", merged_state_current_text)

            for f in deleted_drafts:
                await vfs.delete_file(AgentRole.ADMIN, f.rel_path)

            # 4. 提交隐式 Git 快照
            new_commit = await git_tracker.commit_snapshot(
                "refactor(architect): update card workspace"
            )

            # 5. 同步更新 cards 表元信息与可选新上传头像
            disk_yaml = await asyncio.to_thread(_read_card_yaml, vfs.card_dir)
            card_updates = await self.orchestrator.read_role_fields(card_id, disk_yaml)
            new_avatar_id = await self._attach_temp_avatar_to_card(
                card_id=card_id,
                avatar_temp_path=session.avatar_temp_path,
            )
            if new_avatar_id:
                card_updates["avatar_media_id"] = new_avatar_id
            self.orchestrator.bump_card_generation(card_id)
            await self.repo.update_card_fields(card_id, **card_updates, frozen_system_prompt=None)

            # 6. 重建 FTS5 并立即刷新 Frozen System Prompt
            await vfs.rebuild_fts_index()
            refreshed_card = await self.orchestrator.rebuild_card_frozen_prefix(
                card_id,
                lock_held=True,
                reason="architect_refactor",
            )

        # 7. 锁外刷新调度器与同步事件
        if self.scheduler is not None:
            try:
                await self.scheduler.ensure_dream_job(card_id)
                await self.scheduler.ensure_heartbeat_job(refreshed_card)
            except Exception as exc:
                logger.warning("改造卡片 %s 刷新调度任务失败: %s", card_id, exc)

        await self.ws_manager.emit_sync_event(
            self.repo,
            "card_updated",
            {
                "card_id": card_id,
                "reason": "architect_refactored",
                "commit_sha": new_commit,
                "frozen_prompt_version": refreshed_card.frozen_prompt_version,
            },
            card_id=card_id,
        )

        # 8. 采用实际合成版本作下次编辑基线，保护期间由聊天产生的记忆、状态和未编辑的磁盘变动。
        for path in by_path.keys() - effective.keys():
            await self.repo.delete_architect_draft_file_row(session.id, path)
        for path, f in effective.items():
            if f.is_deleted:
                await self.repo.delete_architect_draft_file_row(session.id, path)
                continue
            await self.repo.upsert_architect_draft_file(f.model_copy(update={
                'base_content': f.draft_content, 'is_locked': _is_memory_path(path) or by_path.get(path, f).is_locked,
                'source_type': 'existing', 'review_status': 'approved',
            }))

        updated_sess = await self.repo.update_architect_session_fields(
            session.id,
            base_commit_sha=new_commit,
            status="committed",
            has_dirty_changes=False,
            avatar_temp_path=None,
            pending_manual_edits=[],
        )

        default_ratio = await self.repo.get_default_compact_ratio()
        card_payload = refreshed_card.model_dump()
        card_payload["effective_compact_ratio"] = (
            float(refreshed_card.compact_ratio)
            if refreshed_card.compact_ratio is not None
            else float(default_ratio)
        )
        return {
            "card_id": card_id,
            "mode": session.mode,
            "commit_sha": new_commit,
            "created_initial_greeting": False,
            "audit_warnings": refactor_audit["warnings"],
            "card": card_payload,
            "session": await self.serialize_session(updated_sess),
        }
