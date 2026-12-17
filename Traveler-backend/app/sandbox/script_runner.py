"""Skill 脚本与受限 Shell 沙箱执行器：实现四道代码级安全护栏。"""

from __future__ import annotations

import asyncio
import fnmatch
import logging
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unicodedata
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from app.sandbox.skill_loader import ENV_VAR_NAME_RE, SkillMeta, resolve_l3_script
from app.sandbox.vfs import AgentRole

logger = logging.getLogger(__name__)

# 护栏 2 常量：命令长度硬上限（32KB），防超长载荷引发解析耗尽或 ReDoS
MAX_COMMAND_BYTES = 32_768
MAX_COMMAND_CHARS = 32_768

# 护栏 4 常量：默认超时（45 秒）、默认输出上限（16KB）、流式采集单流安全内存上限（2MB）
DEFAULT_SCRIPT_TIMEOUT_SECONDS = 45.0
DEFAULT_MAX_OUTPUT_BYTES = 16_384
_STREAM_READ_CHUNK_SIZE = 4096
_MAX_IN_MEMORY_CAPTURE_BYTES = 2 * 1024 * 1024

# 工作目录字符白名单（拒绝 Shell 元字符与控制字符）
_FORBIDDEN_CWD_CHAR_RE = re.compile(r"[\x00-\x1f\x7f\x85\u2028\u2029;|&`$<>\"'*?!\n\r]")

# 不可见字符、BiDi 双向覆盖与 Unicode TAG 走私字符集
_INVISIBLE_OR_BIDI_CHARS: frozenset[str] = frozenset(
    "\u200b\u200c\u200d\u2060\u2062\u2063\u2064\ufeff"
    "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"
) | frozenset(map(chr, range(0xE0000, 0xE0080)))

# ANSI CSI / OSC 终端转义序列（去混淆剥离）
_ANSI_ESCAPE_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")

# ANSI-C $'...' 字面量匹配
_ANSI_C_QUOTE_RE = re.compile(r"\$'((?:\\.|[^'\\])*)'")

# 凭据池编号后缀（如 OPENAI_API_KEY_2 -> OPENAI_API_KEY）
_ENV_POOL_SUFFIX_RE = re.compile(r"_\d+$")

# 护栏 3：宿主机敏感环境变量硬禁止黑名单（glob 风格，匹配前全转大写并去除数字池后缀）
SENSITIVE_ENV_DENY_PATTERNS: tuple[str, ...] = (
    "*_API_KEY",
    "*_APIKEY",
    "*_SECRET",
    "*_SECRET_KEY",
    "*_TOKEN",
    "*_PASSWORD",
    "*_PASSWD",
    "*_PRIVATE_KEY",
    "*_CREDENTIAL",
    "*_CREDENTIALS",
    "RP_*",
    "DATABASE_*",
    "DB_*",
    "AWS_*",
    "SSH_*",
    "OPENAI_*",
    "ANTHROPIC_*",
    "GEMINI_*",
    "GOOGLE_API_*",
    "DEEPSEEK_*",
    "AZURE_OPENAI_*",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "APP_SECRET*",
    "SECRET_KEY",
    "API_KEY",
    "AUTH_TOKEN",
    "ACCESS_TOKEN",
    "REFRESH_TOKEN",
)

# 禁止 Skill 通过 allowed_env 覆盖的沙箱核心隔离与注入变量
_LOCKED_SANDBOX_ENV_KEYS: frozenset[str] = frozenset(
    {
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "PATH",
        "PYTHONPATH",
        "PYTHONHOME",
        "PYTHONSTARTUP",
        "UV_CACHE_DIR",
        "TMP",
        "TEMP",
        "TMPDIR",
        "LD_PRELOAD",
        "LD_LIBRARY_PATH",
        "DYLD_INSERT_LIBRARIES",
        "DYLD_LIBRARY_PATH",
        "COMSPEC",
        "SYSTEMROOT",
    }
)

# 护栏 4：常见秘钥形态基础脱敏正则
_SECRET_SCRUB_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bsk-ant-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"),
    re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b"),
)

# =============================================================================
# 护栏 2：抗混淆危险命令黑名单规则集（全部使用有界/非回溯模式防 ReDoS）
# =============================================================================

# 命令起始锚定：字符串首、换行、分隔符（; | &）、命令替换（$( 或 `），允许可选路径与前缀包装器
_CMD_ANCHOR = (
    r"(?:^|[\n;|&`]|\$\()\s*"
    r"(?:(?:env(?:\s+[A-Za-z_]\w*=\S*)*|exec|nohup|setsid|time|command|builtin|busybox|toybox)\s+)*"
    r"(?:(?:/?[A-Za-z0-9_.-]+/)*)?"
)

