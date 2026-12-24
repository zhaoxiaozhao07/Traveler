"""Agent Skills 加载器与校验器：严格对齐 agentskills / skills-ref 与 L1/L2/L3 渐进式披露规范。"""

from __future__ import annotations

import html
import json
import logging
import os
import re
import shutil
import sys
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Literal

import yaml

if sys.platform == "win32":
    import _winapi
else:
    _winapi = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)

# skills-ref 规范常量
MAX_SKILL_NAME_LENGTH = 64
MAX_DESCRIPTION_LENGTH = 1024
MAX_COMPATIBILITY_LENGTH = 500
MAX_L2_RESOURCE_ENTRIES = 50

# agentskills 开放标准仅允许的 6 个顶层 Frontmatter 字段
ALLOWED_FRONTMATTER_FIELDS: frozenset[str] = frozenset(
    {
        "name",
        "description",
        "license",
        "allowed-tools",
        "metadata",
        "compatibility",
    }
)

# 合法环境变量名正则（仅大写字母开头，含大写字母/数字/下划线）
ENV_VAR_NAME_RE = re.compile(r"^[A-Z][A-Z0-9_]*$")

# L2 附属资源枚举目录（顺序固定以保证输出稳定）
_L2_RESOURCE_SUBDIRS: tuple[str, ...] = ("scripts", "references", "assets")

# 扫描技能目录时忽略的非技能目录名
_IGNORED_DIR_NAMES: frozenset[str] = frozenset({".git", "node_modules", "__pycache__"})

# 路径非法控制字符校验
_FORBIDDEN_PATH_CHAR_RE = re.compile(r"[\x00-\x1f\x7f\x85\u2028\u2029]")

# 顶层 YAML 键值对行匹配（用于含冒号标量回退容错解析）
_TOP_LEVEL_YAML_KV_RE = re.compile(r"^([A-Za-z0-9_-]+)\s*:\s*(.+?)\s*$")


class SkillParseError(ValueError):
    """SKILL.md Frontmatter 解析失败异常。"""


class SkillPathViolationError(PermissionError):
    """L3 技能脚本或资源路径越权/符号链接逃逸异常。"""


@dataclass(slots=True)
class SkillMeta:
    """已发现技能的结构化元数据模型。"""

    name: str
    description: str
    license: str | None
    compatibility: str | None
    allowed_tools: str | None
    metadata: dict[str, str]
    allowed_env: tuple[str, ...]
    skill_dir: Path
    skill_md_path: Path
    is_shared: bool = False


@dataclass(frozen=True, slots=True)
class SkillValidationIssue:
    """技能目录规范校验发现的单项问题。"""

    level: Literal["error", "warning"]
    message: str


def _is_link_or_junction(path: Path) -> bool:
    """判断路径是否为符号链接或 Windows 目录联接（Junction）。"""
    try:
        if path.is_symlink():
            return True
        is_junction = getattr(path, "is_junction", None)
        if callable(is_junction) and is_junction():
            return True
    except OSError:
        return False
    return False


def _remove_link_or_junction(path: Path) -> None:
    """安全移除符号链接或 Windows 目录联接，绝不删除目标目录内的原始文件。"""
    is_junction = getattr(path, "is_junction", None)
    if callable(is_junction) and is_junction():
        os.rmdir(path)
        return
    try:
        path.unlink()
    except PermissionError:
        # Windows 上部分目录符号链接在旧 API 行为下需通过 rmdir 解除重解析点
        os.rmdir(path)


def _is_within(path: Path, root: Path) -> bool:
    """判断 path 是否等于 root 或位于 root 目录树之内。"""
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _create_directory_link(target_dir: Path, link_path: Path) -> bool:
    """将 target_dir 链接至 link_path；Windows 无符号链接权限时通过 _winapi.CreateJunction 安全降级。"""
    resolved_target = target_dir.resolve()
    try:
        os.symlink(str(resolved_target), str(link_path), target_is_directory=True)
        return True
    except OSError as exc:
        if os.name != "nt" or _winapi is None:
            logger.warning("创建共享技能软链接失败 (%s -> %s): %s", link_path, resolved_target, exc)
            return False

        # Windows 非开发者模式常见 WinError 1314：使用标准库 _winapi.CreateJunction(src_dir, dst_dir)
        # 彻底避免调用 cmd /c mklink /J 带来的命令解析与注入面
        logger.debug(
            "Windows os.symlink 权限不足或失败 (winerror=%s)，改用 _winapi.CreateJunction: %s -> %s",
            getattr(exc, "winerror", None),
            link_path,
            resolved_target,
        )
        try:
            _winapi.CreateJunction(str(resolved_target), str(link_path))
        except OSError as junc_exc:
            logger.warning(
                "Windows Directory Junction 创建降级同样失败 (%s -> %s): %s",
                link_path,
                resolved_target,
                junc_exc,
            )
            return False
        if _is_link_or_junction(link_path):
            return True
        logger.warning("Windows Directory Junction 创建后状态校验未通过: %s -> %s", link_path, resolved_target)
        return False


def find_skill_md(skill_dir: Path) -> Path | None:
    """在技能目录中查找 SKILL.md（优先大写，兼容小写 skill.md）。"""
    for filename in ("SKILL.md", "skill.md"):
        candidate = skill_dir / filename
        if candidate.is_file():
            return candidate
    return None


