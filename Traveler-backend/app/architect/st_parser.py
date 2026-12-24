"""SillyTavern 角色卡与世界书全字段确定性解析器（PNG V2/V3、JSON V1/V2/V3、独立世界书与 .charx）。

职责：
1. 严格实施上传体积（<=30MB）、Zip 条目数（<=1000）、解压累计字节（<=50MB）与路径穿越防线；
2. 无损解析 PNG tEXt/zTXt/iTXt（ccv3 优先、chara 回退、容错 CRC）、JSON V1/V2/V3 与 .charx 压缩包；
3. 零静默丢弃提取全部标准与扩展字段，收集未知 extra_fields，彻底剥离前端正则/脚本并保留状态字段线索；
4. 对开场白执行去壳留正文的确定性预清洗（保留 raw_text 供前端红绿 Diff）；
5. 将世界书全部有效条目 1:1 零损耗预转写为带标准 YAML Frontmatter 的 BackAgentWorkSpace/Worldbook/*.md。
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import struct
import tempfile
import zipfile
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

from app.db.models import new_uuid7

# 上传与安全防线硬上限
MAX_ST_UPLOAD_BYTES = 30 * 1024 * 1024
MAX_CHARX_ENTRIES = 1000
MAX_CHARX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
MAX_PNG_TEXT_DECOMPRESSED_BYTES = 50 * 1024 * 1024
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

# Windows 保留设备名集合（用于安全生成世界书文件名 slug）
_WINDOWS_RESERVED_NAMES: frozenset[str] = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)

# 常见标准 HTML 布局/行内标签集合（不作为 regex_scripts 的自定义装饰包装标签）
_STANDARD_HTML_TAGS: frozenset[str] = frozenset(
    {
        "html",
        "head",
        "body",
        "div",
        "span",
        "p",
        "br",
        "hr",
        "style",
        "script",
        "details",
        "summary",
        "table",
        "thead",
        "tbody",
        "tr",
        "td",
        "th",
        "img",
        "a",
        "b",
        "i",
        "u",
        "s",
        "em",
        "strong",
        "small",
        "sub",
        "sup",
        "code",
        "pre",
        "blockquote",
        "ul",
        "ol",
        "li",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "section",
        "article",
        "header",
        "footer",
        "main",
        "nav",
        "aside",
        "svg",
        "path",
        "canvas",
        "iframe",
        "button",
        "input",
        "label",
        "form",
        "font",
        "center",
    }
)

# 已知角色卡顶层 / data / extensions 字段集合，用于兜底捕获未知自定义 extra_fields
_KNOWN_TOP_FIELDS: frozenset[str] = frozenset(
    {
        "spec",
        "spec_version",
        "data",
        "name",
        "nickname",
        "description",
        "personality",
        "scenario",
        "system_prompt",
        "post_history_instructions",
        "creator_notes",
        "creatorcomment",
        "creator_notes_multilingual",
        "mes_example",
        "creator",
        "character_version",
        "tags",
        "source",
        "create_date",
        "creation_date",
        "modification_date",
        "first_mes",
        "alternate_greetings",
        "group_only_greetings",
        "character_book",
        "extensions",
        "assets",
        "avatar",
        "chat",
        "fav",
        "talkativeness",
        "entries",
        "regex_scripts",
    }
)

_KNOWN_DATA_FIELDS: frozenset[str] = frozenset(
    {
        "name",
        "nickname",
        "description",
        "personality",
        "scenario",
        "system_prompt",
        "post_history_instructions",
        "creator_notes",
        "creatorcomment",
        "creator_notes_multilingual",
        "mes_example",
        "creator",
        "character_version",
        "tags",
        "source",
        "create_date",
        "creation_date",
        "modification_date",
        "first_mes",
        "alternate_greetings",
        "group_only_greetings",
        "character_book",
        "extensions",
        "assets",
    }
)

_KNOWN_EXT_FIELDS: frozenset[str] = frozenset(
    {
        "world",
        "depth_prompt",
        "talkativeness",
        "fav",
        "regex_scripts",
        "tavern_helper",
        "TavernHelper",
        "chub",
    }
)

# 正则模式预编译
_EMBEDDED_URI_RE = re.compile(r"^embed+ed://(.+)$", re.IGNORECASE)
_STYLE_BLOCK_RE = re.compile(r"<style\b[^>]*>[\s\S]*?</style>", re.IGNORECASE)
_SCRIPT_BLOCK_RE = re.compile(r"<script\b[^>]*>[\s\S]*?</script>", re.IGNORECASE)
_HTML_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
_DETAILS_BLOCK_RE = re.compile(r"<details\b[^>]*>[\s\S]*?</details>", re.IGNORECASE)
_HTML_TAG_STRIP_RE = re.compile(r"<[^>]+>")
_INVALID_SLUG_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_WHITESPACE_RE = re.compile(r"\s+")
_WRAPPER_TAG_FIND_RE = re.compile(r"<\\?/?([A-Za-z][A-Za-z0-9_-]{1,31})\b")
_ST_VAR_CLUE_RE = re.compile(
    r"\{\{(?:get|set|add|inc|dec)(?:global)?var::([^}:]+)\}\}",
    re.IGNORECASE,
)
_MVU_KEY_CLUE_RE = re.compile(
    r"(?:stat_data|variables|_\.set|_\.get)\s*[\.\(\[]\s*['\"]([A-Za-z0-9_\u4e00-\u9fff-]{1,32})['\"]"
)
_STATUS_LABEL_CLUE_RE = re.compile(
    r"(好感度?|亲密度?|信任度?|警惕度?|爱意值?|心情|情绪|状态|体力|生命值?|精力|理智|SAN值?|时间|日期|地点|位置|场景|天气|金钱|金币|货币|服装|穿着|衣着|随身物品|物品栏|背包|装备|关系|进度|任务|目标|秘密|压力值?)"
)
_STATUS_DIV_HINT_RE = re.compile(
    r"(status|stat[-_]|hud|panel|info[-_]?box|card[-_]?bar|progress|gauge|meter|好感|状态栏|地点|时间|心情|体力|衣着|服装|物品|关系|属性)",
    re.IGNORECASE,
)
_TRAILING_CODE_FENCE_RE = re.compile(
    r"(?:\n|^)\s*```([A-Za-z0-9_-]*)\n([\s\S]*?)\n```\s*$"
)
_STATUS_CODE_LANGS: frozenset[str] = frozenset(
    {"status", "stats", "state", "hud", "html", "css", "json", "yaml", "yml", "xml", "ini", "toml"}
)
_GARBAGE_TITLE_HINT_RE = re.compile(
    r"(状态栏|前端|美化|样式|css|html|脚本|变量更新|变量脚本|初始化变量|变量列表|mvu|regex|渲染|界面|ui样式|panel|hud)",
    re.IGNORECASE,
)
_MVU_CODE_HINT_RE = re.compile(
    r"(_\.set\s*\(|updateVariables|stat_data|setvar::|getvar::|<UpdateVariable>|\[InitVar\]|z\.object\s*\(|registerMacroLike|format_message_variable::|<status_current_variables\b)",
    re.IGNORECASE,
)
_MVU_SPEC_TITLE_RE = re.compile(
    r"(\[initvar\]|\[mvu_update\]|变量初始化|变量更新规则|变量规则|变量定义|initvar|mvu_update)",
    re.IGNORECASE,
)
_MVU_FORMAT_MACRO_RE = re.compile(
    r"(\{\{\s*format_message_variable::|<status_current_variables\b|</status_current_variables>)",
    re.IGNORECASE,
)
_GREETING_PLACEHOLDER_RE = re.compile(
    r"(?:\{\{\s*(?:user|char)\s*\}\}|<\s*(?:user|char)\s*>)",
    re.IGNORECASE,
)
_USER_PLACEHOLDER_RE = re.compile(
    r"(?:\{\{\s*user\s*\}\}|<\s*user\s*>)",
    re.IGNORECASE,
)
_SELF_CLOSING_STATUS_TAGS: frozenset[str] = frozenset(
    {
        "status",
        "stats",
        "stat",
        "hud",
        "statusblock",
        "statusbar",
        "statusplaceholder",
        "statusplaceholderimpl",
        "updatevariable",
        "analysis",
    }
)
_EJS_TAG_RE = re.compile(r"<%[_=-]?[\s\S]*?[-_]?%>")
_GETWI_CALL_RE = re.compile(
    r"""(?:getwi|getWorldInfo|activateWorldInfo|triggerWorldInfo)\s*\(\s*(?:[^,)]+,\s*)?['"]([^'"]+)['"]""",
    re.IGNORECASE,
)
_EVENT_CONTROLLER_TITLE_RE = re.compile(
    r"(事件控制|剧情控制|结局控制|分支控制|条件触发|触发控制|event[_ -]?controller)",
    re.IGNORECASE,
)
_TH_SCHEMA_CODE_HINT_RE = re.compile(
    r"(z\.object\s*\(|registerMvuSchema|Schema\s*=|initVar|stat_data|variables)",
    re.IGNORECASE,
)


class STParseError(ValueError):
    """酒馆角色卡或世界书解析失败、格式不合法或触发安全防线时抛出。"""


@dataclass
class ParsedWorldbookDraft:
    """单条已完成 1:1 零损耗预转写的世界书草稿文件。"""

    slug: str
    rel_path: str
    title: str
    keywords: list[str]
    secondary_keywords: list[str]
    constant: bool
    content_markdown: str
    raw_content: str
    char_count: int
    order: int | None = None
    position: Any = None
    depth: int | None = None
    role: Any = None
    source_id: Any = None


@dataclass
class ParsedSTCard:
    """酒馆角色卡 / 独立世界书确定性解析结果汇总。"""

    card_name: str
    source_format: str  # 'png' | 'json' | 'charx'
    card_spec: str  # 'v3' | 'v2' | 'v1' | 'worldbook_only'
    raw_source: dict[str, Any] = field(default_factory=dict)
    greetings: list[dict[str, Any]] = field(default_factory=list)
    selected_greeting: str | None = None
    avatar_temp_path: str | None = None
    worldbook_drafts: list[ParsedWorldbookDraft] = field(default_factory=list)
    blueprint: dict[str, Any] = field(default_factory=dict)


def _detect_image_mime(data: bytes) -> str | None:
    """基于二进制文件魔数识别受支持的图片格式（PNG/JPEG/WEBP/GIF）。"""
    if data.startswith(_PNG_SIGNATURE):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    return None


def _mime_to_ext(mime_type: str) -> str:
    """将标准图片 MIME 映射为安全文件扩展名。"""
    return {
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/webp": ".webp",
        "image/gif": ".gif",
    }.get(mime_type.lower(), ".png")


def _atomic_write_temp_avatar(temp_dir: Path, image_bytes: bytes, mime_type: str) -> str:
    """将提取的候选头像原子写入受控临时目录，返回绝对文件路径字符串。"""
    temp_dir.mkdir(parents=True, exist_ok=True)
    ext = _mime_to_ext(mime_type)
    target = (temp_dir / f"avatar_{new_uuid7()}{ext}").resolve()
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=str(temp_dir),
            prefix=".avatar_",
            suffix=".tmp",
            delete=False,
        ) as fp:
            tmp_path = Path(fp.name)
            fp.write(image_bytes)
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
    return str(target)


def _decompress_zlib_limited(raw_compressed: bytes, max_bytes: int) -> bytes:
    """带解压体积硬上限的 zlib 解压，防止压缩炸弹消耗内存。"""
    decomp = zlib.decompressobj()
    buf = bytearray()
    chunk_size = 65536
    view = memoryview(raw_compressed)
    offset = 0
    while offset < len(view):
        piece = decomp.decompress(view[offset : offset + chunk_size], max_bytes - len(buf) + 1)
        buf.extend(piece)
        if len(buf) > max_bytes:
            raise STParseError(f"压缩元数据解压后超过安全上限（{max_bytes} 字节）")
        offset += chunk_size
        if decomp.eof:
            break
    tail = decomp.flush(max_bytes - len(buf) + 1)
    buf.extend(tail)
    if len(buf) > max_bytes:
        raise STParseError(f"压缩元数据解压后超过安全上限（{max_bytes} 字节）")
    return bytes(buf)


def _decode_card_json_payload(raw_text: str) -> dict[str, Any]:
    """兼容裸 JSON（{ 开头）与 Base64 编码的 SillyTavern 角色卡文本载荷解码。"""
    stripped = (raw_text or "").strip().lstrip("\ufeff")
    if not stripped:
        raise STParseError("角色卡元数据块内容为空")

    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise STParseError(f"角色卡裸 JSON 解析失败: {exc}") from exc
        if not isinstance(parsed, dict):
            raise STParseError("角色卡 JSON 顶层必须是对象")
        return parsed

    # 清理空白字符并自动补齐 Base64 padding
    compact = re.sub(r"\s+", "", stripped)
    pad_len = (-len(compact)) % 4
    padded = compact + ("=" * pad_len)

    decoded_bytes: bytes | None = None
    for decoder in (base64.b64decode, base64.urlsafe_b64decode):
        try:
            decoded_bytes = decoder(padded.encode("ascii"))
            break
        except Exception:
            continue

    if decoded_bytes is None:
        raise STParseError("无法将角色卡元数据块按 Base64 或 JSON 解码")

    decoded_str: str | None = None
    for encoding in ("utf-8-sig", "utf-8", "latin-1"):
        try:
            decoded_str = decoded_bytes.decode(encoding)
            break
        except UnicodeDecodeError:
            continue

    if not decoded_str:
        raise STParseError("角色卡元数据块文本解码失败")

    try:
        parsed = json.loads(decoded_str)
    except json.JSONDecodeError as exc:
        raise STParseError(f"角色卡 Base64 解码后的 JSON 格式无效: {exc}") from exc
    if not isinstance(parsed, dict):
        raise STParseError("角色卡 JSON 顶层必须是对象")
    return parsed


def _parse_png_chunks(raw_bytes: bytes) -> dict[str, str]:
    """手写 PNG chunk 解析器：完整支持 tEXt / zTXt / iTXt，容错不因 CRC 损坏拒读。"""
    if len(raw_bytes) < 8 or raw_bytes[:8] != _PNG_SIGNATURE:
        raise STParseError("不是合法的 PNG 文件（文件头魔数不匹配）")

    text_map: dict[str, str] = {}
    pos = 8
    total = len(raw_bytes)

    while pos + 8 <= total:
        length, chunk_type_bytes = struct.unpack(">I4s", raw_bytes[pos : pos + 8])
        pos += 8
        data_end = pos + length
        if data_end > total:
            # 容错：尾部截断时结束循环，保留已成功解析的块
            break
        chunk_data = raw_bytes[pos:data_end]
        # 跳过 4 字节 CRC（不强制校检 CRC，兼容社区工具修改后的非标准 PNG 卡）
        pos = data_end + 4

        try:
            chunk_type = chunk_type_bytes.decode("ascii")
        except UnicodeDecodeError:
            continue

        if chunk_type == "tEXt":
            nul = chunk_data.find(b"\x00")
            if nul <= 0:
                continue
            keyword = chunk_data[:nul].decode("latin-1", errors="ignore").strip().lower()
            val_bytes = chunk_data[nul + 1 :]
            try:
                val_text = val_bytes.decode("utf-8")
            except UnicodeDecodeError:
                val_text = val_bytes.decode("latin-1", errors="replace")
            if keyword:
                text_map[keyword] = val_text

        elif chunk_type == "zTXt":
            nul = chunk_data.find(b"\x00")
            if nul <= 0 or nul + 2 > len(chunk_data):
                continue
            keyword = chunk_data[:nul].decode("latin-1", errors="ignore").strip().lower()
            comp_method = chunk_data[nul + 1]
            if comp_method != 0:
                continue
            compressed = chunk_data[nul + 2 :]
            try:
                decompressed = _decompress_zlib_limited(compressed, MAX_PNG_TEXT_DECOMPRESSED_BYTES)
            except STParseError:
                raise
            except zlib.error:
                continue
            try:
                val_text = decompressed.decode("utf-8")
            except UnicodeDecodeError:
                val_text = decompressed.decode("latin-1", errors="replace")
            if keyword:
                text_map[keyword] = val_text

        elif chunk_type == "iTXt":
            nul1 = chunk_data.find(b"\x00")
            if nul1 <= 0 or nul1 + 3 > len(chunk_data):
                continue
            keyword = chunk_data[:nul1].decode("latin-1", errors="ignore").strip().lower()
            comp_flag = chunk_data[nul1 + 1]
            comp_method = chunk_data[nul1 + 2]
            rest = chunk_data[nul1 + 3 :]
            nul2 = rest.find(b"\x00")
            if nul2 < 0:
                continue
            rest = rest[nul2 + 1 :]
            nul3 = rest.find(b"\x00")
            if nul3 < 0:
                continue
            text_payload = rest[nul3 + 1 :]
            if comp_flag == 1:
                if comp_method != 0:
                    continue
                try:
                    text_payload = _decompress_zlib_limited(
                        text_payload, MAX_PNG_TEXT_DECOMPRESSED_BYTES
                    )
                except STParseError:
                    raise
                except zlib.error:
                    continue
            try:
                val_text = text_payload.decode("utf-8")
            except UnicodeDecodeError:
                val_text = text_payload.decode("latin-1", errors="replace")
            if keyword:
                text_map[keyword] = val_text

        elif chunk_type == "IEND":
            break

    return text_map


def _validate_zip_member_path(name: str) -> str:
    """严格校验 Zip 内部条目相对路径，阻断目录穿越、绝对路径与控制字符。"""
    if not name or "\x00" in name or any(ord(ch) < 32 for ch in name):
        raise STParseError(f".charx 包含非法控制字符路径: {name!r}")
    normalized = name.replace("\\", "/")
    if normalized.startswith("/") or ":" in normalized.split("/", 1)[0]:
        raise STParseError(f".charx 检测到绝对路径或驱动器路径逃逸: {name!r}")
    parts = [seg for seg in normalized.split("/") if seg not in ("", ".")]
    for seg in parts:
        if seg == "..":
            raise STParseError(f".charx 检测到目录穿越路径（..）: {name!r}")
    return "/".join(parts)


def _read_zip_member_limited(
    zf: zipfile.ZipFile,
    info: zipfile.ZipInfo,
    remaining_budget: int,
) -> bytes:
    """流式读取单个 Zip 条目并强制执行累计解压字节上限，真实防御伪造头部的 Zip Bomb。"""
    if info.file_size > remaining_budget:
        raise STParseError(
            f".charx 解压体积超过 {MAX_CHARX_UNCOMPRESSED_BYTES // (1024 * 1024)}MB 安全上限"
        )
    buf = bytearray()
    with zf.open(info, "r") as stream:
        while True:
            chunk = stream.read(65536)
            if not chunk:
                break
            buf.extend(chunk)
            if len(buf) > remaining_budget:
                raise STParseError(
                    f".charx 检测到疑似 Zip Bomb：实际解压累计字节超过 {MAX_CHARX_UNCOMPRESSED_BYTES // (1024 * 1024)}MB 安全上限"
                )
    return bytes(buf)


def _parse_charx_archive(
    raw_bytes: bytes,
    temp_dir: Path,
) -> tuple[dict[str, Any], str | None, dict[str, Any]]:
    """安全流式读取 .charx 压缩包，返回 (card_dict, avatar_temp_path, embedded_assets_summary)。"""
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw_bytes), "r")
    except zipfile.BadZipFile as exc:
        raise STParseError("上传的 .charx 文件不是合法的 Zip 压缩包") from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_CHARX_ENTRIES:
            raise STParseError(
                f".charx 条目数 ({len(infos)}) 超过安全上限 ({MAX_CHARX_ENTRIES})"
            )

        # 第一遍：校验所有条目路径合法性与声明总大小
        validated_entries: list[tuple[str, zipfile.ZipInfo]] = []
        declared_total = 0
        for info in infos:
            norm_path = _validate_zip_member_path(info.filename)
            if info.is_dir():
                continue
            declared_total += max(0, int(info.file_size))
            if declared_total > MAX_CHARX_UNCOMPRESSED_BYTES:
                raise STParseError(
                    f".charx 声明解压总大小超过 {MAX_CHARX_UNCOMPRESSED_BYTES // (1024 * 1024)}MB 安全上限"
                )
            validated_entries.append((norm_path, info))

        path_to_info: dict[str, zipfile.ZipInfo] = {}
        lower_path_map: dict[str, str] = {}
        for norm_path, info in validated_entries:
            path_to_info[norm_path] = info
            lower_path_map[norm_path.lower()] = norm_path

        # 定位 card.json（优先顶层 card.json，回退最浅层 */card.json）
        card_json_path: str | None = None
        if "card.json" in lower_path_map:
            card_json_path = lower_path_map["card.json"]
        else:
            candidates = [
                p for p in path_to_info if p.lower().endswith("/card.json")
            ]
            if candidates:
                candidates.sort(key=lambda p: (p.count("/"), len(p)))
                card_json_path = candidates[0]

        if card_json_path is None:
            raise STParseError(".charx 压缩包内未找到 card.json")

        total_read_bytes = 0

        def _safe_read(member_path: str) -> bytes:
            nonlocal total_read_bytes
            remaining = MAX_CHARX_UNCOMPRESSED_BYTES - total_read_bytes
            if remaining <= 0:
                raise STParseError(
                    f".charx 实际解压累计字节超过 {MAX_CHARX_UNCOMPRESSED_BYTES // (1024 * 1024)}MB 安全上限"
                )
            data = _read_zip_member_limited(zf, path_to_info[member_path], remaining)
            total_read_bytes += len(data)
            return data

        card_raw_bytes = _safe_read(card_json_path)
        try:
            card_dict = json.loads(card_raw_bytes.decode("utf-8-sig"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise STParseError(f".charx 中的 card.json 解析失败: {exc}") from exc
        if not isinstance(card_dict, dict):
            raise STParseError(".charx 中的 card.json 顶层必须是 JSON 对象")

        # 校验其余文件的流式解压安全性并提取主头像
        # 如果 card.json 位于子目录，记下前缀以便相对路径回退匹配
        prefix_dir = card_json_path.rsplit("/", 1)[0] if "/" in card_json_path else ""

        def _resolve_zip_uri(uri: str) -> str | None:
            cleaned = (uri or "").strip()
            if not cleaned:
                return None
            m = _EMBEDDED_URI_RE.match(cleaned)
            rel = m.group(1).strip() if m else cleaned
            rel = rel.replace("\\", "/").lstrip("/")
            if not rel:
                return None
            try:
                norm_rel = _validate_zip_member_path(rel)
            except STParseError:
                return None
            if norm_rel in path_to_info:
                return norm_rel
            if norm_rel.lower() in lower_path_map:
                return lower_path_map[norm_rel.lower()]
            if prefix_dir:
                joined = f"{prefix_dir}/{norm_rel}"
                if joined in path_to_info:
                    return joined
                if joined.lower() in lower_path_map:
                    return lower_path_map[joined.lower()]
            return None

        # 解析 card.data.assets 或顶层 assets
        data_obj = card_dict.get("data") if isinstance(card_dict.get("data"), dict) else card_dict
        raw_assets = data_obj.get("assets") if isinstance(data_obj, dict) else None
        assets_list: list[dict[str, Any]] = (
            [a for a in raw_assets if isinstance(a, dict)]
            if isinstance(raw_assets, list)
            else []
        )

        # 按优先级选择主头像：type=="icon" && name=="main" -> 首个 type=="icon" -> 包内首个图片
        main_icon_member: str | None = None
        fallback_icon_member: str | None = None
        by_type: dict[str, int] = {}
        asset_summaries: list[dict[str, Any]] = []

        for asset in assets_list:
            atype = str(asset.get("type") or "unknown").strip().lower()
            aname = str(asset.get("name") or "").strip()
            auri = str(asset.get("uri") or "").strip()
            aext = str(asset.get("ext") or "").strip().lower()
            by_type[atype] = by_type.get(atype, 0) + 1
            resolved_member = _resolve_zip_uri(auri) if auri else None
            if len(asset_summaries) < 60:
                asset_summaries.append(
                    {
                        "type": atype,
                        "name": aname,
                        "ext": aext,
                        "uri": auri[:160],
                        "resolved_in_zip": resolved_member,
                    }
                )
            if atype == "icon" and resolved_member is not None:
                if aname.lower() == "main" and main_icon_member is None:
                    main_icon_member = resolved_member
                elif fallback_icon_member is None:
                    fallback_icon_member = resolved_member

        chosen_icon_member = main_icon_member or fallback_icon_member
        avatar_temp_path: str | None = None
        if chosen_icon_member is not None:
            icon_bytes = _safe_read(chosen_icon_member)
            icon_mime = _detect_image_mime(icon_bytes)
            if icon_mime is not None:
                avatar_temp_path = _atomic_write_temp_avatar(temp_dir, icon_bytes, icon_mime)

        # 对包内其余非已读文件执行安全体积探测，防止恶意伪造压缩头隐藏炸弹
        already_read = {card_json_path}
        if chosen_icon_member is not None:
            already_read.add(chosen_icon_member)
        for member_path, info in validated_entries:
            if member_path in already_read:
                continue
            # 仅当疑似高压缩比（compress_size > 0 且 file_size/compress_size > 20 或 file_size == 0）时做流式验证
            if info.compress_size > 0 and (
                info.file_size == 0 or (info.file_size / max(1, info.compress_size)) > 20
            ):
                _safe_read(member_path)

        other_zip_files = [p for p in path_to_info if p != card_json_path]
        embedded_summary: dict[str, Any] = {
            "total_declared_assets": len(assets_list),
            "total_zip_files": len(other_zip_files),
            "by_type": by_type,
            "avatar_extracted_from": chosen_icon_member,
            "assets_preview": asset_summaries,
        }
        return card_dict, avatar_temp_path, embedded_summary


def _stringify_preview(value: Any, max_len: int = 240) -> tuple[str, int, str]:
    """计算任意自定义扩展字段的类型、长度与截断预览。"""
    if isinstance(value, str):
        text = value.strip()
        return "string", len(value), text[:max_len]
    if isinstance(value, bool):
        return "boolean", 1, str(value).lower()
    if isinstance(value, (int, float)):
        return "number", len(str(value)), str(value)
    if isinstance(value, list):
        serialized = json.dumps(value, ensure_ascii=False)
        return "array", len(value), serialized[:max_len]
    if isinstance(value, dict):
        serialized = json.dumps(value, ensure_ascii=False)
        return "object", len(value), serialized[:max_len]
    text = str(value)
    return type(value).__name__, len(text), text[:max_len]


def _is_non_empty_value(value: Any) -> bool:
    """判断未知自定义字段是否包含有效非空内容。"""
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, (list, dict)):
        return len(value) > 0
    return True


def _extract_clues_from_text(text: str) -> list[str]:
    """从正则模板、前端状态栏 HTML 或脚本中提取潜在状态字段名称线索。"""
    clues: list[str] = []
    seen: set[str] = set()

    def _add(item: str) -> None:
        cleaned = item.strip()
        if cleaned and cleaned not in seen and len(clues) < 40:
            seen.add(cleaned)
            clues.append(cleaned)

    for m in _ST_VAR_CLUE_RE.findall(text):
        _add(m)
    for m in _MVU_KEY_CLUE_RE.findall(text):
        _add(m)
    for m in _STATUS_LABEL_CLUE_RE.findall(text):
        _add(m)
    return clues


def _extract_html_visible_text(raw: str, *, max_len: int = 600) -> str:
    """从被剥离的 HTML/正则替换模板中提取可读纯文本摘要（彻底去除样式、脚本与标签）。"""
    if not raw or not raw.strip():
        return ""
    cleaned = _STYLE_BLOCK_RE.sub(" ", raw)
    cleaned = _SCRIPT_BLOCK_RE.sub(" ", cleaned)
    cleaned = _HTML_COMMENT_RE.sub(" ", cleaned)
    cleaned = _HTML_TAG_STRIP_RE.sub(" ", cleaned)
    cleaned = cleaned.replace("```", " ")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > max_len:
        return cleaned[:max_len].rstrip() + "..."
    return cleaned


def _extract_wrapper_tags_from_regex(find_regex: str) -> list[str]:
    """从 regex_scripts 的 findRegex 中识别装饰性成对包装标签名（如 custom）。"""
    tags: list[str] = []
    seen: set[str] = set()
    for raw_tag in _WRAPPER_TAG_FIND_RE.findall(find_regex or ""):
        lowered = raw_tag.lower()
        if lowered in _STANDARD_HTML_TAGS or lowered in seen:
            continue
        seen.add(lowered)
        tags.append(raw_tag)
    return tags


def _strip_status_divs(text: str) -> tuple[str, int]:
    """支持嵌套层级的 <div> 扫描器：精准剥离纯 HTML 状态栏面板，绝不误删整篇叙事正文。"""
    removed = 0
    result_parts: list[str] = []
    pos = 0
    n = len(text)
    lower_text = text.lower()

    while pos < n:
        start = lower_text.find("<div", pos)
        if start == -1:
            result_parts.append(text[pos:])
            break
        # 确保是 <div 标签边界而非 <divider>
        after_tag = start + 4
        if after_tag < n and lower_text[after_tag] not in (" ", "\t", "\n", "\r", ">", "/"):
            result_parts.append(text[pos:after_tag])
            pos = after_tag
            continue

        open_end = text.find(">", start)
        if open_end == -1:
            result_parts.append(text[pos:])
            break

        # 寻找匹配的闭合 </div>
        depth = 1
        scan = open_end + 1
        close_end = -1
        while scan < n and depth > 0:
            next_open = lower_text.find("<div", scan)
            next_close = lower_text.find("</div>", scan)
            if next_close == -1:
                break
            if next_open != -1 and next_open < next_close:
                chk = next_open + 4
                if chk < n and lower_text[chk] in (" ", "\t", "\n", "\r", ">", "/"):
                    depth += 1
                scan = next_open + 4
            else:
                depth -= 1
                if depth == 0:
                    close_end = next_close + 6
                    break
                scan = next_close + 6

        if close_end == -1:
            result_parts.append(text[pos:])
            break

        result_parts.append(text[pos:start])
        block = text[start:close_end]
        open_tag = text[start : open_end + 1]
        inner = text[open_end + 1 : close_end - 6]
        plain_inner = _HTML_TAG_STRIP_RE.sub("", inner).strip()

        has_status_hint = bool(_STATUS_DIV_HINT_RE.search(open_tag) or _STATUS_DIV_HINT_RE.search(block))
        has_inline_style = "style=" in open_tag.lower() or "class=" in open_tag.lower()
        has_embedded_markup = any(
            tok in inner.lower() for tok in ("<style", "<script", "<table", "<div", "<progress", "<svg")
        )
        # 若该 <div> 具备明显状态栏/装饰面板特征且不是超长纯叙事小说主体，则整块剥离
        is_status_panel = (
            (has_status_hint and (has_inline_style or has_embedded_markup or len(plain_inner) <= 600))
            or (has_inline_style and has_embedded_markup and len(plain_inner) <= 300)
            or (not plain_inner)
        )
        if is_status_panel:
            removed += 1
        else:
            # 若 <div> 内包着实质叙事正文，则仅剥离外层 <div> 壳保留正文
            if has_inline_style and len(plain_inner) > 0:
                result_parts.append(inner)
                removed += 1
            else:
                result_parts.append(block)
        pos = close_end

    return "".join(result_parts), removed


def clean_greeting_text(
    raw_text: str,
    wrapper_tags: list[str] | None = None,
    player_name: str | None = None,
) -> tuple[str, bool, list[str]]:
    """对单条开场白执行去壳留正文的确定性预清洗，剥离美化外壳与旧状态栏并保留叙事正文。"""
    original = raw_text or ""
    if not original.strip():
        return "", False, []

    text = original.replace("\r\n", "\n").replace("\r", "\n")
    notes: list[str] = []

    # 1. 剥离 <style> 与 <script> 块
    new_text, style_cnt = _STYLE_BLOCK_RE.subn("", text)
    if style_cnt:
        notes.append(f"剥离 {style_cnt} 处 <style> 样式块")
        text = new_text
    new_text, script_cnt = _SCRIPT_BLOCK_RE.subn("", text)
    if script_cnt:
        notes.append(f"剥离 {script_cnt} 处 <script> 脚本块")
        text = new_text

    # 2. 对 regex_scripts 匹配的自定义装饰包装标签（如 <custom>...</custom>）执行“去壳留正文”，并清理自闭合状态占位标签
    candidate_tags: list[str] = []
    seen_tags: set[str] = set()
    for tag in (
        *(wrapper_tags or ()),
        "custom",
        "content",
        "story",
        "narrative",
        "main",
        *_SELF_CLOSING_STATUS_TAGS,
    ):
        cleaned_tag = re.sub(r"[^A-Za-z0-9_-]", "", str(tag or ""))
        lowered = cleaned_tag.lower()
        if cleaned_tag and lowered not in _STANDARD_HTML_TAGS and lowered not in seen_tags:
            seen_tags.add(lowered)
            candidate_tags.append(cleaned_tag)

    wrapper_lower_set = {str(t).strip().lower() for t in (wrapper_tags or ()) if str(t).strip()}

    for tag in candidate_tags:
        tag_lower = tag.lower()
        # 2a. 先剥离自闭合占位符标签（如 <StatusPlaceHolderImpl/>）
        if tag_lower in wrapper_lower_set or tag_lower in _SELF_CLOSING_STATUS_TAGS:
            self_closing_re = re.compile(
                rf"<{re.escape(tag)}\b[^>]*/\s*>",
                re.IGNORECASE,
            )
            sc_cleaned, sc_count = self_closing_re.subn("", text)
            if sc_count:
                notes.append(f"剥离 {sc_count} 处 <{tag}/> 状态占位标签")
                text = sc_cleaned

        # 2b. 处理成对包装标签 <Tag>...</Tag>
        pair_re = re.compile(
            rf"<{re.escape(tag)}\b[^>]*>([\s\S]*?)</{re.escape(tag)}\s*>",
            re.IGNORECASE,
        )
        if not pair_re.search(text):
            continue

        def _unwrap_match(match: re.Match[str], tag_name: str = tag) -> str:
            inner = match.group(1)
            inner_plain = _HTML_TAG_STRIP_RE.sub("", inner).strip()
            # 仅当标签名本身是状态栏类且内部短小状态键值时整块剔除；否则保留内部正文
            if tag_name.lower() in _SELF_CLOSING_STATUS_TAGS:
                return ""
            if not inner_plain:
                return ""
            return inner.strip()

        unwrapped, count = pair_re.subn(_unwrap_match, text)
        if count:
            if tag_lower in _SELF_CLOSING_STATUS_TAGS:
                notes.append(f"剥离 {count} 处 <{tag}> 状态栏块")
            else:
                notes.append(f"去除 {count} 处 <{tag}> 装饰外层标签并保留正文")
            text = unwrapped

    # 3. 剥离 <details> 状态折叠栏
    def _replace_details(match: re.Match[str]) -> str:
        blk = match.group(0)
        plain = _HTML_TAG_STRIP_RE.sub("", blk).strip()
        if _STATUS_DIV_HINT_RE.search(blk) or len(plain) <= 1000:
            return ""
        return blk

    new_text = _DETAILS_BLOCK_RE.sub(_replace_details, text)
    if new_text != text:
        notes.append("剥离 <details> 状态折叠栏")
        text = new_text

    # 4. 剥离 HTML 注释
    new_text, comment_cnt = _HTML_COMMENT_RE.subn("", text)
    if comment_cnt:
        notes.append(f"清理 {comment_cnt} 处 HTML 注释")
        text = new_text

    # 5. 剥离纯 HTML 状态栏 <div> 面板（支持嵌套 div，保护长篇叙事正文）
    new_text, div_cnt = _strip_status_divs(text)
    if div_cnt:
        notes.append(f"剥离/去壳 {div_cnt} 处 HTML 状态栏或装饰容器")
        text = new_text

    # 6. 循环剥离末尾 Markdown 状态栏代码块
    code_fence_removed = 0
    while True:
        m_fence = _TRAILING_CODE_FENCE_RE.search(text)
        if not m_fence:
            break
        lang = (m_fence.group(1) or "").strip().lower()
        body = m_fence.group(2) or ""
        if lang in _STATUS_CODE_LANGS or _STATUS_LABEL_CLUE_RE.search(body):
            text = text[: m_fence.start()].rstrip()
            code_fence_removed += 1
        else:
            break
    if code_fence_removed:
        notes.append(f"剥离 {code_fence_removed} 处末尾 Markdown 状态栏代码块")

    # 7. 规范化多余空行
    text = re.sub(r"\n{3,}", "\n\n", text).strip()

    # 8. 安全兜底：防止过度剥离导致原本有正文的开场白被清空
    if not text:
        fallback_plain = _STYLE_BLOCK_RE.sub("", original)
        fallback_plain = _SCRIPT_BLOCK_RE.sub("", fallback_plain)
        fallback_plain = _HTML_TAG_STRIP_RE.sub("", fallback_plain).strip()
        if fallback_plain:
            text = re.sub(r"\n{3,}", "\n\n", fallback_plain)
            notes.append("触发正文保护回退，已保留纯文本叙事内容")

    cleaned_player = (player_name or "").strip()
    if cleaned_player:
        replaced, rep_cnt = _USER_PLACEHOLDER_RE.subn(cleaned_player, text)
        if rep_cnt:
            text = replaced
            notes.append(f"已将 {rep_cnt} 处 {{{{user}}}}/<user> 占位符替换为「{cleaned_player}」")

    was_cleaned = text != original.replace("\r\n", "\n").replace("\r", "\n").strip()
    placeholder_hits = _GREETING_PLACEHOLDER_RE.findall(text)
    if placeholder_hits:
        notes.append(f"含 {len(placeholder_hits)} 处 {{user}}/{{char}} 或 <user>/<char> 占位符（须在阶段 2 统一净化）")
    return text, was_cleaned, notes


def _clean_keyword_list(raw: Any) -> list[str]:
    """清洗世界书关键词列表：兼容字符串/数组，过滤空白项与无意义引号占位符。"""
    items: list[str] = []
    if isinstance(raw, str):
        items = [part for part in raw.split(",")]
    elif isinstance(raw, list):
        items = [str(x) for x in raw if x is not None]
    else:
        return []

    cleaned: list[str] = []
    seen: set[str] = set()
    for item in items:
        s = item.strip()
        # 剔除无意义字面量占位符如 "", '', """" 或纯引号
        if not s or set(s) <= {'"', "'", "`"}:
            continue
        # 去除成对包裹的冗余引号后若为空同样丢弃
        unquoted = s.strip("\"'").strip()
        if not unquoted:
            continue
        if s not in seen:
            seen.add(s)
            cleaned.append(s)
    return cleaned


def _slugify_entry_name(title: str, fallback_index: int, used_lower: set[str]) -> str:
    """生成安全、可读、100% 唯一的世界书文件名 slug（过滤 Windows 非法字符与保留设备名）。"""
    base = _INVALID_SLUG_CHARS_RE.sub("_", (title or "").strip())
    base = _WHITESPACE_RE.sub("_", base)
    base = re.sub(r"_+", "_", base).strip("._ ")
    if not base:
        base = f"entry_{fallback_index}"
    if len(base) > 60:
        base = base[:60].rstrip("._ ") or f"entry_{fallback_index}"

    stem_upper = base.split(".", 1)[0].upper()
    if stem_upper in _WINDOWS_RESERVED_NAMES:
        base = f"{base}_entry"

    candidate = base
    suffix = 2
    while candidate.lower() in used_lower:
        candidate = f"{base}_{suffix}"
        suffix += 1
    used_lower.add(candidate.lower())
    return candidate


def _extract_event_controller_info(title: str, content: str) -> dict[str, Any] | None:
    """识别含动态剧情/世界书条件触发逻辑的脚本条目（如 EJS getwi 事件控制器），避免关键结局条件被静默丢弃。"""
    raw = (content or "").strip()
    if not raw:
        return None

    referenced: list[str] = []
    seen_ref: set[str] = set()
    for m in _GETWI_CALL_RE.findall(raw):
        cleaned = m.strip()
        if cleaned and cleaned not in seen_ref:
            seen_ref.add(cleaned)
            referenced.append(cleaned)

    has_ejs = bool(_EJS_TAG_RE.search(raw))
    has_if_branch = bool(re.search(r"\bif\s*\(", raw))
    title_is_controller = bool(_EVENT_CONTROLLER_TITLE_RE.search(title or ""))

    if referenced or (title_is_controller and (has_ejs or has_if_branch)):
        return {
            "referenced_entries": referenced,
            "logic_text": raw[:30000],
        }
    return None


def _extract_mvu_state_spec_info(title: str, content: str) -> dict[str, Any] | None:
    """识别承载原卡变量初值或自然语言更新规则的 MVU 规格条目（如 [initvar] / [mvu_update]变量更新规则）。

    此类条目不应留在活跃世界书目录中（避免被 FTS5 误召回或误解封污染 MainAgent），
    但必须完整保留其文本供构建师精准转写为 State/schema.json 与 State/current.json。
    """
    raw = (content or "").strip()
    if not raw:
        return None
    if not _MVU_SPEC_TITLE_RE.search(title or ""):
        return None
    # 若本身包含大量脚本/输出格式代码（如 <UpdateVariable> / _.set / z.object），仍归入脚本垃圾而非纯规格文本
    if re.search(r"(_\.set\s*\(|<UpdateVariable>|z\.object\s*\(|registerMacroLike)", raw, re.IGNORECASE):
        return None
    if _MVU_FORMAT_MACRO_RE.search(raw):
        return None
    return {
        "name": title,
        "char_count": len(raw),
        "content": raw[:30000],
    }


def _is_frontend_or_mvu_garbage_entry(title: str, content: str) -> tuple[bool, str]:
    """精准识别纯前端 HTML/CSS/JS 状态栏美化脚本或纯 MVU 变量脚本世界书条目。"""
    raw = (content or "").strip()
    if not raw:
        return False, ""

    title_has_hint = bool(_GARBAGE_TITLE_HINT_RE.search(title or ""))
    has_style_or_script = bool(
        _STYLE_BLOCK_RE.search(raw) or _SCRIPT_BLOCK_RE.search(raw)
    )
    has_mvu_code = bool(_MVU_CODE_HINT_RE.search(raw))

    # 0. 纯 ST 变量渲染宏模板条目（如仅含 <status_current_variables>{{format_message_variable::stat_data}}</status_current_variables>）
    if _MVU_FORMAT_MACRO_RE.search(raw):
        plain_wo_macros = _MVU_FORMAT_MACRO_RE.sub("", raw)
        plain_wo_macros = _HTML_TAG_STRIP_RE.sub("", plain_wo_macros)
        plain_wo_macros = re.sub(r"[\s\-_:=`{}<>]+", "", plain_wo_macros)
        if len(plain_wo_macros) < 40 or title_has_hint:
            return True, "MVU/酒馆变量列表渲染宏模板条目"

    # 1. 包含 <style> / <script> 且去除标签与样式脚本后实质自然语言正文极少
    if has_style_or_script:
        stripped = _STYLE_BLOCK_RE.sub("", raw)
        stripped = _SCRIPT_BLOCK_RE.sub("", stripped)
        stripped = _HTML_TAG_STRIP_RE.sub("", stripped).strip()
        if len(stripped) < 120 or len(stripped) < len(raw) * 0.2:
            return True, "纯前端 HTML/CSS/JS 美化或状态栏渲染条目"
        if title_has_hint and len(stripped) < len(raw) * 0.45:
            return True, "前端状态栏/界面样式渲染条目"

    # 2. 标题明确指向前端/状态栏/样式且正文充斥 HTML/CSS 代码
    if title_has_hint:
        html_tag_count = len(_HTML_TAG_STRIP_RE.findall(raw))
        if html_tag_count >= 6:
            plain = _HTML_TAG_STRIP_RE.sub("", raw).strip()
            if len(plain) < len(raw) * 0.45:
                return True, "HTML 状态栏/前端美化条目"

    # 3. 纯 MVU 变量初始化或脚本更新条目
    if has_mvu_code:
        if title_has_hint:
            return True, "MVU/酒馆变量脚本条目"
        code_hits = len(_MVU_CODE_HINT_RE.findall(raw))
        if code_hits >= 2 and ("```" in raw or "{" in raw):
            return True, "MVU/酒馆变量脚本条目"

    return False, ""


def _render_worldbook_markdown(
    *,
    title: str,
    keywords: list[str],
    secondary_keywords: list[str],
    constant: bool,
    order: int | None,
    position: Any,
    depth: int | None,
    role: Any,
    source_id: Any,
    body_content: str,
) -> str:
    """将单条世界书 1:1 渲染为带标准 YAML Frontmatter 的 Markdown 文本（正文零截断）。"""
    fm: dict[str, Any] = {
        "title": title,
        "keywords": keywords,
    }
    if secondary_keywords:
        fm["secondary_keywords"] = secondary_keywords
    fm["constant"] = bool(constant)
    if order is not None:
        fm["order"] = order
    if position is not None and str(position).strip() != "":
        fm["position"] = position
    if depth is not None:
        fm["depth"] = depth
    if role is not None and str(role).strip() != "":
        fm["role"] = role
    if source_id is not None and str(source_id).strip() != "":
        fm["source_id"] = source_id

    fm_yaml = yaml.safe_dump(
        fm,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
    ).strip()
    # 100% 保留原始正文内容不做任何截断或缩水
    return f"---\n{fm_yaml}\n---\n\n{body_content}"


def _extract_worldbook_entries(raw_book: Any) -> list[dict[str, Any]]:
    """兼容 character_book.entries 或独立世界书顶层 entries（list 或 dict）统一抽取为列表。"""
    if not isinstance(raw_book, dict):
        return []
    entries = raw_book.get("entries")
    if isinstance(entries, list):
        return [e for e in entries if isinstance(e, dict)]
    if isinstance(entries, dict):
        # 按数字键或原插入顺序排序
        def _sort_key(kv: tuple[Any, Any]) -> tuple[int, str]:
            k = str(kv[0])
            return (0, f"{int(k):010d}") if k.isdigit() else (1, k)

        ordered = sorted(entries.items(), key=_sort_key)
        return [v for _, v in ordered if isinstance(v, dict)]
    return []


def _parse_normalized_card_dict(
    card_dict: dict[str, Any],
    *,
    source_format: str,
    avatar_temp_path: str | None,
    embedded_assets: dict[str, Any] | None = None,
    filename: str = "",
    player_name: str | None = None,
) -> ParsedSTCard:
    """将已解码的角色卡或独立世界书 JSON 字典完整解析为 ParsedSTCard。"""
    # 判定规格形态（v3 / v2 / v1 / worldbook_only）
    spec_raw = str(card_dict.get("spec") or "").strip().lower()
    spec_ver = str(card_dict.get("spec_version") or "").strip()
    has_data_dict = isinstance(card_dict.get("data"), dict)

    is_worldbook_only = (
        isinstance(card_dict.get("entries"), (dict, list))
        and not has_data_dict
        and not any(
            isinstance(card_dict.get(k), str) and str(card_dict.get(k)).strip()
            for k in ("description", "first_mes", "personality")
        )
    )

    if is_worldbook_only:
        card_spec = "worldbook_only"
        data: dict[str, Any] = {}
        character_book: dict[str, Any] = card_dict
    elif spec_raw == "chara_card_v3" or spec_ver.startswith("3"):
        card_spec = "v3"
        data = card_dict["data"] if has_data_dict else card_dict
        character_book = (
            data.get("character_book")
            if isinstance(data.get("character_book"), dict)
            else (
                card_dict.get("character_book")
                if isinstance(card_dict.get("character_book"), dict)
                else {}
            )
        )
    elif spec_raw == "chara_card_v2" or has_data_dict:
        card_spec = "v2"
        data = card_dict["data"] if has_data_dict else card_dict
        character_book = (
            data.get("character_book")
            if isinstance(data.get("character_book"), dict)
            else (
                card_dict.get("character_book")
                if isinstance(card_dict.get("character_book"), dict)
                else {}
            )
        )
    else:
        card_spec = "v1"
        data = card_dict
        character_book = (
            card_dict.get("character_book")
            if isinstance(card_dict.get("character_book"), dict)
            else {}
        )

    def _get_field(key: str, *aliases: str, default: Any = "") -> Any:
        for k in (key, *aliases):
            if k in data and data[k] is not None:
                return data[k]
            if k in card_dict and card_dict[k] is not None:
                return card_dict[k]
        return default

    def _get_str(key: str, *aliases: str) -> str:
        val = _get_field(key, *aliases, default="")
        return val if isinstance(val, str) else (str(val) if val not in (None, "") else "")

    # 1. 全量提取标准与 V3 字段
    stem_fallback = Path(filename).stem if filename else "未命名角色卡"
    name = _get_str("name").strip() or (
        str(character_book.get("name") or "").strip() if is_worldbook_only else ""
    ) or stem_fallback
    nickname = _get_str("nickname").strip()
    description = _get_str("description")
    personality = _get_str("personality")
    scenario = _get_str("scenario")
    system_prompt = _get_str("system_prompt")
    post_history_instructions = _get_str("post_history_instructions")
    creator_notes = _get_str("creator_notes", "creatorcomment")
    raw_cn_multi = _get_field("creator_notes_multilingual", default={})
    creator_notes_multilingual = raw_cn_multi if isinstance(raw_cn_multi, dict) else {}
    mes_example = _get_str("mes_example")
    creator = _get_str("creator").strip()
    character_version = _get_str("character_version").strip()
    raw_tags = _get_field("tags", default=[])
    tags = [str(t).strip() for t in raw_tags if t is not None and str(t).strip()] if isinstance(raw_tags, list) else []
    raw_source_urls = _get_field("source", default=[])
    if isinstance(raw_source_urls, str) and raw_source_urls.strip():
        source_urls = [raw_source_urls.strip()]
    elif isinstance(raw_source_urls, list):
        source_urls = [str(s).strip() for s in raw_source_urls if s is not None and str(s).strip()]
    else:
        source_urls = []
    create_date = _get_field("create_date", default=None)
    creation_date = _get_field("creation_date", default=None)
    modification_date = _get_field("modification_date", default=None)
    first_mes = _get_str("first_mes")
    raw_alt_greetings = _get_field("alternate_greetings", default=[])
    alternate_greetings = (
        [str(g) for g in raw_alt_greetings if isinstance(g, str) and g.strip()]
        if isinstance(raw_alt_greetings, list)
        else []
    )
    raw_group_greetings = _get_field("group_only_greetings", default=[])
    group_only_greetings = (
        [str(g) for g in raw_group_greetings if isinstance(g, str) and g.strip()]
        if isinstance(raw_group_greetings, list)
        else []
    )

    # 2. 提取 extensions 全量信息与剥离项摘要
    raw_extensions = data.get("extensions") if isinstance(data.get("extensions"), dict) else {}
    if not raw_extensions and isinstance(card_dict.get("extensions"), dict):
        raw_extensions = card_dict["extensions"]

    ext_world = raw_extensions.get("world") if isinstance(raw_extensions.get("world"), str) else ""
    raw_depth_prompt = raw_extensions.get("depth_prompt")
    depth_prompt: dict[str, Any] = {}
    if isinstance(raw_depth_prompt, dict):
        dp_text = str(raw_depth_prompt.get("prompt") or "")
        if dp_text.strip():
            depth_prompt = {
                "prompt": dp_text,
                "depth": raw_depth_prompt.get("depth", 4),
                "role": raw_depth_prompt.get("role", "system"),
            }
    talkativeness = _get_field("talkativeness", default=raw_extensions.get("talkativeness"))
    fav = _get_field("fav", default=raw_extensions.get("fav"))

    stripped_artifacts: list[dict[str, Any]] = []
    detected_wrapper_tags: list[str] = []
    state_clues_all: list[str] = []

    def _merge_clues(clues: list[str]) -> None:
        for c in clues:
            if c not in state_clues_all and len(state_clues_all) < 60:
                state_clues_all.append(c)

    # 2.1 剥离并提取 extensions.regex_scripts 线索
    raw_regex_scripts = raw_extensions.get("regex_scripts")
    if not isinstance(raw_regex_scripts, list) and isinstance(card_dict.get("regex_scripts"), list):
        raw_regex_scripts = card_dict["regex_scripts"]
    if isinstance(raw_regex_scripts, list):
        for idx, script in enumerate(raw_regex_scripts):
            if not isinstance(script, dict):
                continue
            script_name = str(script.get("scriptName") or f"regex_script_{idx + 1}").strip()
            find_regex = str(script.get("findRegex") or "")
            replace_string = str(script.get("replaceString") or "")
            placement = script.get("placement")
            disabled = bool(script.get("disabled", False))
            wrappers = _extract_wrapper_tags_from_regex(find_regex)
            for wt in wrappers:
                if wt not in detected_wrapper_tags:
                    detected_wrapper_tags.append(wt)
            clues = _extract_clues_from_text(find_regex + "\n" + replace_string)
            _merge_clues(clues)
            visible_summary = _extract_html_visible_text(replace_string, max_len=3000)
            stripped_artifacts.append(
                {
                    "kind": "regex_script",
                    "name": script_name,
                    "find_regex": find_regex[:1200],
                    "placement": placement,
                    "disabled": disabled,
                    "wrapper_tags": wrappers,
                    "state_field_clues": clues,
                    "visible_text_summary": visible_summary,
                    "char_count": len(find_regex) + len(replace_string),
                    "reason": "前端正则美化/界面渲染脚本，已剥离并提取潜在状态与文案线索",
                }
            )

    # 2.2 剥离并提取 extensions.tavern_helper 线索（同步提取脚本内的 Zod/MVU 变量结构定义片段）
    raw_th = raw_extensions.get("tavern_helper") or raw_extensions.get("TavernHelper")
    if isinstance(raw_th, dict):
        th_scripts_raw = raw_th.get("scripts")
        th_script_names: list[str] = []
        th_schema_snippets: list[dict[str, str]] = []
        if isinstance(th_scripts_raw, list):
            for item in th_scripts_raw:
                if isinstance(item, dict):
                    sname = str(item.get("name") or item.get("id") or "未命名脚本").strip()
                    th_script_names.append(sname)
                    scontent = str(item.get("content") or "").strip()
                    if scontent:
                        _merge_clues(_extract_clues_from_text(scontent))
                        non_import_lines = [
                            ln
                            for ln in scontent.splitlines()
                            if ln.strip() and not ln.strip().startswith("import ")
                        ]
                        if non_import_lines and _TH_SCHEMA_CODE_HINT_RE.search(scontent):
                            compact_snippet = "\n".join(non_import_lines).strip()[:15000]
                            if compact_snippet:
                                th_schema_snippets.append({"name": sname, "snippet": compact_snippet})
                elif isinstance(item, list) and item:
                    th_script_names.append(str(item[0]))
                elif isinstance(item, str):
                    th_script_names.append(item[:80])
        elif isinstance(th_scripts_raw, dict):
            th_script_names = [str(k) for k in th_scripts_raw.keys()]

        th_vars_raw = raw_th.get("variables")
        th_var_summary: list[dict[str, Any]] = []
        if isinstance(th_vars_raw, dict):
            for vk, vv in list(th_vars_raw.items())[:50]:
                vtype, vlen, vprev = _stringify_preview(vv, max_len=120)
                th_var_summary.append(
                    {"key": str(vk), "type": vtype, "length": vlen, "preview": vprev}
                )
                _merge_clues([str(vk)])
        elif isinstance(th_vars_raw, list):
            for item in th_vars_raw[:50]:
                if isinstance(item, dict) and item.get("name"):
                    _merge_clues([str(item["name"])])
                    th_var_summary.append(
                        {"key": str(item["name"]), "preview": str(item.get("value", ""))[:120]}
                    )

        stripped_artifacts.append(
            {
                "kind": "tavern_helper",
                "name": "tavern_helper",
                "scripts": th_script_names,
                "variables": th_var_summary,
                "schema_snippets": th_schema_snippets,
                "char_count": len(json.dumps(raw_th, ensure_ascii=False)),
                "reason": "酒馆助手扩展脚本已剥离，已保留脚本名称、变量结构定义与初始变量线索",
            }
        )

    # 2.3 未知自定义扩展字段兜底收集（零静默丢弃）
    extra_fields: list[dict[str, Any]] = []

    def _collect_extra(mapping: dict[str, Any], known_keys: frozenset[str], prefix: str) -> None:
        for k, v in mapping.items():
            if k in known_keys or not _is_non_empty_value(v):
                continue
            vtype, vlen, preview = _stringify_preview(v)
            extra_fields.append(
                {
                    "path": f"{prefix}.{k}" if prefix else str(k),
                    "value_type": vtype,
                    "length": vlen,
                    "preview": preview,
                }
            )

    if not is_worldbook_only:
        _collect_extra(card_dict, _KNOWN_TOP_FIELDS, "root")
        if has_data_dict and isinstance(card_dict.get("data"), dict):
            _collect_extra(card_dict["data"], _KNOWN_DATA_FIELDS, "data")
        if isinstance(raw_extensions, dict):
            _collect_extra(raw_extensions, _KNOWN_EXT_FIELDS, "extensions")

    # 3. 开场白确定性预清洗（保留 raw_text 供前端红绿 Diff 对比）
    greetings: list[dict[str, Any]] = []
    idx_counter = 0

    def _append_greeting(label: str, raw_g: str) -> None:
        nonlocal idx_counter
        cleaned_g, was_cleaned, strip_notes = clean_greeting_text(
            raw_g, wrapper_tags=detected_wrapper_tags, player_name=player_name,
        )
        greetings.append(
            {
                "index": idx_counter,
                "label": label,
                "raw_text": raw_g,
                "cleaned_text": cleaned_g,
                "was_cleaned": was_cleaned,
                "strip_notes": strip_notes,
            }
        )
        idx_counter += 1

    if first_mes.strip():
        _append_greeting("主开场白", first_mes)
    for i, alt in enumerate(alternate_greetings, start=1):
        _append_greeting(f"备用开场白 #{i}", alt)
    for i, grp in enumerate(group_only_greetings, start=1):
        _append_greeting(f"群聊开场白 #{i}", grp)

    selected_greeting: str | None = greetings[0]["cleaned_text"] if greetings else None

    # 4. 世界书 1:1 零损耗预转写（同步捕获 EJS 剧情事件控制器并关联条件解锁的禁用词条）
    raw_entries = _extract_worldbook_entries(character_book)
    worldbook_drafts: list[ParsedWorldbookDraft] = []
    disabled_worldbook_entries: list[dict[str, Any]] = []
    constant_entries_summary: list[dict[str, Any]] = []
    event_controllers: list[dict[str, Any]] = []
    mvu_state_specs: list[dict[str, Any]] = []
    used_slugs_lower: set[str] = set()

    for idx, entry in enumerate(raw_entries, start=1):
        entry_ext = entry.get("extensions") if isinstance(entry.get("extensions"), dict) else {}
        source_id = entry.get("id") if entry.get("id") is not None else entry.get("uid")

        # enabled / disable 兼容解析
        if "enabled" in entry and entry["enabled"] is not None:
            is_enabled = bool(entry["enabled"])
        elif "disable" in entry and entry["disable"] is not None:
            is_enabled = not bool(entry["disable"])
        else:
            is_enabled = True

        keys = _clean_keyword_list(entry.get("keys") if "keys" in entry else entry.get("key"))
        secondary_keys = _clean_keyword_list(
            entry.get("secondary_keys")
            if "secondary_keys" in entry
            else entry.get("keysecondary")
        )
        # 若主关键词为空而次关键词非空，合并至 keywords 以保证 FTS5 召回
        effective_keywords = keys if keys else list(secondary_keys)

        raw_title = (
            str(entry.get("comment") or "").strip()
            or str(entry.get("name") or "").strip()
            or str(entry.get("title") or "").strip()
        )
        title = raw_title or (effective_keywords[0] if effective_keywords else f"世界书条目_{idx}")

        raw_content = str(entry.get("content") or "")
        is_constant = bool(entry.get("constant", False))

        raw_order = (
            entry.get("insertion_order")
            if entry.get("insertion_order") is not None
            else entry.get("order")
        )
        order_val: int | None = None
        if isinstance(raw_order, (int, float)) and not isinstance(raw_order, bool):
            order_val = int(raw_order)

        position_val = entry.get("position")
        if position_val is None and "position" in entry_ext:
            position_val = entry_ext.get("position")

        raw_depth = entry_ext.get("depth") if "depth" in entry_ext else entry.get("depth")
        depth_val: int | None = (
            int(raw_depth)
            if isinstance(raw_depth, (int, float)) and not isinstance(raw_depth, bool)
            else None
        )

        role_val = entry_ext.get("role") if "role" in entry_ext else entry.get("role")

        # 禁用条目：不写入活跃草稿，完整保留正文摘要（供阶段 1/2 判断其为废稿还是事件控制器动态解锁结局）
        if not is_enabled:
            disabled_worldbook_entries.append(
                {
                    "title": title,
                    "keywords": effective_keywords,
                    "constant": is_constant,
                    "char_count": len(raw_content),
                    "preview": raw_content.strip()[:160],
                    "content": raw_content.strip()[:20000],
                    "referenced_by_controller": False,
                    "source_id": source_id,
                }
            )
            continue

        # 识别动态剧情/结局事件控制器（如 EJS 条件 getwi 脚本）：剥离裸脚本防污染演员，但完整保留触发逻辑供转写进导演规则
        controller_info = _extract_event_controller_info(title, raw_content)
        is_garbage, garbage_reason = _is_frontend_or_mvu_garbage_entry(title, raw_content)
        if controller_info is not None and (is_garbage or bool(_EJS_TAG_RE.search(raw_content))):
            clues = _extract_clues_from_text(raw_content)
            _merge_clues(clues)
            ctrl_record = {
                "name": title,
                "source_id": source_id,
                "char_count": len(raw_content),
                "referenced_entries": controller_info["referenced_entries"],
                "state_field_clues": clues,
                "logic_text": controller_info["logic_text"],
            }
            event_controllers.append(ctrl_record)
            stripped_artifacts.append(
                {
                    "kind": "worldbook_script",
                    "name": title,
                    "source_id": source_id,
                    "char_count": len(raw_content),
                    "state_field_clues": clues,
                    "is_event_controller": True,
                    "referenced_entries": controller_info["referenced_entries"],
                    "logic_text": controller_info["logic_text"],
                    "reason": "EJS/MVU 剧情事件控制器脚本（已剥离裸代码并完整保留条件触发逻辑供转写为导演规则）",
                }
            )
            continue

        # 纯前端美化脚本或 MVU 变量脚本世界书条目：剥离并提取状态线索
        if is_garbage:
            clues = _extract_clues_from_text(raw_content)
            _merge_clues(clues)
            stripped_artifacts.append(
                {
                    "kind": "worldbook_script",
                    "name": title,
                    "source_id": source_id,
                    "char_count": len(raw_content),
                    "state_field_clues": clues,
                    "reason": garbage_reason,
                }
            )
            continue

        # MVU 状态初始化与自然语言更新规则条目（如 [initvar] / [mvu_update]变量更新规则）：
        # 剥离出活跃世界书防止被 FTS5 误召回或误解封，同时完整保留原文供构建师转写 State/
        mvu_spec = _extract_mvu_state_spec_info(title, raw_content)
        if mvu_spec is not None:
            clues = _extract_clues_from_text(raw_content)
            _merge_clues(clues)
            mvu_spec["source_id"] = source_id
            mvu_spec["state_field_clues"] = clues
            mvu_state_specs.append(mvu_spec)
            stripped_artifacts.append(
                {
                    "kind": "worldbook_mvu_spec",
                    "name": title,
                    "source_id": source_id,
                    "char_count": len(raw_content),
                    "state_field_clues": clues,
                    "reason": "MVU 变量初值/更新规则条目（已从世界书隔离并无损转交 State 规格区）",
                }
            )
            continue

        slug = _slugify_entry_name(title, idx, used_slugs_lower)
        rel_path = f"BackAgentWorkSpace/Worldbook/{slug}.md"
        markdown_content = _render_worldbook_markdown(
            title=title,
            keywords=effective_keywords,
            secondary_keywords=secondary_keys if keys else [],
            constant=is_constant,
            order=order_val,
            position=position_val,
            depth=depth_val,
            role=role_val,
            source_id=source_id,
            body_content=raw_content,
        )
        draft_item = ParsedWorldbookDraft(
            slug=slug,
            rel_path=rel_path,
            title=title,
            keywords=effective_keywords,
            secondary_keywords=secondary_keys if keys else [],
            constant=is_constant,
            content_markdown=markdown_content,
            raw_content=raw_content,
            char_count=len(raw_content),
            order=order_val,
            position=position_val,
            depth=depth_val,
            role=role_val,
            source_id=source_id,
        )
        worldbook_drafts.append(draft_item)
        if is_constant:
            _merge_clues(_extract_clues_from_text(title + "\n" + raw_content))
            constant_entries_summary.append(
                {
                    "slug": slug,
                    "rel_path": rel_path,
                    "title": title,
                    "keywords": effective_keywords,
                    "char_count": len(raw_content),
                    "preview": raw_content.strip()[:160],
                }
            )

    # 关联事件控制器引用的禁用世界书条目（识别动态条件解锁的隐藏剧情/结局词条）
    referenced_wi_lower = {
        ref.strip().lower()
        for ctrl in event_controllers
        for ref in (ctrl.get("referenced_entries") or [])
        if isinstance(ref, str) and ref.strip()
    }
    if referenced_wi_lower:
        for d_item in disabled_worldbook_entries:
            d_title = str(d_item.get("title") or "").strip().lower()
            if d_title and d_title in referenced_wi_lower:
                d_item["referenced_by_controller"] = True

    # 5. 组装完整 raw_source 与初始诊断 blueprint
    standard_fields: dict[str, Any] = {
        "name": name,
        "nickname": nickname,
        "description": description,
        "personality": personality,
        "scenario": scenario,
        "system_prompt": system_prompt,
        "post_history_instructions": post_history_instructions,
        "creator_notes": creator_notes,
        "creator_notes_multilingual": creator_notes_multilingual,
        "mes_example": mes_example,
        "creator": creator,
        "character_version": character_version,
        "tags": tags,
        "source": source_urls,
        "create_date": create_date,
        "creation_date": creation_date,
        "modification_date": modification_date,
    }
    empty_fields = [
        k
        for k in (
            "description",
            "personality",
            "scenario",
            "system_prompt",
            "post_history_instructions",
            "mes_example",
            "creator_notes",
        )
        if not str(standard_fields.get(k) or "").strip()
    ]

    character_book_meta: dict[str, Any] = {}
    if isinstance(character_book, dict):
        for cb_key in ("name", "description", "scan_depth", "token_budget", "recursive_scanning"):
            cb_val = character_book.get(cb_key)
            if _is_non_empty_value(cb_val):
                character_book_meta[cb_key] = cb_val

    raw_source: dict[str, Any] = {
        "source_format": source_format,
        "card_spec": card_spec,
        "filename": filename,
        "fields": standard_fields,
        "empty_fields": empty_fields,
        "extensions": {
            "world": ext_world,
            "depth_prompt": depth_prompt,
            "has_depth_prompt": bool(depth_prompt),
            "talkativeness": talkativeness,
            "fav": fav,
        },
        "character_book_meta": character_book_meta,
        "stripped_artifacts": stripped_artifacts,
        "detected_wrapper_tags": detected_wrapper_tags,
        "state_field_clues": state_clues_all,
        "constant_entries": constant_entries_summary,
        "event_controllers": event_controllers,
        "mvu_state_specs": mvu_state_specs,
        "disabled_worldbook_entries": disabled_worldbook_entries,
        "worldbook_stats": {
            "total_raw": len(raw_entries),
            "active_converted": len(worldbook_drafts),
            "constant_count": len(constant_entries_summary),
            "disabled_count": len(disabled_worldbook_entries),
            "mvu_spec_count": len(mvu_state_specs),
            "stripped_worldbook_count": sum(
                1
                for item in stripped_artifacts
                if item.get("kind") in ("worldbook_script", "worldbook_mvu_spec")
            ),
        },
        "greetings_count": len(greetings),
        "cleaned_greetings_count": sum(1 for g in greetings if g.get("was_cleaned")),
        "extra_fields": extra_fields,
        "embedded_assets": embedded_assets or {},
    }

    blueprint: dict[str, Any] = {
        "card_name": name,
        "card_spec": card_spec,
        "state_enabled": True,
        "empty_fields": empty_fields,
        "has_depth_prompt": bool(depth_prompt),
        "constant_entries": constant_entries_summary,
        "stripped_artifacts_count": len(stripped_artifacts),
        "state_field_clues": state_clues_all,
        "worldbook_total": len(worldbook_drafts),
        "disabled_worldbook_count": len(disabled_worldbook_entries),
        "extra_fields_count": len(extra_fields),
        "greetings_count": len(greetings),
    }

    return ParsedSTCard(
        card_name=name,
        source_format=source_format,
        card_spec=card_spec,
        raw_source=raw_source,
        greetings=greetings,
        selected_greeting=selected_greeting,
        avatar_temp_path=avatar_temp_path,
        worldbook_drafts=worldbook_drafts,
        blueprint=blueprint,
    )


def parse_st_upload(
    raw_bytes: bytes,
    *,
    filename: str = "",
    temp_dir: Path,
    player_name: str | None = None,
) -> ParsedSTCard:
    """统一入口：识别并安全解析 PNG 角色卡、JSON（V1/V2/V3/独立世界书）或 .charx 压缩包。"""
    if not raw_bytes:
        raise STParseError("上传的角色卡文件内容为空")
    if len(raw_bytes) > MAX_ST_UPLOAD_BYTES:
        raise STParseError(
            f"上传文件体积 ({len(raw_bytes)} 字节) 超过 {MAX_ST_UPLOAD_BYTES // (1024 * 1024)}MB 安全上限"
        )

    lower_name = (filename or "").strip().lower()

    # 1. PNG 角色卡（V2 / V3）
    if raw_bytes.startswith(_PNG_SIGNATURE):
        chunks = _parse_png_chunks(raw_bytes)
        payload_text = chunks.get("ccv3") or chunks.get("chara")
        if not payload_text:
            raise STParseError("PNG 图片中未检测到 ccv3 或 chara 角色卡元数据块")
        card_dict = _decode_card_json_payload(payload_text)
        avatar_temp_path = _atomic_write_temp_avatar(temp_dir, raw_bytes, "image/png")
        return _parse_normalized_card_dict(
            card_dict,
            source_format="png",
            avatar_temp_path=avatar_temp_path,
            filename=filename,
            player_name=player_name,
        )

    # 2. .charx 压缩包
    if raw_bytes[:4] in (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08") or lower_name.endswith(".charx"):
        card_dict, avatar_temp_path, embedded_assets = _parse_charx_archive(raw_bytes, temp_dir)
        return _parse_normalized_card_dict(
            card_dict,
            source_format="charx",
            avatar_temp_path=avatar_temp_path,
            embedded_assets=embedded_assets,
            filename=filename,
            player_name=player_name,
        )

    # 3. JSON 文件（V1 / V2 / V3 角色卡或独立 Worldbook JSON）
    try:
        text = raw_bytes.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise STParseError("文件既不是 PNG/.charx，也无法按 UTF-8 JSON 解码") from exc
    try:
        card_dict = json.loads(text)
    except json.JSONDecodeError as exc:
        raise STParseError(f"JSON 文件语法解析失败: {exc}") from exc
    if not isinstance(card_dict, dict):
        raise STParseError("JSON 顶层必须是对象")

    return _parse_normalized_card_dict(
        card_dict,
        source_format="json",
        avatar_temp_path=None,
        filename=filename,
        player_name=player_name,
    )