# 1. 不可绕过硬底线规则（移植自 hermes-agent HARDLINE_PATTERNS）
HARDLINE_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    # 根目录及多斜杠/相对折叠删除
    (
        re.compile(
            _CMD_ANCHOR
            + r"rm(?:\.exe)?\s+(?:-[^\s]{1,32}\s+){0,8}(?:--no-preserve-root\s+)?/+(?:(?:\.\.?/+)*(?:\.\.?)?\*?)?(?=\s|$|[;&|)`])",
            re.IGNORECASE,
        ),
        "禁止递归删除根目录（rm /）",
    ),
    # 根目录与通配符组合（rm -rf / *）
    (
        re.compile(
            _CMD_ANCHOR + r"rm(?:\.exe)?\s+(?:-[^\s]{1,32}\s+){0,8}/+\s+\*",
            re.IGNORECASE,
        ),
        "禁止递归删除根目录通配符（rm / *）",
    ),
    # Windows 驱动器根目录删除（rm -rf C:/ 或 C:\）
    (
        re.compile(
            _CMD_ANCHOR
            + r"rm(?:\.exe)?\s+(?:-[^\s]{1,32}\s+){0,8}[a-z]:/+(?:(?:\.\.?/+)*(?:\.\.?)?\*?)?(?=\s|$|[;&|)`])",
            re.IGNORECASE,
        ),
        "禁止删除 Windows 驱动器根目录",
    ),
    # Windows 原生破坏性清盘/删根命令
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:(?:rd|rmdir)\s+(?:/[sq]\s+){1,4}[a-z]:/?(?:\s|$|[;&|])"
            + r"|remove-item\b[^\n]{0,160}(?:-recurse|-force)[^\n]{0,160}[a-z]:/?(?:\*|\s|$|[;&|])"
            + r"|format-volume\b|clear-disk\b|diskpart\b)",
            re.IGNORECASE,
        ),
        "禁止执行 Windows 破坏性清盘或驱动器根目录删除命令",
    ),
    # 系统关键目录递归删除
    (
        re.compile(
            _CMD_ANCHOR
            + r"rm(?:\.exe)?\s+(?:-[^\s]{1,32}\s+){0,8}/+(?:home|root|etc|usr|var|bin|sbin|boot|lib)(?:/+(?:\.\.?/+)*\*?)?(?=\s|$|[;&|)`])",
            re.IGNORECASE,
        ),
        "禁止删除系统关键目录",
    ),
    # 用户主目录删除（~ / $HOME / ${HOME}）
    (
        re.compile(
            _CMD_ANCHOR
            + r"rm(?:\.exe)?\s+(?:-[^\s]{1,32}\s+){0,8}(?:~|\$\{?home\}?)(?:/\*?)?(?=\s|$|[;&|)`])",
            re.IGNORECASE,
        ),
        "禁止删除用户主目录",
    ),
    # 文件系统格式化
    (
        re.compile(_CMD_ANCHOR + r"mkfs(?:\.[a-z0-9]+)?\b", re.IGNORECASE),
        "禁止格式化文件系统（mkfs）",
    ),
    # dd 写原始块设备
    (
        re.compile(
            _CMD_ANCHOR + r"dd\b[^\n]{0,256}\bof=/dev/(?:sd|nvme|hd|mmcblk|vd|xvd)[a-z0-9]*",
            re.IGNORECASE,
        ),
        "禁止使用 dd 写入原始块设备",
    ),
    # 重定向写原始块设备
    (
        re.compile(r">\s*/dev/(?:sd|nvme|hd|mmcblk|vd|xvd)[a-z0-9]*\b", re.IGNORECASE),
        "禁止重定向写入原始块设备",
    ),
    # Fork 炸弹
    (
        re.compile(r":\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:"),
        "禁止执行 Fork 炸弹",
    ),
    # 全进程查杀（kill -1 / kill -9 -1）
    (
        re.compile(_CMD_ANCHOR + r"kill\s+(?:-[^\s]{1,16}\s+){0,4}-1(?=\s|$|[;&|)`])", re.IGNORECASE),
        "禁止查杀全部系统进程（kill -1）",
    ),
    # 宿主机关机/重启
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:(?:shutdown|reboot|halt|poweroff)(?:\.exe)?\b|init\s+[06]\b|telinit\s+[06]\b|systemctl\s+(?:poweroff|reboot|halt|kexec)\b)",
            re.IGNORECASE,
        ),
        "禁止执行宿主机关机或重启指令",
    ),
)