def sync_shared_symlinks(global_skills_dir: Path, agent_skills_dir: Path) -> list[str]:
    """同步全局共享技能目录到指定 Agent 的 Skills/ 目录，保留同名专属技能并清理失效链接。"""
    global_root = Path(global_skills_dir).resolve()
    agent_root = Path(agent_skills_dir)
    agent_root.mkdir(parents=True, exist_ok=True)

    # 第一步：清理已失效或指向已删除全局技能的悬空符号链接/Junction
    for entry in list(agent_root.iterdir()):
        if not _is_link_or_junction(entry):
            continue
        target_exists = False
        try:
            resolved = entry.resolve(strict=True)
            target_exists = resolved.is_dir()
            # 若链接指向全局目录但全局源目录已被移除或不再是有效目录，也视为失效
            if target_exists and _is_within(resolved, global_root):
                expected_src = global_root / entry.name
                if not expected_src.exists() or not expected_src.is_dir():
                    target_exists = False
        except OSError:
            target_exists = False

        if not target_exists:
            try:
                _remove_link_or_junction(entry)
                logger.info("已清理失效共享技能链接: %s", entry)
            except OSError as exc:
                logger.warning("清理失效共享技能链接失败 (%s): %s", entry, exc)

    if not global_root.exists() or not global_root.is_dir():
        return []

    synced_names: list[str] = []
    for src in sorted(global_root.iterdir(), key=lambda p: p.name):
        if src.name.startswith(".") or src.name in _IGNORED_DIR_NAMES:
            continue
        if not src.is_dir():
            continue

        link_path = agent_root / src.name
        src_resolved = src.resolve()

        # 已存在非链接条目（角色卡专属技能目录或文件）：严格保留不覆盖
        if link_path.exists() and not _is_link_or_junction(link_path):
            logger.info("检测到同名专属技能目录，跳过全局共享软链接覆盖: %s", link_path.name)
            continue

        if _is_link_or_junction(link_path):
            try:
                current_target = link_path.resolve(strict=True)
                if current_target == src_resolved:
                    synced_names.append(src.name)
                    continue
            except OSError:
                pass
            # 目标变化或悬空时先拆除再重建
            try:
                _remove_link_or_junction(link_path)
            except OSError as exc:
                logger.warning("移除旧共享技能链接失败 (%s): %s", link_path, exc)
                continue

        if _create_directory_link(src_resolved, link_path):
            synced_names.append(src.name)

    return synced_names


def _fallback_quote_colon_scalars(yaml_text: str) -> str:
    """对顶层未加引号但正文含冒号的简单标量值做一次安全引号包裹回退。"""
    repaired_lines: list[str] = []
    for line in yaml_text.splitlines():
        if line and not line[0].isspace() and not line.lstrip().startswith("#"):
            match = _TOP_LEVEL_YAML_KV_RE.match(line)
            if match:
                key, value = match.group(1), match.group(2)
                starts_structured = value[0] in ('"', "'", "|", ">", "[", "{")
                if not starts_structured and (": " in value or value.endswith(":")):
                    repaired_lines.append(f"{key}: {json.dumps(value, ensure_ascii=False)}")
                    continue
        repaired_lines.append(line)
    return "\n".join(repaired_lines)


def parse_frontmatter(content: str) -> tuple[dict[str, Any], str]:
    """解析 SKILL.md 的 YAML Frontmatter 与 L2 Markdown 正文，支持含冒号标量回退容错。"""
    text = content.lstrip("\ufeff")
    if not text.startswith("---"):
        raise SkillParseError("SKILL.md 必须以 '---' 开头的 YAML Frontmatter 起始")

    lines = text.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        raise SkillParseError("SKILL.md 首行必须是独立的 '---' 分隔符")

    end_idx: int | None = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end_idx = idx
            break

    if end_idx is None:
        raise SkillParseError("SKILL.md 缺少 YAML Frontmatter 闭合分隔符 '---'")

    yaml_text = "".join(lines[1:end_idx])
    body = "".join(lines[end_idx + 1 :]).strip()

    try:
        parsed = yaml.safe_load(yaml_text)
    except yaml.YAMLError as first_err:
        repaired = _fallback_quote_colon_scalars(yaml_text)
        try:
            parsed = yaml.safe_load(repaired)
        except yaml.YAMLError as second_err:
            raise SkillParseError(f"YAML Frontmatter 解析失败: {second_err}") from first_err

    if not isinstance(parsed, dict):
        raise SkillParseError("YAML Frontmatter 根节点必须是键值映射（mapping）")

    return parsed, body


def parse_allowed_env(raw_value: str) -> tuple[str, ...]:
    """从 metadata.rp_daemon_allowed_env 解析合法环境变量名列表（按逗号/空白分割并保序去重）。"""
    if not raw_value or not isinstance(raw_value, str):
        return ()
    tokens = [tok.strip() for tok in re.split(r"[\s,]+", raw_value.strip()) if tok.strip()]
    valid: list[str] = []
    seen: set[str] = set()
    for token in tokens:
        if ENV_VAR_NAME_RE.match(token) and token not in seen:
            seen.add(token)
            valid.append(token)
    return tuple(valid)


def _coerce_metadata_dict(raw_metadata: Any) -> dict[str, str]:
    """将 metadata 字段安全强转为 dict[str, str]，兼容 PyYAML 隐式数字/布尔类型转换。"""
    if raw_metadata is None:
        return {}
    if not isinstance(raw_metadata, dict):
        raise SkillParseError("字段 'metadata' 必须是键值映射")
    result: dict[str, str] = {}
    for k, v in raw_metadata.items():
        key_str = str(k)
        val_str = "" if v is None else str(v)
        result[key_str] = val_str
    return result


