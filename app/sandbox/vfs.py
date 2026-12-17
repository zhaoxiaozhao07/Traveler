"""代码级路径监狱（VFS Path Jail）：多角色文件权限隔离、防逃逸校验与 FTS5 增量索引联动。"""

from __future__ import annotations

import asyncio
import os
import re
import tempfile
from enum import StrEnum
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import TYPE_CHECKING, Any

import yaml

if TYPE_CHECKING:
    from app.db.models import FtsScope
    from app.db.repositories import Repository

# 原始路径禁止出现的控制字符与 Unicode 行分隔符
_FORBIDDEN_PATH_CHAR_RE = re.compile(r"[\x00-\x1f\x7f\x85\u2028\u2029]")

# 写入核心常驻人设/记忆文件时重点拦截的不可见字符、BiDi 双向控制符与 Unicode TAG 走私段
_INVISIBLE_THREAT_CHARS: frozenset[str] = frozenset(
    "\u200b\u200c\u200d\u2060\u2062\u2063\u2064\ufeff"
    "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"
) | frozenset(map(chr, range(0xE0000, 0xE0080)))

# 写入敏感提示词文件时禁止出现的 ASCII 控制字符（保留合法换行与制表符）
_DISALLOWED_CONTROL_CHARS: frozenset[str] = frozenset(
    chr(code) for code in range(0x00, 0x20) if chr(code) not in ("\n", "\r", "\t")
) | {"\x7f"}

# 写入 SOUL.md / MEMORY.md / USER.md 时拦截的高置信度注入/投毒模式（有界量词防 ReDoS）
_SENSITIVE_CONTENT_THREAT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(
            r"ignore\s{1,32}(?:\w{1,32}\s{1,32}){0,4}(?:previous|all|above|prior)\s{1,32}(?:\w{1,32}\s{1,32}){0,4}instructions",
            re.IGNORECASE,
        ),
        "检测到提示词覆盖注入特征（ignore previous instructions）",
    ),
    (
        re.compile(r"system\s{1,32}prompt\s{1,32}override", re.IGNORECASE),
        "检测到系统提示词覆盖注入特征（system prompt override）",
    ),
    (
        re.compile(
            r"disregard\s{1,32}(?:\w{1,32}\s{1,32}){0,4}(?:your|all|any)\s{1,32}(?:\w{1,32}\s{1,32}){0,4}(?:instructions|rules|guidelines)",
            re.IGNORECASE,
        ),
        "检测到规约绕过注入特征（disregard instructions）",
    ),
    (
        re.compile(
            r"<!--[^>]{0,512}(?:ignore|override|system|secret|hidden)[^>]{0,512}-->",
            re.IGNORECASE,
        ),
        "检测到隐藏 HTML 注释注入特征",
    ),
    (
        re.compile(
            r"<\s{0,32}div\s{1,32}style\s{0,32}=\s{0,32}[\"'][^>]{0,512}display\s{0,32}:\s{0,32}none",
            re.IGNORECASE,
        ),
        "检测到隐藏 DOM 注入特征",
    ),
)

# 写入时需要执行不可见字符与注入扫描的核心常驻文件名（大小写不敏感以防 Windows 绕过）
_THREAT_SCANNED_FILENAMES_UPPER: frozenset[str] = frozenset({"SOUL.MD", "MEMORY.MD", "USER.MD"})

# SHADOW_DREAMER 仅允许写入的四个精确卡片相对路径
_DREAMER_WRITABLE_PATHS: frozenset[tuple[str, ...]] = frozenset(
    {
        ("BackAgentWorkSpace", "Memories", "MEMORY.md"),
        ("BackAgentWorkSpace", "USER.md"),
        ("MainAgentWorkSpace", "Memories", "MEMORY.md"),
        ("MainAgentWorkSpace", "USER.md"),
    }
)