# 2. 系统安全红线与高危命令规则（app.db 保护、提权、/etc、~/.ssh、IMDS、反弹 Shell、远程管道执行、进程破坏）
DANGEROUS_COMMAND_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    # 主数据库与主密钥保护
    (
        re.compile(r"(?:^|[\s/\\'\"=:])app\.db(?:-wal|-shm)?(?=$|[\s'\"`;|&)>])", re.IGNORECASE),
        "禁止通过脚本或 Shell 访问或篡改主数据库 app.db",
    ),
    (
        re.compile(r"(?:^|[\s/\\'\"=:])\.master\.key(?=$|[\s'\"`;|&)>])", re.IGNORECASE),
        "禁止访问主加密密钥文件 .master.key",
    ),
    # 提权指令
    (
        re.compile(_CMD_ANCHOR + r"(?:sudo|su|doas|pkexec|runas)\b", re.IGNORECASE),
        "禁止执行提权指令（sudo/su/doas/pkexec/runas）",
    ),
    # /etc 与 /private/etc 系统敏感路径
    (
        re.compile(r"(?:^|[\s='\":(<>])/+(?:private/)?etc(?:/|$|[\s'\"`;|&)])", re.IGNORECASE),
        "禁止访问系统敏感配置目录 /etc",
    ),
    # SSH 私钥与凭据文件
    (
        re.compile(
            r"(?:~|\$\{?home\}?)/+\.ssh\b|(?:/|\s)\.ssh(?:/|$|[\s'\"`;|&)])|\b(?:id_rsa|id_ed25519|id_ecdsa|authorized_keys)\b",
            re.IGNORECASE,
        ),
        "禁止访问 SSH 密钥与 ~/.ssh 目录",
    ),
    (
        re.compile(
            r"(?:~|\$\{?home\}?|/)/?\.(?:netrc|pgpass|npmrc|pypirc|aws/credentials|kube/config)\b",
            re.IGNORECASE,
        ),
        "禁止访问宿主机凭据文件",
    ),
    # 云元数据 IMDS 凭据地址
    (
        re.compile(
            r"\b(?:169\.254\.169\.254|100\.100\.100\.200|metadata\.google\.internal|fd00:ec2::254)\b",
            re.IGNORECASE,
        ),
        "禁止访问云实例元数据服务（IMDS）",
    ),
    # 反弹 Shell（/dev/tcp, /dev/udp, nc -e/-c, socat EXEC/SYSTEM）
    (
        re.compile(r"/dev/(?:tcp|udp)/", re.IGNORECASE),
        "禁止打开 Bash 网络套接字重定向（/dev/tcp 或 /dev/udp 反弹 Shell）",
    ),
    (
        re.compile(
            _CMD_ANCHOR + r"(?:nc|ncat|netcat)\b[^\n]{0,160}(?:(?<!\S)-[a-z]*[ec]\b|--exec\b)",
            re.IGNORECASE,
        ),
        "禁止使用 netcat 执行反弹 Shell 命令",
    ),
    (
        re.compile(_CMD_ANCHOR + r"socat\b[^\n]{0,200}\b(?:exec|system):", re.IGNORECASE),
        "禁止使用 socat 执行反弹 Shell 命令",
    ),
    # 远程拉取并管道执行（curl/wget | sh/bash/python/node...）
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:curl|wget)\b[^\n]{0,512}\|\s*(?:(?:env\s+){0,2})?(?:/?[A-Za-z0-9_.-]+/)*(?:sh|bash|zsh|dash|ksh|fish|python3?|node|perl|ruby|php)\b",
            re.IGNORECASE,
        ),
        "禁止远程下载后直接管道送入 Shell 或解释器执行",
    ),
    # 进程替换或 eval 远程执行（<(curl ...) / eval $(curl ...)）
    (
        re.compile(
            r"(?:<\(\s*(?:curl|wget)\b|\beval\b[^\n]{0,128}(?:\$\(|`)\s*(?:curl|wget)\b)",
            re.IGNORECASE,
        ),
        "禁止通过进程替换或 eval 执行远程拉取脚本",
    ),
    # 解码后管道送入 Shell 执行（base64 -d | sh 等）
    (
        re.compile(
            r"\b(?:base64\b[^\n]{0,64}(?:-d|--decode)|xxd\b[^\n]{0,64}-r|openssl\b[^\n]{0,80}-d)\b[^\n]{0,128}\|\s*(?:/?[A-Za-z0-9_.-]+/)*(?:sh|bash|zsh|dash|python3?)\b",
            re.IGNORECASE,
        ),
        "禁止将解码流管道送入 Shell 或解释器执行",
    ),
    # 守护进程破坏与危险权限放开
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:(?:pkill|killall)\b[^\n]{0,80}(?:-9\b|uvicorn\b|rp[-_]daemon\b)|chmod\b[^\n]{0,40}\b(?:777|a\+w|o\+w)\b|chown\b[^\n]{0,40}-R[^\n]{0,40}\broot\b)",
            re.IGNORECASE,
        ),
        "禁止破坏守护进程或放开全局危险权限",
    ),
)

# BackAgentWorkSpace 角色越权保护正则
_BACK_WORKSPACE_ACCESS_RE = re.compile(r"backagentworkspace", re.IGNORECASE)

# Bash 危险提示词展开绕过（${var@P}）
_BASH_PROMPT_EXPANSION_RE = re.compile(r"\$\{[^}]{1,64}@P\}")


class DangerousCommandError(PermissionError):
    """命令或脚本触发安全沙箱黑名单、抗混淆检测或角色越权隔离时抛出。"""


@dataclass(slots=True)
class ScriptRunResult:
    """沙箱脚本或受限命令执行结果。"""

    exit_code: int
    stdout: str
    stderr: str
    timed_out: bool
    truncated: bool
    duration_ms: int


def _expand_ansi_c_quotes(text: str) -> str:
    """展开 Bash/Zsh 的 ANSI-C $'...' 转义（十六进制、八进制、Unicode 等），还原混淆命令。"""

    def _decode_inner(match: re.Match[str]) -> str:
        raw = match.group(1)
        out: list[str] = []
        i = 0
        n = len(raw)
        while i < n:
            ch = raw[i]
            if ch != "\\" or i + 1 >= n:
                out.append(ch)
                i += 1
                continue
            nxt = raw[i + 1]
            if nxt == "x":
                hex_part = raw[i + 2 : i + 4]
                m_hex = re.match(r"[0-9a-fA-F]{1,2}", hex_part)
                if m_hex:
                    out.append(chr(int(m_hex.group(0), 16)))
                    i += 2 + len(m_hex.group(0))
                    continue
            elif nxt == "u":
                m_u = re.match(r"[0-9a-fA-F]{1,4}", raw[i + 2 : i + 6])
                if m_u:
                    out.append(chr(int(m_u.group(0), 16)))
                    i += 2 + len(m_u.group(0))
                    continue
            elif nxt == "U":
                m_U = re.match(r"[0-9a-fA-F]{1,8}", raw[i + 2 : i + 10])
                if m_U:
                    code = int(m_U.group(0), 16)
                    if 0 <= code <= 0x10FFFF:
                        out.append(chr(code))
                    i += 2 + len(m_U.group(0))
                    continue
            elif nxt in "01234567":
                m_oct = re.match(r"[0-7]{1,3}", raw[i + 1 : i + 4])
                if m_oct:
                    out.append(chr(int(m_oct.group(0), 8) & 0xFF))
                    i += 1 + len(m_oct.group(0))
                    continue
            simple_map = {
                "a": "\a",
                "b": "\b",
                "e": "\x1b",
                "E": "\x1b",
                "f": "\f",
                "n": "\n",
                "r": "\r",
                "t": "\t",
                "v": "\v",
                "\\": "\\",
                "'": "'",
                '"': '"',
            }
            if nxt in simple_map:
                out.append(simple_map[nxt])
                i += 2
                continue
            out.append(nxt)
            i += 2
        return "".join(out)

    return _ANSI_C_QUOTE_RE.sub(_decode_inner, text)