def parse_skill_md(skill_md_path: Path, *, is_shared: bool = False) -> tuple[SkillMeta, str]:
    """读取并解析单个 SKILL.md 文件，返回 (SkillMeta, L2 正文)。"""
    md_path = Path(skill_md_path)
    try:
        content = md_path.read_bytes().decode("utf-8-sig")
    except (OSError, UnicodeDecodeError) as exc:
        raise SkillParseError(f"读取 SKILL.md 失败: {exc}") from exc

    raw_fm, body = parse_frontmatter(content)

    raw_name = raw_fm.get("name")
    if not isinstance(raw_name, str) or not raw_name.strip():
        raise SkillParseError("Frontmatter 缺少必填非空字符串字段 'name'")
    name = unicodedata.normalize("NFKC", raw_name.strip())

    raw_desc = raw_fm.get("description")
    if not isinstance(raw_desc, str) or not raw_desc.strip():
        raise SkillParseError("Frontmatter 缺少必填非空字符串字段 'description'")
    description = raw_desc.strip()

    raw_license = raw_fm.get("license")
    license_val = str(raw_license).strip() if raw_license is not None and str(raw_license).strip() else None

    raw_compat = raw_fm.get("compatibility")
    compat_val = str(raw_compat).strip() if raw_compat is not None and str(raw_compat).strip() else None

    raw_tools = raw_fm.get("allowed-tools")
    if isinstance(raw_tools, list):
        allowed_tools_val: str | None = " ".join(str(x).strip() for x in raw_tools if str(x).strip()) or None
    elif raw_tools is not None and str(raw_tools).strip():
        allowed_tools_val = str(raw_tools).strip()
    else:
        allowed_tools_val = None

    metadata = _coerce_metadata_dict(raw_fm.get("metadata"))
    allowed_env = parse_allowed_env(metadata.get("rp_daemon_allowed_env", ""))

    meta = SkillMeta(
        name=name,
        description=description,
        license=license_val,
        compatibility=compat_val,
        allowed_tools=allowed_tools_val,
        metadata=metadata,
        allowed_env=allowed_env,
        skill_dir=md_path.parent,
        skill_md_path=md_path,
        is_shared=is_shared,
    )
    return meta, body


def validate_skill_dir(skill_dir: Path) -> list[SkillValidationIssue]:
    """严格复刻 skills-ref 校验规则，返回校验问题列表（空列表表示完全合规）。"""
    path = Path(skill_dir)
    issues: list[SkillValidationIssue] = []

    if not path.exists():
        return [SkillValidationIssue("error", f"技能目录不存在: {path.name}")]
    if not path.is_dir():
        return [SkillValidationIssue("error", f"目标不是目录: {path.name}")]

    skill_md = find_skill_md(path)
    if skill_md is None:
        return [SkillValidationIssue("error", "缺少必填文件: SKILL.md")]

    try:
        content = skill_md.read_bytes().decode("utf-8-sig")
        raw_fm, _ = parse_frontmatter(content)
    except (OSError, UnicodeDecodeError, SkillParseError) as exc:
        return [SkillValidationIssue("error", str(exc))]

    # 1. 仅允许 6 个顶层字段
    extra_fields = set(raw_fm.keys()) - ALLOWED_FRONTMATTER_FIELDS
    if extra_fields:
        issues.append(
            SkillValidationIssue(
                "error",
                f"Frontmatter 包含不允许的顶层字段: {', '.join(sorted(map(str, extra_fields)))}。"
                f"仅允许: {', '.join(sorted(ALLOWED_FRONTMATTER_FIELDS))}",
            )
        )

    # 2. 校验 name（NFKC 归一化、长度 1-64、小写、Unicode 字母数字与连字符、与父目录同名）
    if "name" not in raw_fm:
        issues.append(SkillValidationIssue("error", "缺少必填字段: name"))
    else:
        raw_name = raw_fm["name"]
        if not isinstance(raw_name, str) or not raw_name.strip():
            issues.append(SkillValidationIssue("error", "字段 'name' 必须是非空字符串"))
        else:
            norm_name = unicodedata.normalize("NFKC", raw_name.strip())
            if len(norm_name) > MAX_SKILL_NAME_LENGTH:
                issues.append(
                    SkillValidationIssue(
                        "error",
                        f"技能名称 '{norm_name}' 超过 {MAX_SKILL_NAME_LENGTH} 字符上限（当前 {len(norm_name)}）",
                    )
                )
            if norm_name != norm_name.lower():
                issues.append(SkillValidationIssue("error", f"技能名称 '{norm_name}' 必须全为小写"))
            if norm_name.startswith("-") or norm_name.endswith("-"):
                issues.append(SkillValidationIssue("error", "技能名称不能以连字符 '-' 开头或结尾"))
            if "--" in norm_name:
                issues.append(SkillValidationIssue("error", "技能名称不能包含连续连字符 '--'"))
            if not all(ch.isalnum() or ch == "-" for ch in norm_name):
                issues.append(
                    SkillValidationIssue(
                        "error",
                        f"技能名称 '{norm_name}' 包含非法字符，仅允许字母、数字与连字符 '-'",
                    )
                )
            dir_name_norm = unicodedata.normalize("NFKC", path.name)
            if dir_name_norm != norm_name:
                issues.append(
                    SkillValidationIssue(
                        "error",
                        f"父目录名称 '{path.name}'（NFKC: '{dir_name_norm}'）必须与技能名称 '{norm_name}' 一致",
                    )
                )

    # 3. 校验 description（必填 1-1024 非空字符串）
    if "description" not in raw_fm:
        issues.append(SkillValidationIssue("error", "缺少必填字段: description"))
    else:
        raw_desc = raw_fm["description"]
        if not isinstance(raw_desc, str) or not raw_desc.strip():
            issues.append(SkillValidationIssue("error", "字段 'description' 必须是非空字符串"))
        elif len(raw_desc) > MAX_DESCRIPTION_LENGTH:
            issues.append(
                SkillValidationIssue(
                    "error",
                    f"字段 'description' 超过 {MAX_DESCRIPTION_LENGTH} 字符上限（当前 {len(raw_desc)}）",
                )
            )

    # 4. 校验 compatibility（选填字符串，<= 500）
    if "compatibility" in raw_fm and raw_fm["compatibility"] is not None:
        raw_compat = raw_fm["compatibility"]
        if not isinstance(raw_compat, str):
            issues.append(SkillValidationIssue("error", "字段 'compatibility' 必须是字符串"))
        elif len(raw_compat) > MAX_COMPATIBILITY_LENGTH:
            issues.append(
                SkillValidationIssue(
                    "error",
                    f"字段 'compatibility' 超过 {MAX_COMPATIBILITY_LENGTH} 字符上限（当前 {len(raw_compat)}）",
                )
            )

    # 5. 校验 metadata 及 rp_daemon_allowed_env 合法性
    if "metadata" in raw_fm and raw_fm["metadata"] is not None:
        raw_meta = raw_fm["metadata"]
        if not isinstance(raw_meta, dict):
            issues.append(SkillValidationIssue("error", "字段 'metadata' 必须是键值映射"))
        else:
            raw_env = raw_meta.get("rp_daemon_allowed_env")
            if raw_env is not None:
                raw_env_str = str(raw_env).strip()
                if raw_env_str:
                    bad_vars = [
                        tok
                        for tok in re.split(r"[\s,]+", raw_env_str)
                        if tok and not ENV_VAR_NAME_RE.match(tok)
                    ]
                    if bad_vars:
                        issues.append(
                            SkillValidationIssue(
                                "warning",
                                f"metadata.rp_daemon_allowed_env 包含非法环境变量名并将被忽略: {', '.join(bad_vars)}",
                            )
                        )

    return issues