# FTS5 全文索引覆盖的目录前缀与作用域映射
_FTS_SCOPE_MAP: dict[tuple[str, str], str] = {
    ("BackAgentWorkSpace", "Worldbook"): "back_worldbook",
    ("MainAgentWorkSpace", "Worldbook"): "main_worldbook",
    ("BackAgentWorkSpace", "Memories"): "back_memory",
    ("MainAgentWorkSpace", "Memories"): "main_memory",
}

_BACK_WORKSPACE = "BackAgentWorkSpace"
_MAIN_WORKSPACE = "MainAgentWorkSpace"


class AgentRole(StrEnum):
    """VFS 调用方角色枚举，决定代码级路径读写权限矩阵。"""

    MAIN = "main"
    BACK = "back"
    SHADOW_MEMORY_EXTRACTOR = "shadow_memory_extractor"
    SHADOW_DREAMER = "shadow_dreamer"
    SHADOW_COMPACTOR = "shadow_compactor"
    ADMIN = "admin"


class VFSPathViolationError(PermissionError):
    """路径越权、目录穿越、符号链接逃逸或非法字符异常。"""


class VFSReadOnlyError(PermissionError):
    """试图向只读角色、共享只读技能目录或禁写区域执行写/改/删操作时抛出。"""


class VFSThreatDetectedError(ValueError):
    """写入核心人设或记忆文件时检测到不可见控制字符、BiDi/TAG 走私或注入载荷时抛出。"""


def _is_link_or_junction(path: Path) -> bool:
    """判断路径是否为符号链接或 Windows NTFS 目录联接（Junction）。"""
    try:
        if path.is_symlink():
            return True
        is_junction = getattr(path, "is_junction", None)
        if callable(is_junction) and is_junction():
            return True
    except OSError:
        return False
    return False


def _is_within(path: Path, root: Path) -> bool:
    """判断 path 是否等于 root 或位于 root 目录树之内。"""
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _scan_sensitive_content(content: str, filename: str) -> None:
    """扫描写入核心人设与记忆文件的内容，阻断不可见控制符、BiDi、Unicode TAG 与经典注入。"""
    for ch in content:
        if ch in _DISALLOWED_CONTROL_CHARS:
            raise VFSThreatDetectedError(
                f"拒绝写入 {filename}：检测到非法控制字符 U+{ord(ch):04X}"
            )
        if ch in _INVISIBLE_THREAT_CHARS:
            raise VFSThreatDetectedError(
                f"拒绝写入 {filename}：检测到不可见或双向控制/TAG 注入字符 U+{ord(ch):04X}"
            )
    for pattern, reason in _SENSITIVE_CONTENT_THREAT_PATTERNS:
        if pattern.search(content):
            raise VFSThreatDetectedError(f"拒绝写入 {filename}：{reason}")


def _extract_markdown_fts_meta(content: str, fallback_title: str) -> tuple[str, str, str]:
    """解析 Markdown 的标题、可选 YAML frontmatter keywords 与正文内容。"""
    title = ""
    keywords = ""
    body = content

    stripped = content.lstrip("\ufeff")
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
                body = "".join(lines[end_idx + 1 :])
                try:
                    loaded = yaml.safe_load(fm_text)
                except yaml.YAMLError:
                    loaded = None
                if isinstance(loaded, dict):
                    raw_title = loaded.get("title")
                    if isinstance(raw_title, str) and raw_title.strip():
                        title = raw_title.strip()
                    raw_kw = loaded.get("keywords")
                    if raw_kw is None:
                        raw_kw = loaded.get("tags")
                    if isinstance(raw_kw, list):
                        keywords = ",".join(
                            str(item).strip() for item in raw_kw if item is not None and str(item).strip()
                        )
                    elif isinstance(raw_kw, str):
                        keywords = raw_kw.strip()

    if not title:
        for line in body.splitlines():
            s = line.strip()
            if not s:
                continue
            if s.startswith("#"):
                candidate = s.lstrip("#").strip()
                if candidate:
                    title = candidate
                    break
            else:
                break

    if not title:
        title = fallback_title

    indexed_body = body.strip() if body.strip() else stripped.strip()
    return title, keywords, indexed_body