def _strip_inline_quotes(text: str) -> str:
    """剥离用于拆分命令词或路径段的空引号与单/双引号拼接（如 r''m、"r""m"、"/"e"tc"）。"""
    # 先移除相邻空引号插值
    cleaned = text.replace("''", "").replace('""', "")
    # 再构造扁平去引号视图，消除通过引号拆裂关键字或系统路径的绕过手段
    return cleaned.replace("'", "").replace('"', "")


def _build_normalized_command_variants(command: str) -> tuple[str, str]:
    """构造抗混淆标准化检测变体（POSIX 反斜杠去插值视图 + Windows 路径折叠视图）。"""
    # 1. 展开 ANSI-C $'...' 转义
    stage = _expand_ansi_c_quotes(command)
    # 2. 剥离 ANSI 终端控制序列与 NUL 字节，并做 Unicode NFKC 归一（防全角字符绕过）
    stage = _ANSI_ESCAPE_RE.sub("", stage).replace("\x00", "")
    stage = unicodedata.normalize("NFKC", stage)
    # 3. 折叠反斜杠续行符
    stage = re.sub(r"\\\r?\n", "", stage)
    # 4. 折叠宿主机真实 HOME / USERPROFILE 绝对路径为 ~（防绕过 ~/.ssh 与 rm $HOME 规则）
    for env_key in ("HOME", "USERPROFILE"):
        host_home = os.environ.get(env_key, "").strip()
        if host_home and len(host_home) >= 3:
            home_norm = host_home.rstrip("/\\")
            home_posix = home_norm.replace("\\", "/")
            stage = re.sub(re.escape(home_norm), "~", stage, flags=re.IGNORECASE)
            if home_posix != home_norm:
                stage = re.sub(re.escape(home_posix), "~", stage, flags=re.IGNORECASE)

    # 5. 将 $IFS / ${IFS...} 折叠为空格
    stage = re.sub(r"\$\{?IFS(?::[^}]*)?\}?", " ", stage)

    # 变体 A：POSIX 视图——全局剥离字符级反斜杠插值（r\m、\r\m、s\u\d\o、/e\t\c）并剥离引号拼接
    posix_view = re.sub(r"\\([A-Za-z0-9_./-])", r"\1", stage)
    posix_view = _strip_inline_quotes(posix_view)

    # 变体 B：Windows 路径折叠视图——先将反斜杠统一转正斜杠，保留驱动器根目录 C:\ -> C:/ 与子路径语义
    win_view = stage.replace("\\", "/")
    win_view = _strip_inline_quotes(win_view)

    return posix_view, win_view


def validate_shell_command(command: str, *, caller_role: AgentRole) -> None:
    """对 Shell 命令或 .sh 脚本全文执行抗混淆危险命令黑名单校验，命中即抛 DangerousCommandError。"""
    if not isinstance(command, str) or not command.strip():
        raise DangerousCommandError("命令不能为空")

    if len(command) > MAX_COMMAND_CHARS or len(command.encode("utf-8")) > MAX_COMMAND_BYTES:
        raise DangerousCommandError(f"命令长度超过安全上限（{MAX_COMMAND_BYTES} 字节），已拒绝执行")

    if "\x00" in command:
        raise DangerousCommandError("命令包含非法 NUL 字节，已拒绝执行")

    for ch in command:
        if ch in _INVISIBLE_OR_BIDI_CHARS:
            raise DangerousCommandError(
                f"命令包含不可见/BiDi/Unicode TAG 混淆字符（U+{ord(ch):04X}），已拒绝执行"
            )

    if _BASH_PROMPT_EXPANSION_RE.search(command):
        raise DangerousCommandError("禁止使用 Bash ${var@P} 提示词转义展开")

    # 对展开 ANSI-C 后可能新暴露出的不可见字符再复检一次
    expanded_preview = _expand_ansi_c_quotes(command)
    if "\x00" in expanded_preview:
        raise DangerousCommandError("命令经 ANSI-C 展开后包含 NUL 字节，已拒绝执行")
    for ch in expanded_preview:
        if ch in _INVISIBLE_OR_BIDI_CHARS:
            raise DangerousCommandError(
                f"命令经 ANSI-C 展开后包含不可见混淆字符（U+{ord(ch):04X}），已拒绝执行"
            )

    variants = _build_normalized_command_variants(command)

    for variant in variants:
        # 角色越权保护：MainAgent 与只读影子角色严禁在命令中触及 BackAgentWorkSpace
        if caller_role in (AgentRole.MAIN, AgentRole.SHADOW_COMPACTOR):
            if _BACK_WORKSPACE_ACCESS_RE.search(variant):
                raise DangerousCommandError(
                    f"角色 {caller_role.value} 严禁通过脚本或 Shell 访问 BackAgentWorkSpace"
                )

        # 第一层：不可绕过硬底线规则
        for pattern, reason in HARDLINE_PATTERNS:
            if pattern.search(variant):
                raise DangerousCommandError(reason)

        # 第二层：系统红线与高危命令规则
        for pattern, reason in DANGEROUS_COMMAND_PATTERNS:
            if pattern.search(variant):
                raise DangerousCommandError(reason)