def discover_skills(
    agent_skills_dir: Path,
    global_skills_dir: Path | None = None,
) -> dict[str, SkillMeta]:
    """扫描 Agent 的 Skills/ 目录（兼容 SKILL.md / skill.md），按技能名称稳定排序返回映射并阻断外指逃逸链接。"""
    agent_root = Path(agent_skills_dir)
    if not agent_root.exists() or not agent_root.is_dir():
        return {}

    agent_root_resolved = agent_root.resolve()
    global_root = Path(global_skills_dir).resolve() if global_skills_dir is not None else None
    discovered: dict[str, SkillMeta] = {}

    for child in sorted(agent_root.iterdir(), key=lambda p: p.name):
        if child.name.startswith(".") or child.name in _IGNORED_DIR_NAMES:
            continue
        if not child.is_dir():
            continue

        try:
            child_resolved = child.resolve(strict=True)
        except OSError:
            continue

        is_shared = global_root is not None and _is_within(child_resolved, global_root)
        # 安全校验：非全局共享技能目录的物理路径必须严格落于 agent_skills_dir 内，拒绝恶意外指软链接逃逸
        if not is_shared and not _is_within(child_resolved, agent_root_resolved):
            logger.warning(
                "安全拦截：技能目录 '%s' 真实物理路径 (%s) 越出当前技能根目录 (%s)，已拒绝加载",
                child.name,
                child_resolved,
                agent_root_resolved,
            )
            continue

        skill_md = find_skill_md(child)
        if skill_md is None:
            continue

        try:
            skill_md_resolved = skill_md.resolve(strict=True)
        except OSError:
            continue
        if not _is_within(skill_md_resolved, child_resolved):
            logger.warning(
                "安全拦截：技能 '%s' 的 SKILL.md 符号链接越出技能目录边界，已拒绝加载",
                child.name,
            )
            continue

        try:
            meta, _ = parse_skill_md(skill_md, is_shared=is_shared)
        except SkillParseError as exc:
            logger.error("跳过无效技能目录 '%s': %s", child.name, exc)
            continue

        # 宽容运行时诊断：记录非致命规范告警但不中断技能加载
        issues = validate_skill_dir(child)
        for issue in issues:
            logger.warning("技能 '%s' 规范告警 (%s): %s", meta.name, issue.level, issue.message)

        existing = discovered.get(meta.name)
        if existing is not None:
            # 局部专属技能（is_shared=False）优先覆盖全局共享技能（is_shared=True）
            if existing.is_shared and not meta.is_shared:
                logger.warning("专属技能目录 '%s' 覆盖了同名全局共享技能 '%s'", child.name, meta.name)
                discovered[meta.name] = meta
            else:
                logger.warning("忽略重复技能名称 '%s'（目录 '%s'）", meta.name, child.name)
        else:
            discovered[meta.name] = meta

    # 按技能名严格字典序稳定排序，保护 Prefix Cache 字节确定性
    return {name: discovered[name] for name in sorted(discovered)}


