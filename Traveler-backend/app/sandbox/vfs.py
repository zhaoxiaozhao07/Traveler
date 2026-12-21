"""代码级路径监狱（VFS Path Jail）：多角色文件权限隔离、防逃逸校验与 FTS5 增量索引联动。"""

from __future__ import annotations

import asyncio
import os
import re
import tempfile
import unicodedata
from enum import StrEnum
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import TYPE_CHECKING, Any

import yaml

if TYPE_CHECKING:
    from app.db.models import FtsScope
    from app.db.repositories import Repository

# 单文件读取默认字节上限（2MB），防止超大文件打爆内存或上下文窗口
DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024

# Windows 保留设备名集合（不区分大小写及扩展名，防止路径绕过与阻塞句柄）
_WINDOWS_RESERVED_DEVICE_NAMES: frozenset[str] = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)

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

# 写入核心常驻提示词文件时拦截的高置信度注入/投毒模式（有界量词防 ReDoS）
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
_THREAT_SCANNED_FILENAMES_UPPER: frozenset[str] = frozenset(
    {"SOUL.MD", "MEMORY.MD", "USER.MD", "AGENTS.MD", "IDENTITY.MD", "HEARTBEAT.MD"}
)

# SHADOW_DREAMER 仅允许写入的四个精确卡片相对路径
_DREAMER_WRITABLE_PATHS: frozenset[tuple[str, ...]] = frozenset(
    {
        ("BackAgentWorkSpace", "Memories", "MEMORY.md"),
        ("BackAgentWorkSpace", "USER.md"),
        ("MainAgentWorkSpace", "Memories", "MEMORY.md"),
        ("MainAgentWorkSpace", "USER.md"),
    }
)

