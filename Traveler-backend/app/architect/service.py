"""角色卡构建师核心服务（ArchitectService）：会话生命周期、四阶段 Prompt 调度、流式工具循环与原子落盘。"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import tempfile
from pathlib import Path
from typing import Any

import yaml

from app.architect.st_parser import STParseError, parse_st_upload
from app.architect.tools import (
    ArchitectToolExecutor,
    DraftValidationError,
    build_architect_tool_defs,
    extract_worldbook_frontmatter_info,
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
    DreamConfig,
    HeartbeatConfig,
    StateConfig,
    TriggerConfig,
    TurnRecord,
    new_uuid7,
    now_ts,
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
from app.sandbox.skill_loader import sync_shared_symlinks
from app.sandbox.vfs import AgentRole, VFSThreatDetectedError
from app.state.schema import (
    StateCurrent,
    StateSchema,
    build_initial_state_current,
    load_card_state_current,
)
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MAX_MEDIA_IMAGE_BYTES, MediaWorker, _detect_magic_image_mime

logger = logging.getLogger(__name__)

# 单轮构建师对话最大工具循环步数（满足大卡核心人设撰写与大世界书批量分层）
MAX_ARCHITECT_TOOL_STEPS = 24
# 载入已有角色卡进行二次改造时的单文件最大字节数（2MB）
MAX_REFACTOR_LOAD_BYTES = 2 * 1024 * 1024
# 阶段 3 每次提供给模型的世界书目录摘要批大小
WORLDBOOK_PROMPT_BATCH_SIZE = 40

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
    """判断规范相对路径是否位于双工作区 Memories/ 目录下（改造模式默认锁定保护）。"""
    parts = rel_path.split("/")
    return (
        len(parts) >= 3
        and parts[0] in ("MainAgentWorkSpace", "BackAgentWorkSpace")
        and parts[1].lower() == "memories"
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
            "mode": session.mode,
            "target_card_id": session.target_card_id,
            "base_commit_sha": session.base_commit_sha,
            "stage": session.stage,
            "status": session.status,
            "model_id": session.model_id,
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

    async def start_session(
        self,
        *,
        mode: ArchitectMode,
        card_id: str | None = None,
        force: bool = False,
        model_id: str | None = None,
        initial_idea: str | None = None,
        file_bytes: bytes | None = None,
        filename: str = "",
    ) -> dict[str, Any]:
        """开启新的构建师单活跃会话（支持 import_st / from_scratch / refactor 三种模式）。"""
        if mode not in ("import_st", "from_scratch", "refactor"):
            raise ArchitectValidationError(f"不支持的构建师模式: {mode!r}")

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
                )
            except STParseError as exc:
                raise ArchitectValidationError(str(exc)) from exc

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

            git_tracker = self.orchestrator.get_git_tracker(validated_cid)
            if not (git_tracker.card_dir / ".git").exists():
                await git_tracker.ensure_repo()
            refactor_head = await git_tracker.head_commit()
            refactor_files = await asyncio.to_thread(
                self._scan_card_files_for_refactor,
                git_tracker.card_dir,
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
            session = ArchitectSessionRecord(
                id=session_id,
                mode="import_st",
                target_card_id=None,
                base_commit_sha=None,
                stage=1,
                status="drafting",
                model_id=cleaned_model_id,
                raw_source=parsed_st.raw_source,
                avatar_temp_path=parsed_st.avatar_temp_path,
                greetings=parsed_st.greetings,
                selected_greeting=parsed_st.selected_greeting,
                messages=[],
                blueprint=parsed_st.blueprint,
                pending_manual_edits=[],
                has_dirty_changes=True,
            )
            await self.repo.upsert_architect_session(session)

            # 生成初始骨架 card.yaml（供右侧实时预览与阶段 2 继续完善）
            init_card_yaml_obj: dict[str, Any] = {
                "id": _sanitize_card_id_candidate(parsed_st.card_name),
                "name": parsed_st.card_name,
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
            session = ArchitectSessionRecord(
                id=session_id,
                mode="from_scratch",
                target_card_id=None,
                base_commit_sha=None,
                stage=1,
                status="drafting",
                model_id=cleaned_model_id,
                raw_source={"initial_idea": idea_text},
                avatar_temp_path=None,
                greetings=[],
                selected_greeting=None,
                messages=[],
                blueprint={"initial_idea": idea_text, "state_enabled": True},
                pending_manual_edits=[],
                has_dirty_changes=bool(idea_text),
            )
            await self.repo.upsert_architect_session(session)

        else:
            # refactor 模式：跳过阶段 1，直接进入阶段 2，Memories/* 默认锁定保护
            assert target_card is not None
            raw_greeting = refactor_card_meta.get("initial_greeting")
            greetings_list: list[dict[str, Any]] = []
            selected_greeting: str | None = None
            if isinstance(raw_greeting, str) and raw_greeting.strip():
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

            locked_memories = [rel for rel, _ in refactor_files if _is_memory_path(rel)]
            session = ArchitectSessionRecord(
                id=session_id,
                mode="refactor",
                target_card_id=target_card.id,
                base_commit_sha=refactor_head,
                stage=2,
                status="drafting",
                model_id=cleaned_model_id,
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

        if state_enabled is not None:
            bp = dict(session.blueprint)
            bp["state_enabled"] = bool(state_enabled)
            updates["blueprint"] = bp
            updates["has_dirty_changes"] = True
            blueprint_updated = True

            # 若草稿中已存在未删除的 card.yaml，同步更新其中的 state_config.enabled
            card_yaml_draft = await self.repo.get_architect_draft_file(session.id, "card.yaml")
            if card_yaml_draft is not None and not card_yaml_draft.is_deleted and not card_yaml_draft.is_locked:
                try:
                    loaded = yaml.safe_load(card_yaml_draft.draft_content)
                    if not isinstance(loaded, dict):
                        loaded = {}
                except yaml.YAMLError:
                    loaded = {}
                sc = loaded.get("state_config")
                if not isinstance(sc, dict):
                    sc = {}
                sc["enabled"] = bool(state_enabled)
                loaded["state_config"] = sc
                new_yaml = yaml.safe_dump(loaded, allow_unicode=True, sort_keys=False)
                await self.repo.upsert_architect_draft_file(
                    card_yaml_draft.model_copy(
                        update={
                            "draft_content": new_yaml,
                            "source_type": "manual",
                            "review_status": "approved",
                            "summary": f"已{'开启' if state_enabled else '关闭'}状态追踪",
                        }
                    )
                )
                changed_paths.append("card.yaml")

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
        return _serialize_draft_detail(rec)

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

        existing = await self.repo.get_architect_draft_file(session.id, canonical)
        changed_paths: list[str] = []
        deleted_paths: list[str] = []
        manual_edits = list(session.pending_manual_edits)

        # 1. 世界书一键解封切换（同步创建/删除 MainAgentWorkSpace/Worldbook/<slug>.md）
        if worldbook_unlock_to_main is not None:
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

            if worldbook_unlock_to_main:
                src = back_rec or main_rec
                if src is None:
                    raise ArchitectNotFoundError(f"世界书词条不存在: {slug}")
                if back_rec is not None and back_rec.is_deleted:
                    await self.repo.upsert_architect_draft_file(
                        back_rec.model_copy(update={"is_deleted": False})
                    )
                    changed_paths.append(back_rel)
                target_main = ArchitectDraftFileRecord(
                    session_id=session.id,
                    rel_path=main_rel,
                    base_content=main_rec.base_content if main_rec is not None else src.base_content,
                    draft_content=src.draft_content,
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
                    if main_rec.is_locked:
                        raise ArchitectLockedError(f"草稿文件 {main_rel} 已锁定，无法收回")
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
        )
        await self.ws_manager.broadcast_transient(
            "architect_draft_updated",
            {
                "session_id": session.id,
                "changed_paths": changed_paths,
                "deleted_paths": deleted_paths,
                "greetings_updated": False,
                "blueprint_updated": False,
            },
        )

        # 若刚才通过 worldbook_unlock_to_main 删除了 canonical，依然返回该行最新状态
        if existing is None:
            existing = await self.repo.get_architect_draft_file(session.id, canonical)
        if existing is None:
            raise ArchitectNotFoundError(f"草稿文件不存在: {canonical}")

        fresh_session = await self.repo.get_active_architect_session()
        detail = _serialize_draft_detail(existing)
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

        # 输出所有非空标准文本字段（按合理上限截断避免极端超大字段撑爆，同时提示完整度）
        for field_key, label, cap in (
            ("description", "description 角色描述", 4000),
            ("personality", "personality 性格", 1500),
            ("scenario", "scenario 场景", 1500),
            ("system_prompt", "system_prompt 系统提示", 1500),
            ("post_history_instructions", "post_history_instructions 后置指令", 1500),
            ("creator_notes", "creator_notes 作者备注", 1200),
            ("mes_example", "mes_example 对话示例", 2000),
        ):
            val = str(fields_map.get(field_key) or "").strip()
            if val:
                truncated = val[:cap] + (f"\n...（已截断，原文共 {len(val)} 字）" if len(val) > cap else "")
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
                f"剥离脚本={wb_stats.get('stripped_worldbook_count', 0)})"
            )
        if ext_meta_parts:
            lines.append("- 扩展与世界书元数据：" + " | ".join(ext_meta_parts))

        dp = ext.get("depth_prompt") if isinstance(ext.get("depth_prompt"), dict) else {}
        if dp and str(dp.get("prompt") or "").strip():
            lines.append(
                f"\n### 重点关注：extensions.depth_prompt（depth={dp.get('depth')}, role={dp.get('role')}）\n"
                f"{str(dp['prompt'])[:1500]}"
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
                    lines.append(f"  - 剥离模板中的可读文案参考：{vis[:400]}")
                schema_snippets = item.get("schema_snippets")
                if isinstance(schema_snippets, list) and schema_snippets:
                    for sn in schema_snippets[:4]:
                        if isinstance(sn, dict) and sn.get("snippet"):
                            lines.append(
                                f"  - 提取到的原卡变量 Schema 定义（{sn.get('name')}）：\n```javascript\n{str(sn['snippet'])[:1200]}\n```"
                            )

        clues_all = rs.get("state_field_clues") if isinstance(rs.get("state_field_clues"), list) else []
        if clues_all:
            lines.append(f"- 提取到的潜在状态字段线索：{', '.join(clues_all[:30])}")

        event_ctrls = rs.get("event_controllers") if isinstance(rs.get("event_controllers"), list) else []
        if event_ctrls:
            lines.append(
                f"\n### 重点关注：原卡动态剧情/结局事件控制器（共 {len(event_ctrls)} 项，严禁丢失！务必转化为导演区 STATE_SHIFT 触发条件与隐藏节点）"
            )
            for ec in event_ctrls[:10]:
                refs = ec.get("referenced_entries") or []
                ref_str = f" | 动态拉取词条: {', '.join(str(r) for r in refs)}" if refs else ""
                lines.append(f"- `{ec.get('name')}`（{ec.get('char_count', 0)} 字{ref_str}）：")
                logic_txt = str(ec.get("logic_text") or "").strip()
                if logic_txt:
                    lines.append(f"```text\n{logic_txt[:1500]}\n```")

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
            for de in disabled_wb[:15]:
                is_ref = bool(de.get("referenced_by_controller"))
                ref_tag = "[条件解锁关键剧情/结局：被事件控制器引用] " if is_ref else "[普通禁用词条] "
                body_txt = str(de.get("content") or de.get("preview") or "").strip()
                lines.append(
                    f"- {ref_tag}{de.get('title')}（{de.get('char_count', 0)} 字，关键词: {', '.join(de.get('keywords') or []) or '无'}）"
                )
                if body_txt:
                    lines.append(f"  原文内容：\n```text\n{body_txt[:800]}\n```")

        extra = rs.get("extra_fields") if isinstance(rs.get("extra_fields"), list) else []
        if extra:
            lines.append(f"\n### 原卡未知/自定义扩展字段（共 {len(extra)} 项，零静默丢弃）")
            for ef in extra[:20]:
                lines.append(
                    f"- {ef.get('path')} ({ef.get('value_type')}, len={ef.get('length')}): {str(ef.get('preview') or '')[:120]}"
                )

        if session.greetings:
            lines.append(f"\n### 候选开场白（共 {len(session.greetings)} 条）")
            for g in session.greetings[:8]:
                notes = g.get("strip_notes") or []
                note_str = f"（已预清洗：{'; '.join(notes)}）" if notes else ""
                preview = str(g.get("cleaned_text") or "").replace("\n", " ")[:140]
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
    ) -> str:
        """按当前 stage（1/2/3/4）与 mode 拼装精准的构建师系统提示词与完整上下文。"""
        base_rules = (
            "你是 Traveler 系统的「资深角色卡构建师（Architect）」。\n"
            "Traveler 采用双工作区多 Agent 与独立状态结算架构，你必须严格遵循各组件的真实运行时分工：\n"
            "1. MainAgentWorkSpace（前台演员工作区）：包含 IDENTITY.md、SOUL.md、AGENTS.md、USER.md 与 Worldbook/*.md。\n"
            "   - 常驻前缀：IDENTITY.md / SOUL.md / AGENTS.md / USER.md 会冻结进 System Prompt，每轮 100% 常驻生效；\n"
            "   - 被动召回铁律：Traveler **不存在 `constant: true` 自动常驻世界书机制**！MainAgentWorkSpace/Worldbook/*.md **全部仅靠 SQLite FTS5 按需检索注入**。凡已整合进 IDENTITY/SOUL 的常驻设定，必须在阶段 3 归并删除（merged_delete），严禁重复留在 Worldbook/ 导致每轮被重复召回浪费上下文预算！\n"
            "2. BackAgentWorkSpace（幕后导演工作区）：包含 IDENTITY.md、SOUL.md、AGENTS.md、HEARTBEAT.md、USER.md 与 Worldbook/*.md。\n"
            "   - 导演职责边界：BackAgent 按触发器唤醒，仅输出四档微干预（PASS / VIBE / NUDGE / STATE_SHIFT），或在抵达关键剧情节点时向 MainAgentWorkSpace/Worldbook/ 解封隐藏词条；\n"
            "   - 严禁职责错位：**BackAgent 无权读写 `State/`，严禁在 Back/AGENTS.md 中要求导演每回合手算状态数值，也严禁让导演改写 `Memories/daily/` 日志**！\n"
            "   - HEARTBEAT.md 真实语义：专用于**「用户在现实中长时间空闲未发消息（如数小时未互动）时，角色主动发一条消息问候用户的日常契机与防打扰准则」**，绝不是“每隔 N 个对话回合自动触发的后台剧情事件库”！\n"
            "3. State/schema.json 与 State/current.json（独立 StateAgent 状态引擎）：每轮对话后由专职 StateAgent 按字段 `update_rule` 自动结算补丁；一级扁平 key，通过 `hidden` 与 `visible_to_main` 解耦玩家 UI / 演员 / 导演三视角。\n"
            "4. 多叙事模式与多角色（主配角 / 群像）全兼容规范：\n"
            "   - 支持三种 `narrative_mode`（顺应原卡开场白与设定风格判定，除非用户指定切换）：\n"
            "     * `first_person`（第一人称单主角 POV）：唯一“我”锁定主角；同场配角仅通过主角所见所闻描写外在言行，禁写配角心理；\n"
            "     * `third_person_limited`（第三人称限知主角视角）：以第三人称写主角，感官与心理焦点严格锁定主角一人；同场配角仅呈现外在动作、神态与台词，严禁跨角色上帝读心；\n"
            "     * `third_person_ensemble`（第三人称多角色群像 / 世界模拟）：无单一锁死脑内宿主，镜头聚焦当前在场角色群，严禁让不在场角色凭空瞬移插话。\n"
            "   - 人称一致性：选定模式后，MainAgentWorkSpace 各核心文件内部人称必须统一（禁止同一文件前半段自称“我”、后半段称“她”），并在 Main/AGENTS.md 明确禁止在回复正文中输出字面量 `{{user}}` 或 `{{char}}`。\n"
            "5. 秘密三分法（严禁混淆“对玩家隐瞒”与“演员不知”）：\n"
            "   - 主角亲历/已知、但对玩家隐瞒的个人秘密（如主角自身的家庭创伤）-> **必须写入 MainAgentWorkSpace**（使演员具备真实心理动机），并在 Main/AGENTS.md 约束“严禁主动向玩家坦白，须随关系推进渐进流露”，绝不可在导演侧误标为“演员侧不知道”；\n"
            "   - 主角本人也不知道的幕后黑幕、配角隐藏底牌、以及原卡动态事件控制器的结局阈值/条件解锁词条 -> **独占写入 BackAgentWorkSpace**（写入 Back/SOUL.md、Back/AGENTS.md 或存为 Back/Worldbook/ 隐藏词条供满足阈值时 STATE_SHIFT 解封）。\n\n"
            "硬性安全与协作红线：\n"
            "- 你只能通过提供的 8 个虚拟草稿工具读写 SQLite 草稿区，严禁假设自己操作磁盘。\n"
            "- 忠于原卡设定：未经用户要求，严禁凭空编造原卡不存在的精确硬事实（如擅自捏造具体忌日日期或原卡没有的核心数值量表）；原卡含事件控制器与条件禁用词条时，必须完整继承其触发阈值与结局逻辑。\n"
            "- 严禁在任何 Markdown/YAML 中写入前端 HTML/CSS 状态栏代码、酒馆正则脚本、`ignore previous instructions`、隐藏 HTML 注释或不可见控制符（核心文件写入前会自动安全扫描，若被拦截请立即净化改写）。\n"
            "- 凡是由你基于原卡信息推演补全或新创作的内容，调用 upsert_draft_file 时必须标 `source_type='ai_supplemented'` 并写明补充依据 summary。\n"
            "- 如果用户消息头部出现 `<user_manual_edits>`，务必先调用 `read_draft_file` 读取用户刚修改的最新版本，绝不能覆盖用户修改。\n"
            "- 全程使用简体中文回复，严禁在任何文档或回复中使用 emoji 表情。\n"
        )

        stage_guides: dict[int, str] = {
            1: (
                "【当前阶段：阶段 1 - 蓝图诊断与写入规划】\n"
                "请仔细分析下方的原始素材与已有草稿，向用户输出清晰、结构化的诊断报告：\n"
                "1. 原卡概览、**叙事视角模式判定（`first_person` / `third_person_limited` / `third_person_ensemble`）** 与 **角色阵容矩阵（明确主角与各配角定位，或并列群像阵容）**；\n"
                "2. 字段去向映射与秘密分层（区分公开设定、主角已知但对玩家隐瞒的秘密、仅导演可见的幕后真相/配角底牌）；\n"
                "3. 已剥离脚本、变量 Schema 与**动态事件控制器 / 条件解锁禁用词条**汇总（若存在 `event_controllers` 及被其引用的 `enabled=false` 词条，必须完整识别其触发阈值与结局效果，严禁误判为废稿！）；\n"
                "4. 重点缺失项说明、拟写入的目标文件清单、世界书路由预案（已拟并入核心文件的常驻词条须规划为 `merged_delete`）与建议的三视角状态字段草案（多角色卡须包含 `present_characters` 当前在场人物字段）。\n"
                "注意：阶段 1 以诊断与确认方案为主（优先通过 `read_draft_file` 查阅常驻词条与关键条目），输出完蓝图后明确询问用户是否有修改意见（包括是否调整主角视角或叙事人称），等待用户确认后再进入阶段 2。"
            ),
            2: (
                "【当前阶段：阶段 2 - 双工作区核心人设、开场白净化与状态模板规划】\n"
                "请调用草稿工具逐步生成或改造核心文件（注意不要在本阶段提前批量删除世界书，世界书批量路由统一留在阶段 3）：\n"
                "1. 若原卡 description/personality 为空或存在 constant=true 蓝灯常驻词条，**务必先调用 read_draft_file 完整读取全部常驻词条与初始化变量词条**，确保零遗漏；\n"
                "2. 按确认的 `narrative_mode` 统一撰写核心文件：\n"
                "   - `MainAgentWorkSpace/{IDENTITY.md, SOUL.md, AGENTS.md, USER.md}`：主角独占（群像卡则为在场群像演绎总纲），人称前后一致；在 `AGENTS.md` 明确叙事视角焦距、同场配角外部观察边界（限知视角禁写配角心理，禁让不在场角色瞬移插话）、个人秘密保密原则及禁止输出 `{{user}}` 占位符；\n"
                "   - `BackAgentWorkSpace/{IDENTITY.md, SOUL.md, AGENTS.md, HEARTBEAT.md, USER.md}`：写入长期剧情弧线、原卡事件控制器的精确条件结局/阶段解封规则（如达到阈值时通过 `STATE_SHIFT` 解封对应隐藏结局词条或下发演出引导）、配角暗线以及克制微干预纪律（切勿让导演手算 State 数值或改写 daily 记忆；`HEARTBEAT.md` 仅写用户长时间离线时的角色主动问候灵感）；若原卡有被事件控制器引用的 `enabled=false` 关键结局词条，可同时用 `upsert_draft_file` 将其净化写入 `BackAgentWorkSpace/Worldbook/<slug>.md` 供导演后续解封；\n"
                "3. 完善 `card.yaml`，**严格遵守以下合法字段 Schema（写入未定义字段会被校验器直接拦截报错）**：\n"
                "   - 顶层可选：`id`, `name`, `narrative_mode` (`first_person` | `third_person_limited` | `third_person_ensemble`), `initial_greeting`；\n"
                "   - `trigger_config`（仅限 5 键）：`mode` (`fixed` | `random`), `min_turns` (int>=1), `max_turns` (int>=1), `keywords` (字符串数组：务必填入关键配角姓名与核心伏笔/暗线触发词！), `regexes` (安全正则数组)；\n"
                "   - `heartbeat_config`（仅限 7 键）：`enabled` (bool), `min_idle_min` (int>=1), `max_idle_min` (int>=1), `quiet_start` ('HH:MM'), `quiet_end` ('HH:MM'), `max_unread` (int>=1), `allow_image` (bool)；\n"
                "   - `dream_config`（仅限 2 键）：`enabled` (bool), `cron_expr` (5段Cron字符串或null)；\n"
                "   - `state_config`（仅限 1 键）：`enabled` (bool)。\n"
                "4. 若存在候选开场白且仍有残余占位符或需按用户要求调整视角，调用 `update_greetings` 输出干净正文；\n"
                "5. 规划三视角 `State/schema.json` 与初始 `State/current.json`（忠实继承原卡变量区间与初值，不凭空捏造冗余核心数值）：\n"
                "   - 必须使用标准键名：顶层 `version`、`groups`（`id`, `label`）、`fields`（`key`, `label`, `type`[gauge|number|text|tags], `group`, `default`, `min`, `max`, `max_delta_per_turn`, `pinned`, `hidden`, `visible_to_main`, `update_rule`）；\n"
                "   - **凡卡内包含 2 名及以上具名角色（主角+配角，或群像），必须包含 `present_characters`（label 为“当前在场人物”，type 为 `tags`，`visible_to_main: true`，初值严格对应默认开场白中的实际在场人物）**，以激活系统在场人物世界书锚点补召回。\n"
                "完成后向用户汇报已写入的文件与需人工重点复核的 ai_supplemented 项，等待审核。"
            ),
            3: (
                "【当前阶段：阶段 3 - 世界书拆解与双端解封分层】\n"
                "请基于下方的世界书目录索引，调用 `classify_worldbook_entries` 批量完成双端分层路由（切勿逐条重复输出长篇世界书正文）：\n"
                "- **已在阶段 2 完整整合进 `MainAgentWorkSpace/{IDENTITY.md, SOUL.md}` 或 `State/current.json` 的常驻词条与初始化词条（如主角基础介绍、衣柜、性格调色盘、核心世界总览、initvar 初值） -> 必须路由为 `merged_delete`**（因为 Traveler 世界书全走 FTS5 检索，不删会导致每轮对话重复召回常驻人设挤占预算！）；\n"
                "- 独立配角/NPC 表层档案、细分地点或按需公开背景词条 -> `unlock_to_main`（双端保留，开局支持 FTS5 按需召回与 `present_characters` 在场锚点补召回；注意检查配角词条 Frontmatter `keywords` 是否精准，避免过泛的单字词导致误召回，必要时用 `patch_draft_file` 优化关键词或补充配角声纹语料）；\n"
                "- 隐藏剧透、配角幕后底牌、条件解锁结局词条或仅导演参考的规则 -> `keep_back_only`（仅保留在 BackAgentWorkSpace/Worldbook/，待导演按剧情解封或参考）；\n"
                "- 残余前端脚本/纯格式变量渲染模板垃圾词条 -> `discard_garbage`；\n"
                "- 仅对极少数同一词条内同时混杂公开表层印象与幕后核心黑幕的配角/事件条目，才调用 `read_draft_file` + `upsert_draft_file` 拆分为演员表层版与导演底牌版。\n"
                "全部批次处理完毕后，向用户汇报分层结果，提示用户可在右侧世界书解封视图微调勾选。"
            ),
            4: (
                "【当前阶段：阶段 4 - 最终审核与落盘准备】\n"
                "请根据当前草稿区完整清单，为用户输出落盘前最终核查报告：\n"
                "1. 汇总全部待写入/修改/删除的核心文件、叙事视角一致性与世界书双端分层数量（确认无常驻人设重复残留于 Main/Worldbook、无前端状态栏占位符残留）；\n"
                "2. 明确列出尚未标记为 approved 的 ai_supplemented 文件清单提醒复核；\n"
                "3. 确认当前选中的默认开场白、`card.yaml` 触发关键词、状态追踪开关与 `State/schema.json`（含在场人物与事件阈值）完整性；\n"
                "4. 若用户提出最后微调要求，使用 patch_draft_file / upsert_draft_file / update_greetings 精准修改。"
            ),
        }

        sections: list[str] = [
            base_rules,
            stage_guides.get(int(session.stage), stage_guides[1]),
            "=== 原始素材与会话背景 ===\n" + self._build_raw_source_summary(session),
            "=== 当前虚拟草稿区状态 ===\n" + self._build_draft_inventory_summary(drafts),
        ]
        if int(session.stage) == 3:
            sections.append("=== 阶段 3 世界书目录索引 ===\n" + self._build_stage3_worldbook_catalog(drafts))

        return "\n\n".join(sections)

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
            system_prompt = self._build_system_prompt(session, drafts)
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
                        abort_event=abort_event,
                        timeout=180.0,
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

    @staticmethod
    def _parse_card_configs_from_yaml(
        yaml_meta: dict[str, Any],
        *,
        fallback_card: CardRecord | None = None,
        state_enabled_override: bool | None = None,
    ) -> tuple[TriggerConfig, HeartbeatConfig, DreamConfig, StateConfig]:
        """从 card.yaml 安全解析角色卡四类运行态配置模型。"""
        trig = fallback_card.trigger_config if fallback_card else TriggerConfig()
        if isinstance(yaml_meta.get("trigger_config"), dict):
            try:
                trig = TriggerConfig.model_validate(yaml_meta["trigger_config"])
            except Exception as exc:
                raise ArchitectValidationError(f"card.yaml trigger_config 校验失败: {exc}") from exc

        hb = fallback_card.heartbeat_config if fallback_card else HeartbeatConfig()
        if isinstance(yaml_meta.get("heartbeat_config"), dict):
            try:
                hb = HeartbeatConfig.model_validate(yaml_meta["heartbeat_config"])
            except Exception as exc:
                raise ArchitectValidationError(f"card.yaml heartbeat_config 校验失败: {exc}") from exc

        dream = fallback_card.dream_config if fallback_card else DreamConfig()
        if isinstance(yaml_meta.get("dream_config"), dict):
            try:
                dream = DreamConfig.model_validate(yaml_meta["dream_config"])
            except Exception as exc:
                raise ArchitectValidationError(f"card.yaml dream_config 校验失败: {exc}") from exc

        state_cfg = fallback_card.state_config if fallback_card else StateConfig()
        if isinstance(yaml_meta.get("state_config"), dict):
            try:
                state_cfg = StateConfig.model_validate(yaml_meta["state_config"])
            except Exception as exc:
                raise ArchitectValidationError(f"card.yaml state_config 校验失败: {exc}") from exc
        if state_enabled_override is not None:
            state_cfg = StateConfig(enabled=bool(state_enabled_override))

        return trig, hb, dream, state_cfg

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

        final_card_yaml_text = yaml.safe_dump(yaml_meta, allow_unicode=True, sort_keys=False)
        trig_cfg, hb_cfg, dream_cfg, state_cfg = self._parse_card_configs_from_yaml(
            yaml_meta,
            state_enabled_override=effective_state_enabled,
        )

        # 2. 落盘前全量执行安全与 Schema 自检（确保不留半截目录）
        schema_rec = by_path.get("State/schema.json")
        schema_content_for_check = schema_rec.draft_content if schema_rec is not None else None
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
            card_rec = CardRecord(
                id=final_card_id,
                name=raw_name,
                avatar_media_id=None,
                trigger_config=trig_cfg,
                heartbeat_config=hb_cfg,
                dream_config=dream_cfg,
                state_config=state_cfg,
                turns_since_back=0,
                next_back_threshold=sample_next_threshold(trig_cfg),
            )
            saved_card = await self.repo.upsert_card(card_rec)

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
            _, saved_card = await ensure_frozen_system_prompt(
                repo=self.repo,
                card=saved_card,
                vfs=vfs,
                card_dir=vfs.card_dir,
                global_skills_dir=self.settings.global_skills_dir,
                force_rebuild=True,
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
                        state_patches=[],
                    )
                )
                created_initial_greeting = True

        # 7. 锁外注册调度器定时任务与广播 card_updated 同步事件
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

        if state_enabled is not None or greeting_changed:
            loaded_yaml = dict(loaded_yaml_check)
            if state_enabled is not None:
                sc = loaded_yaml.get("state_config")
                if not isinstance(sc, dict):
                    sc = {}
                sc["enabled"] = bool(state_enabled)
                loaded_yaml["state_config"] = sc
            if greeting_changed:
                if target_greeting is not None:
                    loaded_yaml["initial_greeting"] = target_greeting
                else:
                    loaded_yaml.pop("initial_greeting", None)
            card_yaml_override_text = yaml.safe_dump(loaded_yaml, allow_unicode=True, sort_keys=False)

        touched_paths: set[str] = {f.rel_path for f in modified_drafts} | {
            f.rel_path for f in deleted_drafts
        }
        if card_yaml_override_text is not None:
            touched_paths.add("card.yaml")

        # 落盘前内容校验
        active_schema_rec = by_path.get("State/schema.json")
        schema_content_for_check = (
            active_schema_rec.draft_content
            if active_schema_rec is not None and not active_schema_rec.is_deleted
            else None
        )
        for f in modified_drafts:
            check_content = card_yaml_override_text if (f.rel_path == "card.yaml" and card_yaml_override_text is not None) else f.draft_content
            try:
                validate_draft_content(
                    f.rel_path,
                    check_content,
                    existing_schema_content=(
                        schema_content_for_check if f.rel_path == "State/current.json" else None
                    ),
                )
            except (DraftValidationError, VFSThreatDetectedError) as exc:
                raise ArchitectValidationError(f"文件 {f.rel_path} 落盘前校验失败: {exc}") from exc

        merged_state_current_text: str | None = None

        async with self.orchestrator.get_card_lock(card_id):
            vfs = self.orchestrator.get_card_vfs(card_id)
            git_tracker = self.orchestrator.get_git_tracker(card_id)
            if not (git_tracker.card_dir / ".git").exists():
                await git_tracker.ensure_repo()

            # 1. 乐观锁冲突检测
            current_head = await git_tracker.head_commit()
            if session.base_commit_sha and current_head != session.base_commit_sha:
                disk_changed = await git_tracker.list_changed_files(
                    session.base_commit_sha,
                    current_head,
                )
                conflicts = sorted(set(disk_changed) & touched_paths)
                if conflicts and not force:
                    raise ArchitectConflictError(
                        {
                            "code": "commit_conflict",
                            "conflict_files": conflicts,
                            "message": (
                                "检测到角色卡在构建师编辑期间产生了新的磁盘变动，以下文件发生冲突："
                                + "、".join(conflicts)
                            ),
                        }
                    )

            # 2. 判断是否修改/新增了 State/schema.json（或显式要求重置状态），并执行 State/current.json 合并/重置
            schema_was_modified = any(f.rel_path == "State/schema.json" for f in modified_drafts)
            current_was_modified = any(f.rel_path == "State/current.json" for f in modified_drafts)
            if (schema_was_modified or reset_state_values) and active_schema_rec is not None and not active_schema_rec.is_deleted:
                new_schema = StateSchema.model_validate(json.loads(active_schema_rec.draft_content))
                if not reset_state_values:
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
            new_name = str(disk_yaml.get("name") or "").strip() or existing_card.name
            trig_cfg, hb_cfg, dream_cfg, state_cfg = self._parse_card_configs_from_yaml(
                disk_yaml,
                fallback_card=existing_card,
                state_enabled_override=state_enabled,
            )
            card_updates: dict[str, Any] = {
                "name": new_name,
                "trigger_config": trig_cfg,
                "heartbeat_config": hb_cfg,
                "dream_config": dream_cfg,
                "state_config": state_cfg,
            }
            new_avatar_id = await self._attach_temp_avatar_to_card(
                card_id=card_id,
                avatar_temp_path=session.avatar_temp_path,
            )
            if new_avatar_id:
                card_updates["avatar_media_id"] = new_avatar_id
            await self.repo.update_card_fields(card_id, **card_updates)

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

        # 8. 同步刷新草稿基线（清除已删行、更新 base_content）便于继续留在本页微调
        for f in drafts:
            if f.is_deleted:
                await self.repo.delete_architect_draft_file_row(session.id, f.rel_path)
            else:
                synced_content = f.draft_content
                if f.rel_path == "card.yaml" and card_yaml_override_text is not None:
                    synced_content = card_yaml_override_text
                elif f.rel_path == "State/current.json" and merged_state_current_text is not None:
                    synced_content = merged_state_current_text
                await self.repo.upsert_architect_draft_file(
                    f.model_copy(
                        update={
                            "base_content": synced_content,
                            "draft_content": synced_content,
                            "source_type": "existing",
                            "review_status": "approved",
                        }
                    )
                )

        if merged_state_current_text is not None and "State/current.json" not in by_path:
            await self.repo.upsert_architect_draft_file(
                ArchitectDraftFileRecord(
                    session_id=session.id,
                    rel_path="State/current.json",
                    base_content=merged_state_current_text,
                    draft_content=merged_state_current_text,
                    source_type="existing",
                    review_status="approved",
                    is_locked=False,
                    is_deleted=False,
                    summary="已按新 Schema 非破坏性增量合并并同步基线",
                )
            )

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
            "card": card_payload,
            "session": await self.serialize_session(updated_sess),
        }