def render_l1_catalog(skills: Sequence[SkillMeta]) -> str:
    """渲染 L1 渐进式披露 <available_skills> XML 索引块；无可用技能时返回空字符串。"""
    if not skills:
        return ""

    ordered = sorted(skills, key=lambda item: item.name)
    lines = ["<available_skills>"]
    for skill in ordered:
        lines.append("  <skill>")
        lines.append(f"    <name>{html.escape(skill.name)}</name>")
        lines.append(f"    <description>{html.escape(skill.description)}</description>")
        lines.append("  </skill>")
    lines.append("</available_skills>")
    return "\n".join(lines)


def _list_l2_resources(skill_dir: Path, max_entries: int = MAX_L2_RESOURCE_ENTRIES) -> list[str]:
    """枚举技能目录下 scripts/、references/、assets/ 的相对文件路径（最多 max_entries 条，不读内容）。"""
    resolved_root = skill_dir.resolve()
    resources: list[str] = []

    for subdir_name in _L2_RESOURCE_SUBDIRS:
        subdir = skill_dir / subdir_name
        if not subdir.exists() or not subdir.is_dir():
            continue
        resolved_subdir = subdir.resolve(strict=False)
        if not _is_within(resolved_subdir, resolved_root):
            continue

        for file_path in sorted(subdir.rglob("*"), key=lambda p: p.as_posix()):
            if not file_path.is_file():
                continue
            resolved_file = file_path.resolve(strict=False)
            if not _is_within(resolved_file, resolved_root):
                continue
            rel_posix = resolved_file.relative_to(resolved_root).as_posix()
            resources.append(rel_posix)
            if len(resources) >= max_entries:
                return resources

    return resources


def load_l2_skill(skill: SkillMeta) -> str:
    """加载 L2 完整技能指令正文并附带可直接传给 read_file 的 Skills/<skill_name>/<rel> 资源清单。"""
    _, body = parse_skill_md(skill.skill_md_path, is_shared=skill.is_shared)
    resources = _list_l2_resources(skill.skill_dir, max_entries=MAX_L2_RESOURCE_ENTRIES)
    skill_dir_name = skill.skill_dir.name or skill.name

    escaped_name = html.escape(skill.name, quote=True)
    parts: list[str] = [f'<skill_content name="{escaped_name}">']
    if body:
        parts.append(body)
    if resources:
        parts.append("<skill_resources>")
        for rel in resources:
            workspace_rel = f"Skills/{skill_dir_name}/{rel}"
            parts.append(html.escape(workspace_rel))
        parts.append("</skill_resources>")
    parts.append("</skill_content>")
    return "\n".join(parts)


def resolve_l3_script(skill: SkillMeta, script_rel_path: str) -> Path:
    """严格解析 L3 脚本路径，确保目标位于 skill.skill_dir/scripts 内且无任何符号链接逃逸。"""
    if not isinstance(script_rel_path, str) or not script_rel_path.strip():
        raise SkillPathViolationError("脚本相对路径不能为空")
    if _FORBIDDEN_PATH_CHAR_RE.search(script_rel_path):
        raise SkillPathViolationError("脚本路径包含非法控制字符")

    raw = script_rel_path.strip()
    if raw.startswith(("/", "\\", "//", "\\\\")):
        raise SkillPathViolationError("脚本路径禁止使用绝对路径或 UNC 路径")
    if PurePosixPath(raw).is_absolute() or PureWindowsPath(raw).is_absolute():
        raise SkillPathViolationError("脚本路径禁止使用绝对路径或驱动器路径")

    segments: list[str] = []
    for seg in raw.replace("\\", "/").split("/"):
        if seg in ("", "."):
            continue
        if seg == "..":
            raise SkillPathViolationError("脚本路径禁止包含 '..' 目录穿越")
        if ":" in seg:
            raise SkillPathViolationError("脚本路径包含非法冒号字符")
        segments.append(seg)

    if not segments:
        raise SkillPathViolationError("脚本相对路径解析为空")

    # 兼容调用方传入 "run.py" 或 "scripts/run.py"
    if segments[0] == "scripts":
        segments = segments[1:]
        if not segments:
            raise SkillPathViolationError("脚本路径不能仅指向 scripts 目录本身")

    skill_root = skill.skill_dir.resolve()
    scripts_dir = skill.skill_dir / "scripts"
    scripts_root = scripts_dir.resolve(strict=False)

    # 先校验 scripts 目录本身未被符号链接劫持到技能目录之外
    if not _is_within(scripts_root, skill_root):
        raise SkillPathViolationError("技能 scripts 目录通过符号链接逃逸出技能根目录")

    # 逐级解析父级与目标自身，阻断任意中间层级的符号链接逃逸
    cursor = scripts_dir
    for seg in segments:
        cursor = cursor / seg
        resolved_step = cursor.resolve(strict=False)
        if not _is_within(resolved_step, scripts_root):
            raise SkillPathViolationError("目标脚本或其父级符号链接逃逸出技能 scripts 目录")

    resolved_script = cursor.resolve(strict=False)
    if not _is_within(resolved_script, scripts_root):
        raise SkillPathViolationError("目标脚本真实物理路径越出技能 scripts 目录")
    if not resolved_script.exists():
        raise FileNotFoundError(f"技能脚本不存在: {script_rel_path}")
    if not resolved_script.is_file():
        raise IsADirectoryError(f"目标路径不是可执行脚本文件: {script_rel_path}")

    return resolved_script


_IMPORT_IGNORED_SEGMENTS: frozenset[str] = frozenset(
    {
        ".git",
        "__pycache__",
        "node_modules",
        "__MACOSX",
        ".DS_Store",
        "Thumbs.db",
        "desktop.ini",
    }
)