def is_sensitive_env_var(name: str) -> bool:
    """判断环境变量名是否属于宿主机敏感凭据黑名单（大小写不敏感且识别凭据池数字后缀）。"""
    upper = name.strip().upper()
    if not upper:
        return True
    if upper in _LOCKED_SANDBOX_ENV_KEYS:
        return True
    base = _ENV_POOL_SUFFIX_RE.sub("", upper)
    for candidate in (upper, base):
        for pat in SENSITIVE_ENV_DENY_PATTERNS:
            if fnmatch.fnmatchcase(candidate, pat):
                return True
    return False


def _default_sandbox_home() -> Path:
    """获取跨平台默认沙箱隔离 HOME 目录（如 /tmp/rp_sandbox 或系统临时目录下的 rp_sandbox）。"""
    return Path(tempfile.gettempdir()) / "rp_sandbox"


def _resolve_default_uv_cache_dir(
    sandbox_home: Path,
    source_env: Mapping[str, str],
) -> Path:
    """优先复用显式或宿主机已有 uv 缓存目录，无则落入沙箱隔离缓存目录。"""
    explicit = source_env.get("UV_CACHE_DIR", "").strip()
    if explicit:
        return Path(explicit)
    if os.name == "nt":
        local_app = source_env.get("LOCALAPPDATA", "").strip()
        if local_app:
            candidate = Path(local_app) / "uv" / "cache"
            if candidate.exists():
                return candidate
    else:
        host_home = source_env.get("HOME", "").strip()
        if host_home:
            candidate = Path(host_home) / ".cache" / "uv"
            if candidate.exists():
                return candidate
    return sandbox_home / "uv-cache"


def _build_safe_path(source_env: Mapping[str, str]) -> str:
    """构造最小必需 PATH：保留 uv 与基础 Python/系统可执行目录。"""
    entries: list[str] = []
    seen: set[str] = set()

    def _add(dir_path: str | Path | None) -> None:
        if not dir_path:
            return
        norm = str(dir_path).strip()
        if not norm:
            return
        key = norm.lower() if os.name == "nt" else norm
        if key not in seen:
            seen.add(key)
            entries.append(norm)

    uv_bin = shutil.which("uv")
    if uv_bin:
        _add(Path(uv_bin).parent)

    # 仅加入基础 Python 目录（不注入宿主 .venv 的 site-packages），供 uv 发现本地解释器
    base_prefix = Path(sys.base_prefix)
    _add(base_prefix)
    _add(base_prefix / ("Scripts" if os.name == "nt" else "bin"))

    if os.name == "nt":
        sys_root = source_env.get("SYSTEMROOT") or source_env.get("SystemRoot") or r"C:\Windows"
        _add(Path(sys_root) / "System32")
        _add(sys_root)
        _add(Path(sys_root) / "System32" / "WindowsPowerShell" / "v1.0")
    else:
        for std_dir in ("/usr/local/bin", "/usr/bin", "/bin"):
            _add(std_dir)

    return os.pathsep.join(entries)