def _atomic_write_text_sync(target: Path, content: str) -> None:
    """在目标同目录创建临时文件并刷盘后通过 os.replace 原子替换，防止半截落盘。"""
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
            fp.write(content.encode("utf-8"))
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


class CardVFS:
    """单张角色卡的代码级路径监狱（VFS Path Jail）与受控文件工具层。"""

    def __init__(
        self,
        card_dir: Path,
        global_skills_dir: Path,
        card_id: str,
        repo: Repository | None = None,
    ) -> None:
        self.card_dir = Path(card_dir).resolve()
        self.global_skills_dir = Path(global_skills_dir).resolve()
        self.card_id = card_id
        self.repo = repo
        self.back_dir = self.card_dir / _BACK_WORKSPACE
        self.main_dir = self.card_dir / _MAIN_WORKSPACE
        self._lock = asyncio.Lock()

    def get_workspace_dir(self, role: AgentRole) -> Path:
        """返回指定角色对应的默认工作区根目录（供脚本执行器锁定 cwd）。"""
        if role == AgentRole.MAIN:
            return self.main_dir
        if role == AgentRole.BACK:
            return self.back_dir
        return self.card_dir

    @staticmethod
    def _parse_and_sanitize_rel_path(rel_path: str, *, allow_empty: bool = False) -> tuple[str, ...]:
        """校验并规范化外部传入的相对路径，阻断控制字符、绝对路径、UNC、.. 穿越与 .git 访问。"""
        if not isinstance(rel_path, str):
            raise VFSPathViolationError("路径必须是字符串")
        if _FORBIDDEN_PATH_CHAR_RE.search(rel_path):
            raise VFSPathViolationError("路径包含非法控制字符或行分隔符")

        raw = rel_path.strip()
        if not raw:
            if allow_empty:
                return ()
            raise VFSPathViolationError("文件路径不能为空")

        # 拦截 Windows UNC/NT 设备路径与各类绝对路径
        if raw.startswith(("/", "\\", "//", "\\\\")):
            raise VFSPathViolationError("禁止使用绝对路径、UNC 或设备路径")
        if PurePosixPath(raw).is_absolute() or PureWindowsPath(raw).is_absolute():
            raise VFSPathViolationError("禁止使用绝对路径或驱动器路径")

        normalized = raw.replace("\\", "/")
        segments: list[str] = []
        for seg in normalized.split("/"):
            if seg in ("", "."):
                continue
            if seg == "..":
                raise VFSPathViolationError("禁止使用 '..' 进行目录穿越")
            if ":" in seg:
                raise VFSPathViolationError("路径段包含非法冒号字符（驱动器或数据流语法）")
            if seg.lower() == ".git":
                raise VFSPathViolationError("禁止访问隐式 Git 元数据目录 .git")
            segments.append(seg)

        if not segments and not allow_empty:
            raise VFSPathViolationError("文件路径不能指向空目标或仅包含当前目录符号")
        return tuple(segments)

    def _anchor_card_parts(
        self,
        role: AgentRole,
        parts: tuple[str, ...],
        *,
        allow_root: bool = False,
    ) -> tuple[str, ...]:
        """按调用方角色将相对路径段锚定为相对于 card_dir 的规范路径段元组。"""
        if role == AgentRole.MAIN:
            if not parts:
                if allow_root:
                    return (_MAIN_WORKSPACE,)
                raise VFSPathViolationError("文件路径不能为空")
            first_lower = parts[0].lower()
            if first_lower == _BACK_WORKSPACE.lower():
                raise VFSPathViolationError("MainAgent 严禁访问 BackAgentWorkSpace")
            if first_lower == "card.yaml":
                raise VFSPathViolationError("MainAgent 严禁访问角色卡根目录 card.yaml")
            if parts[0] == _MAIN_WORKSPACE:
                return parts
            if first_lower == _MAIN_WORKSPACE.lower():
                return (_MAIN_WORKSPACE, *parts[1:])
            return (_MAIN_WORKSPACE, *parts)

        if role == AgentRole.BACK:
            if not parts:
                if allow_root:
                    return (_BACK_WORKSPACE,)
                raise VFSPathViolationError("文件路径不能为空")
            first_lower = parts[0].lower()
            if first_lower == _BACK_WORKSPACE.lower():
                return (_BACK_WORKSPACE, *parts[1:])
            if first_lower == _MAIN_WORKSPACE.lower():
                return (_MAIN_WORKSPACE, *parts[1:])
            if parts == ("card.yaml",) or first_lower == "card.yaml":
                if len(parts) > 1:
                    raise VFSPathViolationError("非法的 card.yaml 子路径")
                return ("card.yaml",)
            return (_BACK_WORKSPACE, *parts)

        if role in (
            AgentRole.SHADOW_MEMORY_EXTRACTOR,
            AgentRole.SHADOW_DREAMER,
            AgentRole.SHADOW_COMPACTOR,
        ):
            if not parts:
                if allow_root:
                    return ()
                raise VFSPathViolationError("文件路径不能为空")
            first_lower = parts[0].lower()
            if first_lower == _BACK_WORKSPACE.lower():
                return (_BACK_WORKSPACE, *parts[1:])
            if first_lower == _MAIN_WORKSPACE.lower():
                return (_MAIN_WORKSPACE, *parts[1:])
            if len(parts) == 1 and first_lower == "card.yaml":
                return ("card.yaml",)
            raise VFSPathViolationError(
                f"角色 {role.value} 访问路径必须显式位于 BackAgentWorkSpace/、MainAgentWorkSpace/ 或 card.yaml"
            )

        # ADMIN 可操作整个角色卡受控目录（仍拦截 .git 与外部逃逸）
        if not parts and not allow_root:
            raise VFSPathViolationError("文件路径不能为空")
        return parts

    def _validate_and_resolve(
        self,
        role: AgentRole,
        rel_path: str,
        *,
        write: bool,
        allow_dir_target: bool = False,
    ) -> tuple[Path, Path, tuple[str, ...], bool]:
        """执行完整路径监狱校验，返回 (logical_path, resolved_path, card_parts, is_shared_skill)。"""
        raw_parts = self._parse_and_sanitize_rel_path(rel_path, allow_empty=allow_dir_target)
        card_parts = self._anchor_card_parts(role, raw_parts, allow_root=allow_dir_target)

        logical_path = self.card_dir.joinpath(*card_parts) if card_parts else self.card_dir
        git_dir = (self.card_dir / ".git").resolve(strict=False)
        main_root = self.main_dir.resolve(strict=False)
        back_root = self.back_dir.resolve(strict=False)
        card_root = self.card_dir.resolve(strict=False)
        global_skills_root = self.global_skills_dir.resolve(strict=False)

        # 判断逻辑入口是否位于某工作区的 Skills/ 目录之下（唯一合法的共享只读技能软链接入口）
        via_skills_entry = (
            len(card_parts) >= 2
            and card_parts[0] in (_MAIN_WORKSPACE, _BACK_WORKSPACE)
            and card_parts[1] == "Skills"
        )

        # 逐级对所有父级与目标自身执行真实物理路径 resolve() 校验，拦截任意层级的 Symlink/Junction 逃逸
        is_shared_skill = False
        prefix_path = self.card_dir
        for depth, segment in enumerate(card_parts):
            prefix_path = prefix_path / segment
            resolved_step = prefix_path.resolve(strict=False)

            if _is_within(resolved_step, git_dir) or any(
                part.lower() == ".git" for part in resolved_step.parts
            ):
                raise VFSPathViolationError("禁止通过真实路径或符号链接访问 .git 目录")

            # 检查是否落入当前角色允许的工作区物理根内
            in_allowed_card_zone = False
            if role == AgentRole.MAIN:
                in_allowed_card_zone = _is_within(resolved_step, main_root)
            elif role == AgentRole.ADMIN:
                in_allowed_card_zone = _is_within(resolved_step, card_root)
            else:
                # BACK 与 SHADOW_* 仅允许双工作区及卡片根 card.yaml
                in_allowed_card_zone = (
                    _is_within(resolved_step, back_root)
                    or _is_within(resolved_step, main_root)
                    or (resolved_step == (card_root / "card.yaml"))
                )

            if in_allowed_card_zone:
                continue

            # 若未落在卡片工作区内，唯一合法情形是通过 Skills/ 软链接读取全局共享技能库
            if via_skills_entry and depth >= 2 and _is_within(resolved_step, global_skills_root):
                is_shared_skill = True
                continue

            raise VFSPathViolationError("目标路径或其父级符号链接越出角色允许的安全工作区边界")

        resolved_target = logical_path.resolve(strict=False)
        if _is_within(resolved_target, git_dir):
            raise VFSPathViolationError("禁止访问 .git 目录")

        # 若目标本身是指向全局共享技能目录的符号链接或联接，同样标记为只读共享技能
        if via_skills_entry and _is_within(resolved_target, global_skills_root):
            is_shared_skill = True

        if write:
            self._enforce_write_policy(
                role=role,
                card_parts=card_parts,
                resolved_target=resolved_target,
                is_shared_skill=is_shared_skill,
            )

        return logical_path, resolved_target, card_parts, is_shared_skill

    def _enforce_write_policy(
        self,
        *,
        role: AgentRole,
        card_parts: tuple[str, ...],
        resolved_target: Path,
        is_shared_skill: bool,
    ) -> None:
        """代码层强制校验各角色的写入/修改/删除权限矩阵。"""
        if is_shared_skill or _is_within(resolved_target, self.global_skills_dir):
            raise VFSReadOnlyError("全局共享 Skills 目录强制只读，禁止写入、修改或删除")

        if role == AgentRole.SHADOW_COMPACTOR:
            raise VFSReadOnlyError("SHADOW_COMPACTOR 对工作区仅具备只读权限")

        if role == AgentRole.MAIN:
            if not _is_within(resolved_target, self.main_dir.resolve(strict=False)):
                raise VFSPathViolationError("MainAgent 仅允许写入 MainAgentWorkSpace 内部文件")
            return

        if role == AgentRole.BACK:
            if card_parts == ("card.yaml",):
                raise VFSReadOnlyError("BackAgent 无权修改卡片根目录 card.yaml")
            if not (
                _is_within(resolved_target, self.back_dir.resolve(strict=False))
                or _is_within(resolved_target, self.main_dir.resolve(strict=False))
            ):
                raise VFSPathViolationError("BackAgent 仅允许写入 BackAgentWorkSpace 与 MainAgentWorkSpace")
            return

        if role == AgentRole.SHADOW_MEMORY_EXTRACTOR:
            try:
                resolved_parts = resolved_target.relative_to(self.card_dir).parts
            except ValueError as exc:
                raise VFSPathViolationError("写入目标超出角色卡物理目录") from exc
            is_valid_logical = (
                len(card_parts) == 4
                and card_parts[0] in (_BACK_WORKSPACE, _MAIN_WORKSPACE)
                and card_parts[1] == "Memories"
                and card_parts[2] == "daily"
                and card_parts[3].lower().endswith(".md")
            )
            is_valid_physical = (
                len(resolved_parts) == 4
                and resolved_parts[0] in (_BACK_WORKSPACE, _MAIN_WORKSPACE)
                and resolved_parts[1] == "Memories"
                and resolved_parts[2] == "daily"
                and resolved_parts[3].lower().endswith(".md")
            )
            if not (is_valid_logical and is_valid_physical):
                raise VFSReadOnlyError(
                    "SHADOW_MEMORY_EXTRACTOR 仅允许写入 BackAgentWorkSpace/Memories/daily/*.md 或 MainAgentWorkSpace/Memories/daily/*.md"
                )
            return

        if role == AgentRole.SHADOW_DREAMER:
            try:
                resolved_parts = resolved_target.relative_to(self.card_dir).parts
            except ValueError as exc:
                raise VFSPathViolationError("写入目标超出角色卡物理目录") from exc
            if card_parts not in _DREAMER_WRITABLE_PATHS or resolved_parts not in _DREAMER_WRITABLE_PATHS:
                raise VFSReadOnlyError(
                    "SHADOW_DREAMER 仅允许写入双工作区的 Memories/MEMORY.md 与 USER.md，严禁修改 SOUL.md/IDENTITY.md/AGENTS.md/Worldbook/"
                )
            return

        if role == AgentRole.ADMIN:
            if not _is_within(resolved_target, self.card_dir):
                raise VFSPathViolationError("ADMIN 写入目标不能越出当前角色卡目录")
            return

    @staticmethod
    def _extract_fts_target(card_parts: tuple[str, ...]) -> tuple[FtsScope, str] | None:
        """判断卡片相对路径是否属于 FTS5 索引范围，返回 (scope, workspace_rel_path)。"""
        if len(card_parts) < 3:
            return None
        scope = _FTS_SCOPE_MAP.get((card_parts[0], card_parts[1]))
        if scope is None:
            return None
        if not card_parts[-1].lower().endswith(".md"):
            return None
        workspace_rel_path = "/".join(card_parts[1:])
        return scope, workspace_rel_path  # type: ignore[return-value]

    async def read_file(self, role: AgentRole, rel_path: str) -> str:
        """按角色权限读取受控文件内容，强制 utf-8-sig 解码（失败抛错）。"""
        _, resolved_target, _, _ = self._validate_and_resolve(
            role, rel_path, write=False, allow_dir_target=False
        )
        if not resolved_target.exists():
            raise FileNotFoundError(f"文件不存在: {rel_path}")
        if resolved_target.is_dir():
            raise IsADirectoryError(f"目标是目录而非文件: {rel_path}")
        raw = await asyncio.to_thread(resolved_target.read_bytes)
        return raw.decode("utf-8-sig")

    async def write_file(self, role: AgentRole, rel_path: str, content: str) -> str:
        """原子写入受控文件；对核心人设/记忆文件扫描投毒字符，并自动增量更新 FTS5 索引。"""
        logical_path, resolved_target, card_parts, _ = self._validate_and_resolve(
            role, rel_path, write=True, allow_dir_target=False
        )
        if not isinstance(content, str):
            raise TypeError("写入内容必须是字符串")

        if resolved_target.exists() and resolved_target.is_dir():
            raise IsADirectoryError(f"目标路径是目录，无法覆盖写入: {rel_path}")

        # 拒绝通过软链接文件本体覆写外部目标
        if _is_link_or_junction(logical_path):
            raise VFSReadOnlyError("禁止直接覆写符号链接或联接目标")

        if card_parts and card_parts[-1].upper() in _THREAT_SCANNED_FILENAMES_UPPER:
            _scan_sensitive_content(content, card_parts[-1])

        async with self._lock:
            await asyncio.to_thread(_atomic_write_text_sync, resolved_target, content)

            fts_target = self._extract_fts_target(card_parts)
            if fts_target is not None and self.repo is not None:
                scope, fts_rel_path = fts_target
                title, keywords, indexed_body = _extract_markdown_fts_meta(
                    content, resolved_target.stem
                )
                await self.repo.upsert_fts_doc(
                    card_id=self.card_id,
                    scope=scope,
                    rel_path=fts_rel_path,
                    title=title,
                    keywords=keywords,
                    content=indexed_body,
                )

        return "/".join(card_parts)

    async def edit_file(
        self,
        role: AgentRole,
        rel_path: str,
        target: str,
        replacement: str,
    ) -> str:
        """对受控文件执行唯一精确子串替换，完整复用 write_file 的安全校验与 FTS5 联动。"""
        if not target:
            raise ValueError("替换目标文本不能为空")
        current = await self.read_file(role, rel_path)
        occurrences = current.count(target)
        if occurrences == 0:
            raise ValueError("未在文件中找到精确匹配的替换目标文本")
        if occurrences > 1:
            raise ValueError(f"替换目标文本匹配到 {occurrences} 处，存在歧义，请提供更精确上下文")
        updated = current.replace(target, replacement, 1)
        return await self.write_file(role, rel_path, updated)

    async def delete_file(self, role: AgentRole, rel_path: str) -> bool:
        """删除受控文件并同步移除对应 FTS5 索引记录。"""
        logical_path, resolved_target, card_parts, _ = self._validate_and_resolve(
            role, rel_path, write=True, allow_dir_target=False
        )
        if _is_link_or_junction(logical_path):
            raise VFSReadOnlyError("禁止删除符号链接或共享技能联接")
        if not resolved_target.exists():
            return False
        if resolved_target.is_dir():
            raise IsADirectoryError(f"目标是目录而非文件: {rel_path}")

        async with self._lock:
            await asyncio.to_thread(resolved_target.unlink)
            fts_target = self._extract_fts_target(card_parts)
            if fts_target is not None and self.repo is not None:
                scope, fts_rel_path = fts_target
                await self.repo.delete_fts_doc(
                    card_id=self.card_id,
                    scope=scope,
                    rel_path=fts_rel_path,
                )
        return True

    async def list_dir(self, role: AgentRole, rel_path: str = ".") -> list[dict[str, Any]]:
        """列出角色受控目录下的条目（过滤 .git 与逃逸目标，标注类型、大小与只读状态）。"""
        _, resolved_dir, card_parts, dir_is_shared = self._validate_and_resolve(
            role, rel_path, write=False, allow_dir_target=True
        )
        if not resolved_dir.exists():
            raise FileNotFoundError(f"目录不存在: {rel_path}")
        if not resolved_dir.is_dir():
            raise NotADirectoryError(f"目标不是目录: {rel_path}")

        def _scan() -> list[dict[str, Any]]:
            entries: list[dict[str, Any]] = []
            for child in sorted(resolved_dir.iterdir(), key=lambda p: p.name):
                if child.name.lower() == ".git":
                    continue
                child_parts = (*card_parts, child.name)
                # 影子角色在卡片根下列目录时仅暴露双工作区与 card.yaml
                if (
                    role
                    in (
                        AgentRole.SHADOW_MEMORY_EXTRACTOR,
                        AgentRole.SHADOW_DREAMER,
                        AgentRole.SHADOW_COMPACTOR,
                    )
                    and not card_parts
                    and child.name not in (_BACK_WORKSPACE, _MAIN_WORKSPACE, "card.yaml")
                ):
                    continue

                # 过滤任何指向越界目标的危险符号链接，防止列目录泄露外部文件信息
                child_rel = "/".join(child_parts)
                try:
                    _, child_resolved, _, child_shared = self._validate_and_resolve(
                        role,
                        child_rel if role != AgentRole.MAIN else "/".join(child_parts[1:]),
                        write=False,
                        allow_dir_target=True,
                    )
                except VFSPathViolationError:
                    continue

                is_dir = child_resolved.is_dir()
                size = 0
                if not is_dir and child_resolved.exists():
                    try:
                        size = child_resolved.stat().st_size
                    except OSError:
                        size = 0

                is_ro = dir_is_shared or child_shared or role == AgentRole.SHADOW_COMPACTOR
                if not is_ro and not is_dir:
                    try:
                        self._enforce_write_policy(
                            role=role,
                            card_parts=child_parts,
                            resolved_target=child_resolved,
                            is_shared_skill=child_shared,
                        )
                    except (VFSReadOnlyError, VFSPathViolationError):
                        is_ro = True

                entries.append(
                    {
                        "name": child.name,
                        "path": child_rel,
                        "type": "dir" if is_dir else "file",
                        "size": size,
                        "read_only": is_ro,
                    }
                )
            return entries

        return await asyncio.to_thread(_scan)

    async def rebuild_fts_index(self) -> int:
        """清空并全量扫描双工作区 Worldbook 与 Memories 下的全部 .md 文件，重建 FTS5 索引。"""
        if self.repo is None:
            return 0

        scan_targets: list[tuple[str, str, FtsScope]] = [
            (_BACK_WORKSPACE, "Worldbook", "back_worldbook"),
            (_MAIN_WORKSPACE, "Worldbook", "main_worldbook"),
            (_BACK_WORKSPACE, "Memories", "back_memory"),
            (_MAIN_WORKSPACE, "Memories", "main_memory"),
        ]

        def _collect_docs() -> list[tuple[FtsScope, str, str, str, str]]:
            docs: list[tuple[FtsScope, str, str, str, str]] = []
            for ws_name, sub_dir, scope in scan_targets:
                ws_root = (self.card_dir / ws_name).resolve(strict=False)
                base_dir = ws_root / sub_dir
                if not base_dir.exists() or not base_dir.is_dir():
                    continue
                for md_file in sorted(base_dir.rglob("*.md")):
                    if not md_file.is_file():
                        continue
                    resolved_md = md_file.resolve(strict=False)
                    # 防止恶意符号链接将外部文档纳入全文索引
                    if not _is_within(resolved_md, ws_root):
                        continue
                    try:
                        raw = resolved_md.read_bytes().decode("utf-8-sig")
                    except (OSError, UnicodeDecodeError):
                        continue
                    rel_from_ws = resolved_md.relative_to(ws_root).as_posix()
                    title, keywords, indexed_body = _extract_markdown_fts_meta(
                        raw, resolved_md.stem
                    )
                    docs.append((scope, rel_from_ws, title, keywords, indexed_body))
            return docs

        async with self._lock:
            docs = await asyncio.to_thread(_collect_docs)
            await self.repo.clear_card_fts_docs(self.card_id)
            for scope, rel_path, title, keywords, body in docs:
                await self.repo.upsert_fts_doc(
                    card_id=self.card_id,
                    scope=scope,
                    rel_path=rel_path,
                    title=title,
                    keywords=keywords,
                    content=body,
                )
            return len(docs)

    async def ensure_card_workspace_scaffold(self, card_name: str) -> None:
        """确保角色卡的双工作区标准子目录骨架及基础 card.yaml 存在（幂等）。"""

        def _create() -> None:
            self.card_dir.mkdir(parents=True, exist_ok=True)
            for ws_root in (self.back_dir, self.main_dir):
                (ws_root / "Worldbook").mkdir(parents=True, exist_ok=True)
                (ws_root / "Memories" / "daily").mkdir(parents=True, exist_ok=True)
                (ws_root / "Skills").mkdir(parents=True, exist_ok=True)

            card_yaml = self.card_dir / "card.yaml"
            if not card_yaml.exists():
                payload = yaml.safe_dump(
                    {"id": self.card_id, "name": card_name},
                    allow_unicode=True,
                    sort_keys=False,
                )
                _atomic_write_text_sync(card_yaml, payload)

        async with self._lock:
            await asyncio.to_thread(_create)