# Windows 保留设备名集合，避免导入恶意技能名在 Windows 落盘时触发设备句柄异常
_WINDOWS_RESERVED_SKILL_NAMES: frozenset[str] = frozenset(
    {
        "con",
        "prn",
        "aux",
        "nul",
        *(f"com{i}" for i in range(1, 10)),
        *(f"lpt{i}" for i in range(1, 10)),
    }
)


def _validate_import_skill_dir_name(raw_name: str) -> str:
    """按 validate_skill_dir 同源规则校验技能目录名（支持 Unicode 小写字母/数字/连字符，拒绝大写与下划线）。"""
    norm_name = unicodedata.normalize("NFKC", (raw_name or "").strip())
    if not norm_name:
        raise ValueError("技能文件夹名称不能为空")
    if len(norm_name) > MAX_SKILL_NAME_LENGTH:
        raise ValueError(
            f"技能文件夹名称不合法: {raw_name!r}（超过 {MAX_SKILL_NAME_LENGTH} 字符上限）"
        )
    if norm_name != norm_name.lower():
        raise ValueError(
            f"技能文件夹名称不合法: {raw_name!r}（仅允许小写字母、数字与连字符 '-'，禁止大写字母）"
        )
    if norm_name.startswith("-") or norm_name.endswith("-") or "--" in norm_name:
        raise ValueError(
            f"技能文件夹名称不合法: {raw_name!r}（不能以连字符 '-' 开头/结尾，且不能包含 '--'）"
        )
    if not all(ch.isalnum() or ch == "-" for ch in norm_name):
        raise ValueError(
            f"技能文件夹名称不合法: {raw_name!r}（仅允许 Unicode 小写字母、数字与连字符 '-'，禁止下划线或点号）"
        )
    if norm_name.lower() in _WINDOWS_RESERVED_SKILL_NAMES:
        raise ValueError(f"技能文件夹名称不合法: {raw_name!r}（命中 Windows 保留设备名）")
    return norm_name


def _audit_import_bundle_scripts(
    dir_name: str,
    bundle_files: Sequence[tuple[tuple[str, ...], bytes]],
) -> None:
    """在技能导入落盘前对 scripts/ 下的 .sh 与 .py 脚本执行安全静态检查，高危脚本直接拒绝导入。"""
    # 延迟导入避免与 script_runner 产生模块级循环依赖
    from app.sandbox.script_runner import (
        DangerousCommandError,
        audit_python_script,
        validate_shell_command,
    )
    from app.sandbox.vfs import AgentRole

    for inner_parts, data in bundle_files:
        if len(inner_parts) < 2 or inner_parts[0].lower() != "scripts":
            continue
        rel_display = f"{dir_name}/{'/'.join(inner_parts)}"
        suffix = Path(inner_parts[-1]).suffix.lower()
        if suffix not in (".sh", ".py"):
            continue
        if b"\x00" in data:
            raise ValueError(f"安全拦截：技能脚本 '{rel_display}' 包含非法 NUL 字节，已拒绝导入")
        try:
            script_text = data.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise ValueError(
                f"安全拦截：技能脚本 '{rel_display}' 不是合法 UTF-8 文本，无法通过安全审计，已拒绝导入"
            ) from exc

        try:
            if suffix == ".sh":
                validate_shell_command(script_text, caller_role=AgentRole.MAIN)
            elif suffix == ".py":
                audit_python_script(script_text, caller_role=AgentRole.MAIN)
        except DangerousCommandError as exc:
            raise ValueError(f"安全拦截：技能脚本 '{rel_display}' 未通过静态安全审计（{exc}），已拒绝导入") from exc


def _normalize_import_rel_parts(raw_path: str) -> tuple[str, ...] | None:
    """规范化上传文件的相对路径并阻断路径穿越；若属于系统忽略文件则返回 None。"""
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise SkillPathViolationError("上传文件路径不能为空")
    if _FORBIDDEN_PATH_CHAR_RE.search(raw_path):
        raise SkillPathViolationError(f"上传文件路径包含非法控制字符: {raw_path!r}")

    normalized = raw_path.strip().replace("\\", "/")
    if normalized.startswith("/") or PureWindowsPath(raw_path.strip()).drive:
        raise SkillPathViolationError(f"上传文件路径禁止包含绝对路径或盘符: {raw_path!r}")

    parts: list[str] = []
    for seg in normalized.split("/"):
        if seg in ("", "."):
            continue
        if seg == "..":
            raise SkillPathViolationError(f"上传文件路径禁止包含 '..' 目录穿越: {raw_path!r}")
        if ":" in seg:
            raise SkillPathViolationError(f"上传文件路径包含非法字符 ':': {raw_path!r}")
        if seg in _IMPORT_IGNORED_SEGMENTS:
            return None
        parts.append(seg)

    if not parts:
        return None
    return tuple(parts)