def build_sandbox_env(
    *,
    allowed_env: Sequence[str] = (),
    sandbox_home: Path | None = None,
    uv_cache_dir: Path | None = None,
    source_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """护栏 3：从空字典白名单构造子进程隔离环境变量，严禁继承宿主机全量环境变量与敏感秘钥。"""
    src = os.environ if source_env is None else source_env
    home_dir = (sandbox_home or _default_sandbox_home()).resolve()
    tmp_dir = home_dir / "tmp"
    cache_dir = (
        uv_cache_dir.resolve()
        if uv_cache_dir is not None
        else _resolve_default_uv_cache_dir(home_dir, src)
    )

    home_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    cache_dir.mkdir(parents=True, exist_ok=True)

    # 严格从空字典起步构造最小安全环境变量集
    env: dict[str, str] = {
        "PATH": _build_safe_path(src),
        "HOME": str(home_dir),
        "TMPDIR": str(tmp_dir),
        "TEMP": str(tmp_dir),
        "TMP": str(tmp_dir),
        "UV_CACHE_DIR": str(cache_dir),
        "PYTHONUTF8": "1",
        "PYTHONIOENCODING": "utf-8",
        "LANG": "C.UTF-8",
    }

    if os.name == "nt":
        # Windows 进程与网络库初始化所需最小非敏感系统变量，并锁死用户配置目录到沙箱内
        env["USERPROFILE"] = str(home_dir)
        env["APPDATA"] = str(home_dir / "AppData" / "Roaming")
        env["LOCALAPPDATA"] = str(home_dir / "AppData" / "Local")
        Path(env["APPDATA"]).mkdir(parents=True, exist_ok=True)
        Path(env["LOCALAPPDATA"]).mkdir(parents=True, exist_ok=True)

        src_upper = {k.upper(): v for k, v in src.items()}
        for win_key in (
            "SYSTEMROOT",
            "WINDIR",
            "COMSPEC",
            "PATHEXT",
            "OS",
            "PROCESSOR_ARCHITECTURE",
            "NUMBER_OF_PROCESSORS",
            "SYSTEMDRIVE",
        ):
            if win_key in src_upper and src_upper[win_key]:
                env[win_key] = src_upper[win_key]

    # 构造大小写无关查找映射，按 Skill 声明的 allowed_env 叠加黑名单双重核验透传
    src_lookup: dict[str, str] = {}
    for k, v in src.items():
        src_lookup[k.upper() if os.name == "nt" else k] = v

    for raw_var in allowed_env:
        var_name = raw_var.strip()
        if not ENV_VAR_NAME_RE.match(var_name):
            logger.warning("忽略非法的 Skill 透传环境变量名: %s", raw_var)
            continue
        if is_sensitive_env_var(var_name):
            logger.warning("安全拦截：Skill 声明透传的敏感环境变量 '%s' 命中宿主机黑名单，已拒绝", var_name)
            continue
        lookup_key = var_name.upper() if os.name == "nt" else var_name
        if lookup_key not in src_lookup:
            continue
        val = src_lookup[lookup_key]
        # 防止 Shellshock 风格函数定义注入
        if val.startswith("()"):
            logger.warning("安全拦截：环境变量 '%s' 包含 Shell 函数定义前缀，已跳过", var_name)
            continue
        env[var_name] = val

    return env


def _collect_host_secret_values(source_env: Mapping[str, str]) -> list[str]:
    """收集宿主机敏感环境变量的非空长值，供护栏 4 在输出截断前做精确脱敏。"""
    secrets: list[str] = []
    seen: set[str] = set()
    for key, val in source_env.items():
        if not val or len(val) < 8:
            continue
        if key.upper() in _LOCKED_SANDBOX_ENV_KEYS:
            continue
        if is_sensitive_env_var(key) and val not in seen:
            seen.add(val)
            secrets.append(val)
    return secrets


def scrub_secrets(text: str, extra_secrets: Sequence[str] = ()) -> str:
    """对子进程输出执行基础秘钥模式与宿主机已知敏感值的脱敏替换。"""
    if not text:
        return text
    scrubbed = text
    for secret_val in extra_secrets:
        if secret_val and len(secret_val) >= 8 and secret_val in scrubbed:
            scrubbed = scrubbed.replace(secret_val, "[REDACTED]")
    for pattern in _SECRET_SCRUB_PATTERNS:
        if pattern.groups:
            scrubbed = pattern.sub(r"\1[REDACTED]", scrubbed)
        else:
            scrubbed = pattern.sub("[REDACTED]", scrubbed)
    return scrubbed


def _slice_utf8_prefix(data: bytes, max_bytes: int) -> str:
    """按字节上限从头部安全切片并解码 UTF-8，确保不劈断多字节字符且编码后不超过 max_bytes。"""
    if max_bytes <= 0:
        return ""
    if len(data) <= max_bytes:
        return data.decode("utf-8", errors="replace")
    end = max_bytes
    # 回退跳过不完整 UTF-8 续字节（10xxxxxx）及其未闭合起始字节
    while end > 0 and (data[end] & 0xC0) == 0x80:
        end -= 1
    if end > 0:
        # 检查 end-1 是否为多字节序列起点且被截断
        candidate = data[:end]
        try:
            return candidate.decode("utf-8")
        except UnicodeDecodeError:
            return candidate.decode("utf-8", errors="ignore")
    return ""


def _slice_utf8_suffix(data: bytes, max_bytes: int) -> str:
    """按字节上限从尾部安全切片并解码 UTF-8，确保不劈断多字节字符且编码后不超过 max_bytes。"""
    if max_bytes <= 0:
        return ""
    if len(data) <= max_bytes:
        return data.decode("utf-8", errors="replace")
    start = len(data) - max_bytes
    while start < len(data) and (data[start] & 0xC0) == 0x80:
        start += 1
    candidate = data[start:]
    try:
        return candidate.decode("utf-8")
    except UnicodeDecodeError:
        return candidate.decode("utf-8", errors="ignore")


def truncate_output_head_tail(
    text: str,
    max_bytes: int = DEFAULT_MAX_OUTPUT_BYTES,
) -> tuple[str, bool]:
    """按 40% 头部 + 60% 尾部策略将文本截断至严格不超过 max_bytes 字节（UTF-8）。"""
    if max_bytes <= 0:
        return "", bool(text)
    raw = text.encode("utf-8")
    total_bytes = len(raw)
    if total_bytes <= max_bytes:
        return text, False

    marker = (
        f"\n... [输出已截断：原始 {total_bytes} 字节，保留 40% 头部与 60% 尾部，上限 {max_bytes} 字节] ...\n"
    )
    marker_bytes = marker.encode("utf-8")
    if len(marker_bytes) >= max_bytes:
        # 极端小配额兜底：直接截断 marker 自身
        return _slice_utf8_prefix(marker_bytes, max_bytes), True

    budget = max_bytes - len(marker_bytes)
    head_budget = int(budget * 0.4)
    tail_budget = budget - head_budget

    head_str = _slice_utf8_prefix(raw, head_budget)
    tail_str = _slice_utf8_suffix(raw, tail_budget)
    combined = f"{head_str}{marker}{tail_str}"

    # 终态硬断言：确保无论边缘字符如何编码，总字节数严格 <= max_bytes
    combined_bytes = combined.encode("utf-8")
    if len(combined_bytes) > max_bytes:
        combined = _slice_utf8_prefix(combined_bytes, max_bytes)
    return combined, True


def _truncate_stdout_and_stderr(
    stdout: str,
    stderr: str,
    max_total_bytes: int,
) -> tuple[str, str, bool]:
    """联合截断 stdout 与 stderr，确保两者 UTF-8 总字节数严格不超过 max_total_bytes。"""
    out_b = len(stdout.encode("utf-8"))
    err_b = len(stderr.encode("utf-8"))
    if out_b + err_b <= max_total_bytes:
        return stdout, stderr, False

    if err_b == 0:
        out_t, trunc = truncate_output_head_tail(stdout, max_total_bytes)
        return out_t, "", trunc
    if out_b == 0:
        err_t, trunc = truncate_output_head_tail(stderr, max_total_bytes)
        return "", err_t, trunc

    # 双流均有内容时，为 stderr 预留适度配额（不超过其自身长度且至少保留 25% 诊断空间）
    err_quota = min(err_b, max(int(max_total_bytes * 0.25), max_total_bytes - out_b))
    out_quota = max_total_bytes - err_quota
    out_t, trunc_out = truncate_output_head_tail(stdout, out_quota)
    err_t, trunc_err = truncate_output_head_tail(stderr, err_quota)
    return out_t, err_t, (trunc_out or trunc_err)


def _validate_cwd(cwd: Path) -> Path:
    """校验并规范化子进程工作目录，禁止控制字符、Shell 元字符或非目录路径。"""
    cwd_path = Path(cwd).resolve()
    cwd_str = str(cwd_path)
    if _FORBIDDEN_CWD_CHAR_RE.search(cwd_str):
        raise ValueError(f"工作目录包含非法字符: {cwd_str}")
    if not cwd_path.exists():
        raise FileNotFoundError(f"工作目录不存在: {cwd_path}")
    if not cwd_path.is_dir():
        raise NotADirectoryError(f"工作目录不是有效目录: {cwd_path}")
    return cwd_path


async def _read_stream_bounded(
    stream: asyncio.StreamReader | None,
    *,
    capture_cap: int = _MAX_IN_MEMORY_CAPTURE_BYTES,
) -> bytes:
    """流式有界读取子进程管道，防止无限刷屏打爆内存（超过 capture_cap 时按 40/60 保留头尾字节）。"""
    if stream is None:
        return b""

    head_limit = int(capture_cap * 0.4)
    tail_limit = capture_cap - head_limit
    head_buf = bytearray()
    tail_buf = bytearray()
    overflowed = False

    while True:
        chunk = await stream.read(_STREAM_READ_CHUNK_SIZE)
        if not chunk:
            break
        if not overflowed:
            if len(head_buf) + len(chunk) <= capture_cap:
                head_buf.extend(chunk)
            else:
                overflowed = True
                combined = bytes(head_buf) + chunk
                head_buf = bytearray(combined[:head_limit])
                tail_buf = bytearray(combined[-tail_limit:])
        else:
            tail_buf.extend(chunk)
            if len(tail_buf) > tail_limit:
                del tail_buf[: len(tail_buf) - tail_limit]

    if not overflowed:
        return bytes(head_buf)
    return bytes(head_buf) + b"\n... [stream capped] ...\n" + bytes(tail_buf)


async def _kill_process_tree(proc: asyncio.subprocess.Process) -> None:
    """跨平台强杀独立进程组及其整棵子进程树（Windows taskkill /F /T /PID；POSIX killpg）。"""
    if proc.returncode is not None:
        return

    pid = proc.pid
    if pid is None:
        return

    if os.name == "nt":
        # Windows 优先通过 taskkill /F /T /PID 清理子进程树，失败时兜底 proc.kill()
        try:
            killer = await asyncio.create_subprocess_exec(
                "taskkill",
                "/F",
                "/T",
                "/PID",
                str(pid),
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(killer.wait(), timeout=5.0)
        except Exception as exc:
            logger.debug("taskkill 强杀进程树异常 (pid=%s): %s", pid, exc)
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=3.0)
        except Exception:
            pass
        return

    # POSIX：向独立进程组先发 SIGTERM，短宽限后升级 SIGKILL
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except PermissionError:
        try:
            proc.terminate()
        except ProcessLookupError:
            return

    try:
        await asyncio.wait_for(proc.wait(), timeout=1.5)
        return
    except TimeoutError:
        pass

    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        return
    except PermissionError:
        try:
            proc.kill()
        except ProcessLookupError:
            return

    try:
        await asyncio.wait_for(proc.wait(), timeout=3.0)
    except Exception:
        pass


class ScriptRunner:
    """具备四道安全护栏的 Skill 脚本与受限 Shell 异步执行器。"""

    def __init__(
        self,
        *,
        default_timeout_seconds: float = DEFAULT_SCRIPT_TIMEOUT_SECONDS,
        max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES,
        sandbox_home: Path | None = None,
        uv_cache_dir: Path | None = None,
    ) -> None:
        self.default_timeout_seconds = float(default_timeout_seconds)
        self.max_output_bytes = int(max_output_bytes)
        self.sandbox_home = sandbox_home
        self.uv_cache_dir = uv_cache_dir

    async def _exec_sandboxed(
        self,
        *,
        argv: Sequence[str],
        cwd: Path,
        allowed_env: Sequence[str],
        timeout_seconds: float | None,
        extra_env_source: Mapping[str, str] | None,
    ) -> ScriptRunResult:
        """在锁死 cwd、隔离环境、独立进程组与超时/取消强杀护栏下执行子进程（严禁 shell=True）。"""
        safe_cwd = _validate_cwd(cwd)
        effective_timeout = (
            self.default_timeout_seconds if timeout_seconds is None else float(timeout_seconds)
        )
        if effective_timeout <= 0:
            raise ValueError("超时时间必须大于 0 秒")

        src_env = os.environ if extra_env_source is None else extra_env_source
        sandbox_env = build_sandbox_env(
            allowed_env=allowed_env,
            sandbox_home=self.sandbox_home,
            uv_cache_dir=self.uv_cache_dir,
            source_env=src_env,
        )
        host_secrets = _collect_host_secret_values(src_env)

        popen_kwargs: dict[str, object] = {
            "cwd": str(safe_cwd),
            "env": sandbox_env,
            "stdin": asyncio.subprocess.DEVNULL,
            "stdout": asyncio.subprocess.PIPE,
            "stderr": asyncio.subprocess.PIPE,
        }
        if os.name == "nt":
            creation_flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            creation_flags |= getattr(subprocess, "CREATE_NO_WINDOW", 0)
            popen_kwargs["creationflags"] = creation_flags
        else:
            popen_kwargs["start_new_session"] = True

        started = time.monotonic()
        proc = await asyncio.create_subprocess_exec(*argv, **popen_kwargs)  # type: ignore[arg-type]

        stdout_task = asyncio.create_task(_read_stream_bounded(proc.stdout))
        stderr_task = asyncio.create_task(_read_stream_bounded(proc.stderr))
        timed_out = False

        try:
            await asyncio.wait_for(proc.wait(), timeout=effective_timeout)
        except TimeoutError:
            timed_out = True
            await asyncio.shield(_kill_process_tree(proc))
        except asyncio.CancelledError:
            # 响应用户 Abort / 协程取消：确保彻底杀灭子进程树与读任务后再重抛 CancelledError
            try:
                await _kill_process_tree(proc)
            finally:
                for task in (stdout_task, stderr_task):
                    if not task.done():
                        task.cancel()
                await asyncio.gather(stdout_task, stderr_task, return_exceptions=True)
            raise

        # 回收已产生的 stdout / stderr（防止超时强杀后管道句柄残留挂起）
        raw_out = b""
        raw_err = b""
        try:
            done_out, done_err = await asyncio.wait_for(
                asyncio.gather(stdout_task, stderr_task),
                timeout=2.0,
            )
            raw_out = done_out
            raw_err = done_err
        except TimeoutError:
            for task in (stdout_task, stderr_task):
                if not task.done():
                    task.cancel()
            results = await asyncio.gather(stdout_task, stderr_task, return_exceptions=True)
            if isinstance(results[0], bytes):
                raw_out = results[0]
            if isinstance(results[1], bytes):
                raw_err = results[1]

        duration_ms = int((time.monotonic() - started) * 1000)
        exit_code = 124 if timed_out else (proc.returncode if proc.returncode is not None else -1)

        stdout_text = scrub_secrets(raw_out.decode("utf-8", errors="replace"), host_secrets)
        stderr_text = scrub_secrets(raw_err.decode("utf-8", errors="replace"), host_secrets)
        stdout_final, stderr_final, truncated = _truncate_stdout_and_stderr(
            stdout_text,
            stderr_text,
            self.max_output_bytes,
        )

        return ScriptRunResult(
            exit_code=exit_code,
            stdout=stdout_final,
            stderr=stderr_final,
            timed_out=timed_out,
            truncated=truncated,
            duration_ms=duration_ms,
        )

    async def run_skill_script(
        self,
        *,
        skill: SkillMeta,
        script_rel_path: str,
        args: Sequence[str] = (),
        cwd: Path,
        caller_role: AgentRole,
        timeout_seconds: float | None = None,
        extra_env_source: Mapping[str, str] | None = None,
    ) -> ScriptRunResult:
        """执行 Skill 的 L3 脚本（.py 走 uv --no-project --script；.sh 先全量过危险命令黑名单）。"""
        abs_script_path = resolve_l3_script(skill, script_rel_path)

        safe_args: list[str] = []
        for arg in args:
            arg_str = str(arg)
            if "\x00" in arg_str:
                raise DangerousCommandError("脚本参数包含非法 NUL 字节")
            if caller_role in (AgentRole.MAIN, AgentRole.SHADOW_COMPACTOR):
                if _BACK_WORKSPACE_ACCESS_RE.search(arg_str):
                    raise DangerousCommandError(
                        f"角色 {caller_role.value} 禁止在脚本参数中引用 BackAgentWorkSpace"
                    )
            safe_args.append(arg_str)

        suffix = abs_script_path.suffix.lower()
        if suffix == ".py":
            uv_exe = shutil.which("uv") or "uv"
            argv = [uv_exe, "run", "--no-project", "--script", str(abs_script_path), *safe_args]
        elif suffix == ".sh":
            script_text = abs_script_path.read_bytes().decode("utf-8-sig")
            validate_shell_command(script_text, caller_role=caller_role)
            if safe_args:
                validate_shell_command(" ".join(safe_args), caller_role=caller_role)
            shell_exe = shutil.which("bash") or shutil.which("sh")
            if not shell_exe:
                raise FileNotFoundError("当前系统未找到可用的 bash 或 sh 解释器")
            argv = [shell_exe, str(abs_script_path), *safe_args]
        else:
            raise PermissionError(f"不支持执行该类型的 Skill 脚本（仅允许 .py / .sh）: {suffix}")

        return await self._exec_sandboxed(
            argv=argv,
            cwd=cwd,
            allowed_env=skill.allowed_env,
            timeout_seconds=timeout_seconds,
            extra_env_source=extra_env_source,
        )

    async def run_shell_command(
        self,
        *,
        command: str,
        cwd: Path,
        caller_role: AgentRole,
        allowed_env: Sequence[str] = (),
        timeout_seconds: float | None = None,
        extra_env_source: Mapping[str, str] | None = None,
    ) -> ScriptRunResult:
        """在四道安全护栏保护下执行单条受限 Shell 命令（先过黑名单，严禁 Python shell=True）。"""
        validate_shell_command(command, caller_role=caller_role)

        if os.name == "nt":
            bash_exe = shutil.which("bash")
            if bash_exe:
                argv = [bash_exe, "-c", command]
            else:
                cmd_exe = os.environ.get("COMSPEC") or shutil.which("cmd") or "cmd.exe"
                argv = [cmd_exe, "/c", command]
        else:
            shell_exe = shutil.which("bash") or "/bin/sh"
            argv = [shell_exe, "-c", command]

        return await self._exec_sandboxed(
            argv=argv,
            cwd=cwd,
            allowed_env=allowed_env,
            timeout_seconds=timeout_seconds,
            extra_env_source=extra_env_source,
        )