# FTS5 全文索引覆盖的目录前缀与作用域映射（全部小写归一化防 Windows 大小写绕过）
_FTS_SCOPE_MAP_LOWER: dict[tuple[str, str], tuple[str, str]] = {
    ("backagentworkspace", "worldbook"): ("back_worldbook", "Worldbook"),
    ("mainagentworkspace", "worldbook"): ("main_worldbook", "Worldbook"),
    ("backagentworkspace", "memories"): ("back_memory", "Memories"),
    ("mainagentworkspace", "memories"): ("main_memory", "Memories"),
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


def _match_threat_pattern(text: str) -> str | None:
    """对文本执行 NFKC 归一化与空白折叠后匹配高危提示词注入模式，命中返回原因说明。"""
    normalized = unicodedata.normalize("NFKC", text)
    collapsed = re.sub(r"\s+", " ", normalized)
    for candidate in (normalized, collapsed):
        for pattern, reason in _SENSITIVE_CONTENT_THREAT_PATTERNS:
            if pattern.search(candidate):
                return reason
    return None


def _scan_sensitive_content(content: str, filename: str) -> None:
    """扫描写入核心人设与记忆文件的内容，先查非法/不可见符再经 NFKC 与空白折叠阻断注入。"""
    for ch in content:
        if ch in _DISALLOWED_CONTROL_CHARS:
            raise VFSThreatDetectedError(
                f"拒绝写入 {filename}：检测到非法控制字符 U+{ord(ch):04X}"
            )
        if ch in _INVISIBLE_THREAT_CHARS:
            raise VFSThreatDetectedError(
                f"拒绝写入 {filename}：检测到不可见或双向控制/TAG 注入字符 U+{ord(ch):04X}"
            )
    normalized = unicodedata.normalize("NFKC", content)
    for ch in normalized:
        if ch in _DISALLOWED_CONTROL_CHARS:
            raise VFSThreatDetectedError(
                f"拒绝写入 {filename}：NFKC 归一化后检测到非法控制字符 U+{ord(ch):04X}"
            )
        if ch in _INVISIBLE_THREAT_CHARS:
            raise VFSThreatDetectedError(
                f"拒绝写入 {filename}：NFKC 归一化后检测到不可见注入字符 U+{ord(ch):04X}"
            )
    reason = _match_threat_pattern(normalized)
    if reason is not None:
        raise VFSThreatDetectedError(f"拒绝写入 {filename}：{reason}")


def sanitize_prompt_file_content(text: str, rel_path: str) -> str:
    """在上下文装配加载期扫描提示词文件内容，命中高危注入或不可见字符时执行 [BLOCKED] 隔离与清洗。"""
    if not text:
        return text

    bad_chars = _DISALLOWED_CONTROL_CHARS | _INVISIBLE_THREAT_CHARS
    removed_count = 0
    cleaned_chars: list[str] = []
    for ch in text:
        if ch in bad_chars:
            removed_count += 1
        else:
            cleaned_chars.append(ch)
    cleaned = "".join(cleaned_chars)

    # 对 NFKC 归一化后再复查不可见/控制符，避免兼容字符展开引入隐蔽威胁
    normalized = unicodedata.normalize("NFKC", cleaned)
    if any(ch in bad_chars for ch in normalized):
        cleaned = "".join(ch for ch in normalized if ch not in bad_chars)
        removed_count += 1

    reason = _match_threat_pattern(cleaned)
    if reason is not None:
        return f"[BLOCKED: {rel_path} 检测到高危提示词注入特征，原始内容已隔离]"

    if removed_count > 0:
        header = f"[BLOCKED: {rel_path} 检测到并已清除 {removed_count} 个不可见或非法控制字符]"
        return f"{header}\n{cleaned}" if cleaned.strip() else header

    return text


def _read_bytes_limited_sync(target: Path, max_bytes: int) -> bytes:
    """带体积硬上限的同步二进制读取，防止超大文件引发内存耗尽。"""
    if max_bytes <= 0:
        raise ValueError("读取体积上限必须大于 0 字节")
    st_size = target.stat().st_size
    if st_size > max_bytes:
        raise ValueError(
            f"文件体积 ({st_size} 字节) 超过单次读取上限 ({max_bytes} 字节): {target.name}"
        )
    with target.open("rb") as fp:
        data = fp.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError(f"文件读取过程中超过体积上限 ({max_bytes} 字节): {target.name}")
    return data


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
    def sanitize_prompt_file_content(text: str, rel_path: str) -> str:
        """供上下文装配器在加载期扫描提示词文件，命中高危注入或不可见字符时做 [BLOCKED] 隔离与清洗。"""
        return sanitize_prompt_file_content(text, rel_path)

    @staticmethod
    def _parse_and_sanitize_rel_path(rel_path: str, *, allow_empty: bool = False) -> tuple[str, ...]:
        """校验并规范化外部传入的相对路径，阻断控制字符、绝对路径、UNC、.. 穿越、Windows 保留名与尾点/尾空格。"""
        if not isinstance(rel_path, str):
            raise VFSPathViolationError("路径必须是字符串")
        if _FORBIDDEN_PATH_CHAR_RE.search(rel_path):
            raise VFSPathViolationError("路径包含非法控制字符或行分隔符")

        if rel_path == "":
            if allow_empty:
                return ()
            raise VFSPathViolationError("文件路径不能为空")

        if not rel_path.strip():
            raise VFSPathViolationError("文件路径不能仅包含空白字符")

        raw_lstrip = rel_path.lstrip()
        # 拦截 Windows UNC/NT 设备路径与各类绝对路径
        if rel_path.startswith(("/", "\\", "//", "\\\\")) or raw_lstrip.startswith(
            ("/", "\\", "//", "\\\\")
        ):
            raise VFSPathViolationError("禁止使用绝对路径、UNC 或设备路径")
        if (
            PurePosixPath(rel_path).is_absolute()
            or PureWindowsPath(rel_path).is_absolute()
            or PurePosixPath(raw_lstrip).is_absolute()
            or PureWindowsPath(raw_lstrip).is_absolute()
        ):
            raise VFSPathViolationError("禁止使用绝对路径或驱动器路径")

        normalized = rel_path.replace("\\", "/")
        segments: list[str] = []
        for seg in normalized.split("/"):
            if seg in ("", "."):
                continue
            if seg == "..":
                raise VFSPathViolationError("禁止使用 '..' 进行目录穿越")
            if seg.endswith(".") or seg.endswith(" "):
                raise VFSPathViolationError(f"路径段禁止以点号或空格结尾（防 Windows 归一化绕过）: {seg!r}")
            if ":" in seg:
                raise VFSPathViolationError("路径段包含非法冒号字符（驱动器或数据流语法）")
            if seg.lower() == ".git":
                raise VFSPathViolationError("禁止访问隐式 Git 元数据目录 .git")
            device_stem = seg.split(".", 1)[0].rstrip(" ").upper()
            if device_stem in _WINDOWS_RESERVED_DEVICE_NAMES:
                raise VFSPathViolationError(f"路径段命中 Windows 保留设备名: {seg!r}")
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
            if first_lower == "state":
                raise VFSPathViolationError("MainAgent 严禁直接访问角色卡根目录 State/")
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
            if first_lower == "state":
                raise VFSPathViolationError("BackAgent 严禁直接访问角色卡根目录 State/")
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

        # 判断逻辑入口是否位于某工作区的 Skills/ 目录之下（大小写不敏感以防 Windows 绕过）
        via_skills_entry = (
            len(card_parts) >= 2
            and card_parts[0].lower() in (_MAIN_WORKSPACE.lower(), _BACK_WORKSPACE.lower())
            and card_parts[1].lower() == "skills"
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

        # P0 安全红线：除 ADMIN 外，任何角色严禁写/改/删任意 **/Skills/** 路径（封堵自写 .py Skill 沙箱逃逸链）
        if role != AgentRole.ADMIN:
            in_logical_skills = any(part.lower() == "skills" for part in card_parts)
            in_physical_skills = False
            if _is_within(resolved_target, self.card_dir):
                try:
                    rel_phys_parts = resolved_target.relative_to(self.card_dir).parts
                    in_physical_skills = any(part.lower() == "skills" for part in rel_phys_parts)
                except ValueError:
                    in_physical_skills = False
            if in_logical_skills or in_physical_skills:
                raise VFSReadOnlyError(
                    f"角色 {role.value} 严禁写入、修改或删除任何 Skills/ 目录下的文件（仅 ADMIN 允许管理技能文件）"
                )

        if role == AgentRole.SHADOW_COMPACTOR:
            raise VFSReadOnlyError("SHADOW_COMPACTOR 对工作区仅具备只读权限")

        if role in (AgentRole.MAIN, AgentRole.BACK):
            raise VFSReadOnlyError("演出期间工作区只读；导演仅能申请 STATE_SHIFT 解封已有世界书")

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
        """判断卡片相对路径是否属于 FTS5 索引范围（大小写归一化），返回 (scope, workspace_rel_path)。"""
        if len(card_parts) < 3:
            return None
        mapped = _FTS_SCOPE_MAP_LOWER.get((card_parts[0].lower(), card_parts[1].lower()))
        if mapped is None:
            return None
        if not card_parts[-1].lower().endswith(".md"):
            return None
        scope, canonical_subdir = mapped
        workspace_rel_path = "/".join((canonical_subdir, *card_parts[2:]))
        return scope, workspace_rel_path  # type: ignore[return-value]

    async def _read_file_unlocked(
        self,
        role: AgentRole,
        rel_path: str,
        *,
        max_bytes: int = DEFAULT_MAX_READ_BYTES,
    ) -> str:
        """在调用方已持锁前提下执行路径校验、体积上限检查与 UTF-8-SIG 解码读取。"""
        _, resolved_target, _, _ = self._validate_and_resolve(
            role, rel_path, write=False, allow_dir_target=False
        )
        if not resolved_target.exists():
            raise FileNotFoundError(f"文件不存在: {rel_path}")
        if resolved_target.is_dir():
            raise IsADirectoryError(f"目标是目录而非文件: {rel_path}")
        raw = await asyncio.to_thread(_read_bytes_limited_sync, resolved_target, max_bytes)
        return raw.decode("utf-8-sig")

    async def _write_file_unlocked(
        self,
        role: AgentRole,
        rel_path: str,
        content: str,
    ) -> str:
        """在调用方已持锁前提下执行路径校验、内容威胁扫描、原子落盘与 FTS5 增量更新。"""
        if not isinstance(content, str):
            raise TypeError("写入内容必须是字符串")

        logical_path, resolved_target, card_parts, _ = self._validate_and_resolve(
            role, rel_path, write=True, allow_dir_target=False
        )

        if resolved_target.exists() and resolved_target.is_dir():
            raise IsADirectoryError(f"目标路径是目录，无法覆盖写入: {rel_path}")

        # 拒绝通过软链接文件本体覆写外部目标
        if _is_link_or_junction(logical_path):
            raise VFSReadOnlyError("禁止直接覆写符号链接或联接目标")

        if card_parts and card_parts[-1].upper() in _THREAT_SCANNED_FILENAMES_UPPER:
            _scan_sensitive_content(content, card_parts[-1])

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

    async def read_file(
        self,
        role: AgentRole,
        rel_path: str,
        *,
        max_bytes: int = DEFAULT_MAX_READ_BYTES,
    ) -> str:
        """原子持锁按角色权限读取受控文件内容，强制体积上限保护与 utf-8-sig 解码。"""
        async with self._lock:
            return await self._read_file_unlocked(role, rel_path, max_bytes=max_bytes)

    async def write_file(self, role: AgentRole, rel_path: str, content: str) -> str:
        """原子持锁完成路径校验、威胁扫描、原子写盘与 FTS5 增量索引更新（消除 TOCTOU）。"""
        async with self._lock:
            return await self._write_file_unlocked(role, rel_path, content)

    async def publish_worldbook(self, filename: str, public_content: str) -> bool:
        """编排器确认 STATE_SHIFT 后专用：只新增同名公开副本，禁止覆盖、跨区或链接。"""
        if self._parse_and_sanitize_rel_path(filename) != (filename,) or not filename.endswith(".md"):
            raise VFSPathViolationError("解封对象必须为单个 Markdown 文件名")
        async with self._lock:
            for ws in (_BACK_WORKSPACE, _MAIN_WORKSPACE):
                path = f"{ws}/Worldbook/{filename}"
                logical, resolved, _, _ = self._validate_and_resolve(AgentRole.ADMIN, path, write=False)
                if logical != resolved or _is_link_or_junction(logical):
                    raise VFSPathViolationError("禁止通过链接发布世界书")
                if ws == _BACK_WORKSPACE and not resolved.is_file():
                    raise FileNotFoundError(path)
                if ws == _MAIN_WORKSPACE and resolved.exists():
                    return False
            await self._write_file_unlocked(AgentRole.ADMIN, f"{_MAIN_WORKSPACE}/Worldbook/{filename}", public_content)
            return True

    async def edit_file(
        self,
        role: AgentRole,
        rel_path: str,
        target: str,
        replacement: str,
        *,
        max_bytes: int = DEFAULT_MAX_READ_BYTES,
    ) -> str:
        """全程原子持锁执行受控文件唯一精确子串替换，消除读-改-写并发竞态与 TOCTOU。"""
        if not target:
            raise ValueError("替换目标文本不能为空")
        async with self._lock:
            # 提前校验写权限，避免只读角色无谓读取后再报写失败
            self._validate_and_resolve(role, rel_path, write=True, allow_dir_target=False)
            current = await self._read_file_unlocked(role, rel_path, max_bytes=max_bytes)
            occurrences = current.count(target)
            if occurrences == 0:
                raise ValueError("未在文件中找到精确匹配的替换目标文本")
            if occurrences > 1:
                raise ValueError(f"替换目标文本匹配到 {occurrences} 处，存在歧义，请提供更精确上下文")
            updated = current.replace(target, replacement, 1)
            return await self._write_file_unlocked(role, rel_path, updated)

    async def delete_file(self, role: AgentRole, rel_path: str) -> bool:
        """原子持锁完成路径校验、受控文件删除与 FTS5 索引记录移除（消除 TOCTOU）。"""
        async with self._lock:
            logical_path, resolved_target, card_parts, _ = self._validate_and_resolve(
                role, rel_path, write=True, allow_dir_target=False
            )
            if _is_link_or_junction(logical_path):
                raise VFSReadOnlyError("禁止删除符号链接或共享技能联接")
            if not resolved_target.exists():
                return False
            if resolved_target.is_dir():
                raise IsADirectoryError(f"目标是目录而非文件: {rel_path}")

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
        async with self._lock:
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
                    if not is_ro:
                        if not is_dir or any(p.lower() == "skills" for p in child_parts):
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