def import_skill_files(
    *,
    target_skills_roots: Sequence[Path],
    uploaded_files: Sequence[tuple[str, bytes]],
    overwrite: bool = False,
) -> list[dict[str, Any]]:
    """将递归上传的 Skill 文件夹（单 Skill 或含多个子 Skill 的目录）安全落盘至一个或多个 Skills 根目录。

    支持：
    - 选中单个 Skill 文件夹（含 SKILL.md 与任意层级子文件夹如 scripts/、references/、assets/）；
    - 选中包含多个 Skill 子目录的汇总文件夹，自动按 SKILL.md 根目录拆包并完整保留各 Skill 子目录树。
    """
    if not target_skills_roots:
        raise ValueError("未指定目标 Skills 目录")
    if not uploaded_files:
        raise ValueError("上传文件列表不能为空")

    cleaned_entries: list[tuple[tuple[str, ...], bytes]] = []
    for rel_path, content in uploaded_files:
        parts = _normalize_import_rel_parts(rel_path)
        if parts is None:
            continue
        cleaned_entries.append((parts, content))

    if not cleaned_entries:
        raise ValueError("所选文件夹中没有可导入的有效文件")

    # 定位全部 SKILL.md 所在父目录作为候选 Skill 根前缀（按层级由浅到深，去除嵌套子 SKILL.md）
    candidate_roots: list[tuple[str, ...]] = []
    for parts, _ in cleaned_entries:
        if parts[-1].lower() == "skill.md":
            candidate_roots.append(parts[:-1])

    if not candidate_roots:
        raise ValueError(
            "所选文件夹中未找到 SKILL.md，请选择合法的 Skill 文件夹（或包含多个 Skill 子文件夹的目录）"
        )

    # 去重并过滤嵌套在另一 Skill 内部的次级 SKILL.md
    unique_roots = sorted(set(candidate_roots), key=lambda p: (len(p), p))
    skill_roots: list[tuple[str, ...]] = []
    for root in unique_roots:
        if any(len(existing) < len(root) and root[: len(existing)] == existing for existing in skill_roots):
            continue
        skill_roots.append(root)

    # 按根前缀归组每个 Skill 的全部文件（保留全部任意深度子文件夹）
    grouped_bundles: list[tuple[str, list[tuple[tuple[str, ...], bytes]]]] = []
    seen_dir_names: set[str] = set()

    for root_prefix in skill_roots:
        bundle_files: list[tuple[tuple[str, ...], bytes]] = []
        skill_md_bytes: bytes | None = None
        for parts, data in cleaned_entries:
            if len(parts) > len(root_prefix) and parts[: len(root_prefix)] == root_prefix:
                inner_parts = parts[len(root_prefix) :]
                # 统一规范根部 SKILL.md 文件名大小写
                if len(inner_parts) == 1 and inner_parts[0].lower() == "skill.md":
                    inner_parts = ("SKILL.md",)
                    skill_md_bytes = data
                bundle_files.append((inner_parts, data))

        if not bundle_files:
            continue

        # 确定落盘目录名：优先使用选中文件夹原名；散文件无外层目录时从 SKILL.md Frontmatter name 提取
        raw_dir_name = root_prefix[-1] if root_prefix else ""
        if not raw_dir_name and skill_md_bytes is not None:
            try:
                frontmatter, _ = parse_frontmatter(skill_md_bytes.decode("utf-8", errors="replace"))
                raw_dir_name = str(frontmatter.get("name") or "").strip()
            except Exception:
                raw_dir_name = ""

        dir_name = _validate_import_skill_dir_name(raw_dir_name)
        if dir_name in seen_dir_names:
            raise ValueError(f"上传文件夹中存在同名技能目录冲突: {dir_name}")

        # 落盘前执行 scripts/ 下 .sh/.py 脚本安全静态检查（不合规立即阻断整包导入）
        _audit_import_bundle_scripts(dir_name, bundle_files)

        seen_dir_names.add(dir_name)
        grouped_bundles.append((dir_name, bundle_files))

    if not grouped_bundles:
        raise ValueError("未能从所选文件夹中解析出可导入的 Skill 包")

    # 预检所有目标根目录是否存在同名冲突（全部检查通过后再统一落盘，保证原子性）
    resolved_roots = [r.resolve() for r in target_skills_roots]
    if not overwrite:
        for root_dir in resolved_roots:
            for dir_name, _ in grouped_bundles:
                dest_dir = root_dir / dir_name
                if dest_dir.exists() or _is_link_or_junction(dest_dir):
                    raise FileExistsError(
                        f"目标位置已存在同名技能「{dir_name}」，如需替换请勾选“覆盖同名技能”后重试"
                    )

    # 落盘写入全部文件与子文件夹
    imported_summary: list[dict[str, Any]] = []
    first_root = resolved_roots[0]

    for root_dir in resolved_roots:
        root_dir.mkdir(parents=True, exist_ok=True)
        for dir_name, bundle_files in grouped_bundles:
            dest_dir = (root_dir / dir_name).resolve(strict=False)
            if not _is_within(dest_dir, root_dir):
                raise SkillPathViolationError(f"目标技能路径越界: {dir_name}")

            if _is_link_or_junction(dest_dir):
                _remove_link_or_junction(dest_dir)
            elif dest_dir.exists():
                shutil.rmtree(dest_dir)

            dest_dir.mkdir(parents=True, exist_ok=True)
            subdirs: set[str] = set()
            for inner_parts, data in bundle_files:
                file_path = dest_dir.joinpath(*inner_parts)
                resolved_file = file_path.resolve(strict=False)
                if not _is_within(resolved_file, dest_dir):
                    raise SkillPathViolationError(f"文件路径越出技能目录: {'/'.join(inner_parts)}")
                file_path.parent.mkdir(parents=True, exist_ok=True)
                if len(inner_parts) > 1:
                    subdirs.add("/".join(inner_parts[:-1]))
                file_path.write_bytes(data)

            # 仅以首个目标目录记录一次汇总（避免 agent='both' 时前端重复计数同一技能名）
            if root_dir == first_root:
                issues = validate_skill_dir(dest_dir)
                parsed_name = dir_name
                try:
                    skill_md = dest_dir / "SKILL.md"
                    if skill_md.is_file():
                        fm, _ = parse_frontmatter(skill_md.read_text(encoding="utf-8", errors="replace"))
                        if isinstance(fm.get("name"), str) and fm["name"].strip():
                            parsed_name = fm["name"].strip()
                except Exception:
                    pass
                imported_summary.append(
                    {
                        "name": parsed_name,
                        "dir_name": dir_name,
                        "file_count": len(bundle_files),
                        "subdirs": sorted(subdirs),
                        "issues": [{"level": i.level, "message": i.message} for i in issues],
                    }
                )

    return imported_summary


def read_skill_detail(
    skills_dir: Path,
    skill_name: str,
    *,
    file_path: str | None = None,
    global_skills_dir: Path | None = None,
    max_bytes: int = 512 * 1024,
) -> dict[str, Any]:
    """读取指定 Skill 的 SKILL.md 原文、目录文件列表与可选附属文本文件内容。"""
    cleaned_name = (skill_name or "").strip()
    if not cleaned_name:
        raise ValueError("技能名称不能为空")

    skills_map = discover_skills(skills_dir, global_skills_dir=global_skills_dir)
    matched: SkillMeta | None = None
    for meta in skills_map.values():
        if meta.name == cleaned_name or meta.skill_dir.name == cleaned_name:
            matched = meta
            break
    if matched is None:
        raise FileNotFoundError(f"未找到技能: {cleaned_name}")

    resolved_skill_dir = matched.skill_dir.resolve()
    skill_md_content = matched.skill_md_path.read_text(encoding="utf-8", errors="replace")

    files: list[dict[str, Any]] = []
    for child in sorted(resolved_skill_dir.rglob("*")):
        if not child.is_file():
            continue
        if any(part in _IGNORED_DIR_NAMES for part in child.relative_to(resolved_skill_dir).parts):
            continue
        resolved_child = child.resolve(strict=False)
        if not _is_within(resolved_child, resolved_skill_dir):
            continue
        rel = resolved_child.relative_to(resolved_skill_dir).as_posix()
        try:
            size = resolved_child.stat().st_size
        except OSError:
            size = 0
        files.append({"path": rel, "size": size})

    selected_file_content: str | None = None
    selected_file_path: str | None = None
    if file_path is not None and file_path.strip():
        norm_rel = file_path.replace("\\", "/").strip().lstrip("/")
        if _FORBIDDEN_PATH_CHAR_RE.search(norm_rel) or ".." in PurePosixPath(norm_rel).parts:
            raise SkillPathViolationError(f"非法的技能相对文件路径: {file_path}")
        candidate = (resolved_skill_dir / norm_rel).resolve(strict=False)
        if not _is_within(candidate, resolved_skill_dir):
            raise SkillPathViolationError(f"文件路径越出技能目录: {file_path}")
        if not candidate.is_file():
            raise FileNotFoundError(f"技能附属文件不存在: {norm_rel}")
        raw = candidate.read_bytes()
        if len(raw) > max_bytes:
            raise ValueError(f"技能文件超过 {max_bytes // 1024}KB 查看上限")
        selected_file_path = norm_rel
        selected_file_content = raw.decode("utf-8", errors="replace")

    issues = validate_skill_dir(resolved_skill_dir)
    return {
        "name": matched.name,
        "dir_name": matched.skill_dir.name,
        "description": matched.description,
        "license": matched.license,
        "compatibility": matched.compatibility,
        "allowed_tools": matched.allowed_tools,
        "allowed_env": list(matched.allowed_env),
        "is_shared": matched.is_shared,
        "skill_md": skill_md_content,
        "files": files,
        "selected_file_path": selected_file_path,
        "selected_file_content": selected_file_content,
        "issues": [{"level": i.level, "message": i.message} for i in issues],
    }


def delete_skill_dir(
    skills_dir: Path,
    skill_name: str,
    *,
    allow_shared_link: bool = False,
) -> str:
    """安全删除指定技能目录（严格禁止路径穿越，且单卡视角禁止误删指向全局技能的软链接）。"""
    cleaned_name = (skill_name or "").strip()
    if not cleaned_name:
        raise ValueError("技能名称不能为空")

    root = Path(skills_dir).resolve()
    if not root.is_dir():
        raise FileNotFoundError(f"技能目录不存在: {cleaned_name}")

    # 先按精确目录名定位，再按 SKILL.md 内 name 字段匹配
    target_entry: Path | None = None
    for entry in sorted(root.iterdir(), key=lambda p: p.name):
        if entry.name.startswith(".") or entry.name in _IGNORED_DIR_NAMES:
            continue
        if entry.name == cleaned_name:
            target_entry = entry
            break

    if target_entry is None:
        for meta in discover_skills(root).values():
            if meta.name == cleaned_name:
                target_entry = root / meta.skill_dir.name
                break

    if target_entry is None or (not target_entry.exists() and not _is_link_or_junction(target_entry)):
        raise FileNotFoundError(f"未找到可删除的技能: {cleaned_name}")

    if _is_link_or_junction(target_entry):
        if not allow_shared_link:
            raise ValueError(
                f"「{cleaned_name}」是全局共享技能的只读链接，请切换到「全局共享 Skills」作用域执行删除"
            )
        _remove_link_or_junction(target_entry)
        return target_entry.name

    resolved_target = target_entry.resolve(strict=False)
    if not _is_within(resolved_target, root) or resolved_target == root:
        raise SkillPathViolationError(f"拒绝删除越界技能目录: {cleaned_name}")

    shutil.rmtree(resolved_target)
    return target_entry.name
