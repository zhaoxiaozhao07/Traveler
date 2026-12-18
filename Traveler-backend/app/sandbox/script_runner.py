"""Skill 脚本与受限 Shell 沙箱执行器：实现四道代码级安全护栏。"""

from __future__ import annotations

import ast
import asyncio
import codecs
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
from collections.abc import Callable, Iterable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path

from app.sandbox.skill_loader import ENV_VAR_NAME_RE, SkillMeta, resolve_l3_script
from app.sandbox.vfs import AgentRole

if sys.platform == "win32":
    try:
        import pywintypes  # type: ignore[import-untyped]
        import win32api  # type: ignore[import-untyped]
        import win32con  # type: ignore[import-untyped]
        import win32job  # type: ignore[import-untyped]
    except ImportError:
        pywintypes = None
        win32api = None
        win32con = None
        win32job = None
else:
    pywintypes = None
    win32api = None
    win32con = None
    win32job = None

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
    "GOOGLE_APPLICATION_CREDENTIALS",
    "DEEPSEEK_*",
    "AZURE_*",
    "*PROXY*",
    "*COOKIE*",
    "*JWT*",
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
    re.compile(r"sk-ant-[A-Za-z0-9_-]{16,}"),
    re.compile(r"sk-proj-[A-Za-z0-9_-]{16,}"),
    re.compile(r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}\b"),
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
    r"(?:(?:env(?:\s+(?:-[A-Za-z0-9-]+|[A-Za-z_]\w*=\S*))*|exec|nohup|setsid|time|command|builtin|busybox|toybox)\s+)*"
    r"(?:(?:/?[A-Za-z0-9_.-]+/)*)?"
)

# 1. 不可绕过硬底线规则（移植自 hermes-agent HARDLINE_PATTERNS 并补齐 Windows 破坏命令）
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
    # Windows 原生破坏性清盘/删根/卷影删除/强删命令
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:(?:rd|rmdir)\s+(?:/[sq]\s+){1,4}[a-z]:/?(?:\s|$|[;&|])"
            + r"|remove-item\b[^\n]{0,160}(?:-recurse|-force)[^\n]{0,160}[a-z]:/?(?:\*|\s|$|[;&|])"
            + r"|format-volume\b|clear-disk\b|diskpart\b"
            + r"|format(?:\.com)?\s+(?:[a-z]:|/[a-z0-9:?]+)"
            + r"|wmic(?:\.exe)?\b[^\n]{0,160}\bshadowcopy\b[^\n]{0,160}\bdelete\b"
            + r"|vssadmin(?:\.exe)?\b[^\n]{0,160}\bdelete\s+shadows\b)",
            re.IGNORECASE,
        ),
        "禁止执行 Windows 破坏性清盘、卷影删除或驱动器根目录删除命令",
    ),
    # Windows del / erase 强制递归删除（del /f /s /q、del /s /q 等任意参数顺序）
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:del|erase)(?:\.exe)?\b(?=(?:[^\n]{0,160}/[fF]\b[^\n]{0,160}/[sS]\b|[^\n]{0,160}/[sS]\b[^\n]{0,160}/[fF]\b|[^\n]{0,160}/[sS]\b[^\n]{0,160}/[qQ]\b|[^\n]{0,160}/[qQ]\b[^\n]{0,160}/[sS]\b))",
            re.IGNORECASE,
        ),
        "禁止执行 Windows 强制递归删除命令（del /f /s /q）",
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
    # find 根目录或配合 xargs 批量递归删除
    (
        re.compile(
            _CMD_ANCHOR
            + r"find\b\s+(?:/+(?:\s|$)|[a-z]:/?(?:\s|$))[^\n]{0,200}(?:-delete\b|-(?:exec|execdir|ok|okdir)\b[^\n]{0,120}\brm(?:\.exe)?\b)",
            re.IGNORECASE,
        ),
        "禁止通过 find 对根目录执行批量删除",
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
    # 宿主机关机/重启（含 Windows PowerShell Stop-Computer / Restart-Computer）
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:(?:shutdown|reboot|halt|poweroff)(?:\.exe)?\b|init\s+[06]\b|telinit\s+[06]\b|systemctl\s+(?:poweroff|reboot|halt|kexec)\b|(?:stop-computer|restart-computer)\b)",
            re.IGNORECASE,
        ),
        "禁止执行宿主机关机或重启指令",
    ),
)

# 2. 系统安全红线与高危命令规则（app.db 保护、提权、/etc、~/.ssh、IMDS、反弹 Shell、远程管道执行、解释器内联执行、进程破坏）
DANGEROUS_COMMAND_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    # 主数据库与主密钥保护（含通配符绕过 app.* / .master.*）
    (
        re.compile(
            r"(?:^|[\s/\\'\"=:])(?:app\.(?:db(?:-wal|-shm)?|\*|d[\*\?\[]|[\*\?\[]b)|app[\*\?\[]\.db|[\*\?]pp\.db)(?=$|[\s'\"`;|&)>])",
            re.IGNORECASE,
        ),
        "禁止通过脚本或 Shell 访问或篡改主数据库 app.db",
    ),
    (
        re.compile(
            r"(?:^|[\s/\\'\"=:])(?:\.master\.(?:key|\*|k[\*\?\[]|[\*\?\[]ey)|\.master[\*\?\[])(?=$|[\s'\"`;|&)>])",
            re.IGNORECASE,
        ),
        "禁止访问主加密密钥文件 .master.key",
    ),
    # 提权指令
    (
        re.compile(_CMD_ANCHOR + r"(?:sudo|su|doas|pkexec|runas)\b", re.IGNORECASE),
        "禁止执行提权指令（sudo/su/doas/pkexec/runas）",
    ),
    # 解释器内联代码执行（python -c / powershell -enc / iwr | iex / awk system() / node -e / perl -e / ruby -e / php -r）
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:python(?:\d+(?:\.\d+)*)?|py)(?:\.exe)?\s+(?:(?<!-)-[A-Za-z0-9_]+\s+|--[A-Za-z0-9_-]+(?:=\S+)?\s+){0,8}(?<!-)-[A-Za-z]*c(?=\s|['\"]|$)",
            re.IGNORECASE,
        ),
        "禁止通过 Python 解释器内联执行代码（python -c）",
    ),
    (
        re.compile(
            _CMD_ANCHOR
            + r"uv(?:\.exe)?\s+run\b[^\n]{0,160}\bpython(?:\d+(?:\.\d+)*)?\s+(?:[^\n]{0,80}\s)?(?<!-)-[A-Za-z]*c(?=\s|['\"]|$)",
            re.IGNORECASE,
        ),
        "禁止通过 uv run python -c 内联执行代码",
    ),
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:node(?:\.exe)?\s+(?:-[^\s]{1,24}\s+){0,6}(?:-[A-Za-z]*[ep]|--eval|--print)(?=\s|['\"]|$)"
            + r"|perl(?:\.exe)?\s+(?:-[^\s]{1,24}\s+){0,6}-[A-Za-z]*[eE](?=\s|['\"]|$)"
            + r"|ruby(?:\.exe)?\s+(?:-[^\s]{1,24}\s+){0,6}-[A-Za-z]*e(?=\s|['\"]|$)"
            + r"|php(?:\.exe)?\s+(?:-[^\s]{1,24}\s+){0,6}-[A-Za-z]*r(?=\s|['\"]|$))",
            re.IGNORECASE,
        ),
        "禁止通过脚本解释器内联执行代码",
    ),
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:powershell|pwsh)(?:\.exe)?\b[^\n]{0,200}(?<!\S)-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)\b",
            re.IGNORECASE,
        ),
        "禁止通过 PowerShell 编码参数执行内联载荷（powershell -enc）",
    ),
    (
        re.compile(
            r"\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|curl|wget)\b[^\n]{0,512}\|\s*(?:iex|invoke-expression)\b",
            re.IGNORECASE,
        ),
        "禁止通过 PowerShell 管道下载并执行远程脚本（iwr | iex）",
    ),
    (
        re.compile(
            _CMD_ANCHOR + r"(?:g|m|n)?awk(?:\.exe)?\b[^\n]{0,512}(?:\bsystem\s*\(|\|\s*getline\b)",
            re.IGNORECASE,
        ),
        "禁止通过 awk system() 或管道执行外部命令",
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
    # 文本输出直接管道送入 Shell 或脚本解释器执行（echo "..." | sh / printf ... | bash 等）
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:echo|printf|cat|yes)\b[^\n]{0,512}\|\s*(?:(?:env(?:\s+\S+)*|sudo|timeout\s+\S+|nice(?:\s+\S+)*)\s+)*(?:/?[A-Za-z0-9_.-]+/)*(?:sh|bash|zsh|dash|ksh|fish|python3?|node|perl|ruby|php|pwsh|powershell|iex|invoke-expression)\b",
            re.IGNORECASE,
        ),
        "禁止通过管道将文本直接送入 Shell 或解释器执行",
    ),
    # 远程拉取并管道执行（curl/wget | sh/bash/python/node...，支持跨行管道折叠）
    (
        re.compile(
            _CMD_ANCHOR
            + r"(?:curl|wget)\b[^\n]{0,512}\|\s*(?:(?:env\s+){0,2})?(?:/?[A-Za-z0-9_.-]+/)*(?:sh|bash|zsh|dash|ksh|fish|python3?|node|perl|ruby|php|pwsh|powershell)\b",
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
    # 解码后管道送入 Shell 执行（base64 -d | sh 等，支持跨行管道折叠）
    (
        re.compile(
            r"\b(?:base64\b[^\n]{0,64}(?:-d|--decode)|xxd\b[^\n]{0,64}-r|openssl\b[^\n]{0,80}-d)\b[^\n]{0,128}\|\s*(?:/?[A-Za-z0-9_.-]+/)*(?:sh|bash|zsh|dash|python3?|pwsh|powershell)\b",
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

# BackAgentWorkSpace 角色越权与相对通配符穿越保护正则
_BACK_WORKSPACE_ACCESS_RE = re.compile(r"backagentworkspace", re.IGNORECASE)
_RELATIVE_ESCAPE_GLOB_RE = re.compile(
    r"(?:^|[\s'\"=:(<>])(?:\.\./)+(?:back[\w*?\[\].-]*|\*(?:/|$|[\s'\"`;|&)>])|card\.yaml\b|data(?:/|$|[\s'\"`;|&)>])|app\.[\w*?\[\].-]+|\.master\.[\w*?\[\].-]+)",
    re.IGNORECASE,
)

# Bash 危险提示词展开绕过（${var@P}）
_BASH_PROMPT_EXPANSION_RE = re.compile(r"\$\{[^}]{1,64}@P\}")

# 引号正文掩码允许的安全纯文本输出/搜索命令白名单（仅无下游执行管道且非重定向时生效）
_SAFE_LITERAL_DATA_COMMANDS: frozenset[str] = frozenset(
    {"echo", "printf", "grep", "egrep", "fgrep", "rg"}
)

# 管道下游高危消费命令（若上游紧跟这些管道消费者，禁止掩码上游引号正文）
_PIPE_EXEC_CONSUMERS: frozenset[str] = frozenset(
    {
        "sh",
        "bash",
        "zsh",
        "dash",
        "ksh",
        "fish",
        "python",
        "python3",
        "py",
        "node",
        "perl",
        "ruby",
        "php",
        "powershell",
        "pwsh",
        "iex",
        "invoke-expression",
        "xargs",
        "eval",
        "source",
        ".",
        "base64",
        "xxd",
        "openssl",
        "awk",
        "gawk",
        "mawk",
        "nawk",
        "sed",
    }
)

# 包装器递归剥离正则表（有界循环最多 16 轮，防嵌套包装绕过）
_WRAPPER_UNWRAP_PATTERNS: tuple[re.Pattern[str], ...] = (
    # timeout [opts] <duration> <cmd>
    re.compile(
        r"^(?:/?[A-Za-z0-9_.-]+/)*timeout(?:\.exe)?\s+"
        r"(?:(?:--preserve-status|--foreground|-v|--verbose|-k\s+\S+|--kill-after=\S+|-s\s+\S+|--signal=\S+)\s+){0,8}"
        r"(?:--)?\s*[0-9]+(?:\.[0-9]+)?[smhd]?\s+(?=\S)",
        re.IGNORECASE,
    ),
    # nice [opts] <cmd>
    re.compile(
        r"^(?:/?[A-Za-z0-9_.-]+/)*nice(?:\.exe)?\s+"
        r"(?:(?:-n\s*[+-]?\d+|--adjustment=[+-]?\d+|[+-]\d+)\s+){0,4}"
        r"(?:--\s+)?(?=\S)",
        re.IGNORECASE,
    ),
    # stdbuf [opts] <cmd>
    re.compile(
        r"^(?:/?[A-Za-z0-9_.-]+/)*stdbuf(?:\.exe)?\s+"
        r"(?:(?:-[ioe]\s*\S+|--(?:input|output|error)=\S+)\s+){1,6}"
        r"(?:--\s+)?(?=\S)",
        re.IGNORECASE,
    ),
    # flock [opts] <lockfile|fd> [-c] <cmd>
    re.compile(
        r"^(?:/?[A-Za-z0-9_.-]+/)*flock(?:\.exe)?\s+"
        r"(?:(?:-[sxenouF]+|--(?:shared|exclusive|unlock|nonblock|no-fork|close|verbose)|(?:-w|--timeout|-E|--conflict-exit-code)\s+\S+|--(?:timeout|conflict-exit-code)=\S+)\s+){0,8}"
        r"\S+\s+(?:(?:-c|--command)\s+)?(?=\S)",
        re.IGNORECASE,
    ),
    # env [-i|-0|-u VAR|-C DIR|-S|--|VAR=VAL]* <cmd>
    re.compile(
        r"^(?:/?[A-Za-z0-9_.-]+/)*env(?:\.exe)?\s+"
        r"(?:(?:-[i0vS]+|--(?:ignore-environment|null|split-string)|(?:-u|-C|--unset|--chdir)\s+\S+|--(?:unset|chdir)=\S+|[A-Za-z_]\w*=\S+)\s+){0,12}"
        r"(?:--\s+)?(?=\S)",
        re.IGNORECASE,
    ),
    # xargs [opts] <cmd>
    re.compile(
        r"^(?:/?[A-Za-z0-9_.-]+/)*xargs(?:\.exe)?\s+"
        r"(?:(?:-[0rtpxo]+|--(?:null|no-run-if-empty|verbose|interactive)|(?:-[InLPdsEa]|--replace|--max-args|--max-lines|--max-procs|--delimiter)\s*\S+|--(?:replace|max-args|max-lines|max-procs|delimiter|eof)=\S+)\s+){0,10}"
        r"(?:--\s+)?(?=\S)",
        re.IGNORECASE,
    ),
    # 其余基础透明前缀包装器
    re.compile(
        r"^(?:/?[A-Za-z0-9_.-]+/)*(?:exec(?:\s+-[cl]|\s+-a\s+\S+){0,4}|nohup|setsid(?:\s+-[wcf]){0,3}|time(?:\s+-[pv]){0,2}|command(?:\s+-[pvV]){0,2}|builtin|busybox|toybox)\s+(?=\S)",
        re.IGNORECASE,
    ),
)

# find ... -exec / -execdir / -ok / -okdir 内嵌子命令提取正则
_FIND_EXEC_EXTRACT_RE = re.compile(
    r"(?:^|[\n;|&])\s*(?:/?[A-Za-z0-9_.-]+/)*find(?:\.exe)?\b[^\n]{0,256}?-(?:exec|execdir|ok|okdir)\s+([^\n]{1,512}?)(?:\s+\\?;|\s+\+|$)",
    re.IGNORECASE,
)

# Python AST 静态审计禁止导入的底层/提权模块
_FORBIDDEN_PYTHON_MODULES: frozenset[str] = frozenset(
    {
        "ctypes",
        "_ctypes",
        "win32api",
        "win32con",
        "win32process",
        "win32security",
        "win32service",
        "win32job",
        "_winapi",
        "pty",
    }
)

# Python AST 静态审计敏感路径/凭据特征
_PYTHON_AST_SENSITIVE_STR_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(r"(?:^|[\s/\\:'\"])app\.db(?:-wal|-shm)?(?=$|[\s'\"])", re.IGNORECASE),
        "Python 脚本禁止访问主数据库 app.db",
    ),
    (
        re.compile(r"(?:^|[\s/\\:'\"])\.master\.key(?=$|[\s'\"])", re.IGNORECASE),
        "Python 脚本禁止访问主加密密钥文件 .master.key",
    ),
    (
        re.compile(r"(?:^|[\s/\\])\.ssh(?:/|\\|$)|\b(?:id_rsa|id_ed25519|id_ecdsa|authorized_keys)\b", re.IGNORECASE),
        "Python 脚本禁止访问 SSH 密钥目录或私钥文件",
    ),
    (
        re.compile(r"(?:^|[\s'\"])/+(?:private/)?etc/(?:passwd|shadow|sudoers)\b", re.IGNORECASE),
        "Python 脚本禁止访问系统敏感账户文件",
    ),
    (
        re.compile(
            r"\b(?:169\.254\.169\.254|100\.100\.100\.200|metadata\.google\.internal|fd00:ec2::254)\b",
            re.IGNORECASE,
        ),
        "Python 脚本禁止访问云实例元数据服务（IMDS）",
    ),
)

_PYTHON_AST_BACK_ESCAPE_RE = re.compile(
    r"backagentworkspace|(?:\.\.[/\\])+back[\w*?.-]*|(?:\.\.[/\\])+card\.yaml",
    re.IGNORECASE,
)

_PYTHON_AST_DANGEROUS_RMTREE_RE = re.compile(
    r"^(?:/+|~(?:/.*)?|[a-z]:[/\\]*|\.\.(?:[/\\].*)?|/+(?:home|root|etc|usr|var|bin|sbin|boot|lib)(?:/.*)?)$",
    re.IGNORECASE,
)

_PYTHON_AST_DANGEROUS_OS_FUNCS: frozenset[str] = frozenset(
    {
        "system",
        "popen",
        "execl",
        "execle",
        "execlp",
        "execlpe",
        "execv",
        "execve",
        "execvp",
        "execvpe",
        "spawnl",
        "spawnle",
        "spawnlp",
        "spawnlpe",
        "spawnv",
        "spawnve",
        "spawnvp",
        "spawnvpe",
    }
)

_PYTHON_AST_SUBPROCESS_FUNCS: frozenset[str] = frozenset(
    {"Popen", "run", "call", "check_call", "check_output", "getoutput", "getstatusoutput"}
)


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
    cleaned = text.replace("''", "").replace('""', "")
    return cleaned.replace("'", "").replace('"', "")


def _split_top_level_segments(command: str) -> list[tuple[str, str]]:
    """在引号外部按 ; / && / || / | / 换行 切分命令片段，返回 [(segment, trailing_sep), ...]。"""
    parts: list[tuple[str, str]] = []
    buf: list[str] = []
    in_single = False
    in_double = False
    i = 0
    n = len(command)

    while i < n:
        ch = command[i]
        if ch == "\\" and not in_single and i + 1 < n:
            buf.append(ch)
            buf.append(command[i + 1])
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
            i += 1
            continue
        if not in_single and not in_double:
            if command.startswith("&&", i) or command.startswith("||", i):
                parts.append(("".join(buf), command[i : i + 2]))
                buf = []
                i += 2
                continue
            if ch in (";", "|", "\n"):
                parts.append(("".join(buf), ch))
                buf = []
                i += 1
                continue
        buf.append(ch)
        i += 1

    parts.append(("".join(buf), ""))
    return parts


def _extract_leading_command_word(segment: str) -> str:
    """提取命令片段剥离基础环境变量赋值后的首个干净命令名（小写 basename）。"""
    text = segment.lstrip()
    # 跳过前导 VAR=VAL 赋值
    while True:
        m_assign = re.match(r"^[A-Za-z_]\w*=\S*\s+", text)
        if not m_assign:
            break
        text = text[m_assign.end() :]
    if not text:
        return ""
    token = text.split(None, 1)[0]
    # 若命令词包含引号或反斜杠混淆，视为非干净命令词，拒绝当作安全数据命令掩码
    if any(c in token for c in ("'", '"', "\\", "$", "`")):
        return ""
    base = token.replace("\\", "/").rsplit("/", 1)[-1].lower()
    if base.endswith(".exe"):
        base = base[:-4]
    return base


def _mask_safe_segment_quotes(segment: str) -> str:
    """对安全纯文本输出/搜索命令（如 echo/printf/grep）中的独立无害引号参数做正文掩码。"""
    n = len(segment)
    m_head = re.match(r"^\s*(?:[A-Za-z_]\w*=\S*\s+)*\S+", segment)
    if not m_head:
        return segment
    out: list[str] = [segment[: m_head.end()]]
    i = m_head.end()

    while i < n:
        ch = segment[i]
        if ch in ("'", '"'):
            # 1. 不掩码 ANSI-C $'...'、词内拼接（前一个字符不是空白）或紧跟重定向符的目标路径
            prev_char = segment[i - 1] if i > 0 else " "
            prefix_before = segment[:i].rstrip()
            is_redirect_target = bool(prefix_before) and prefix_before[-1] in (">", "<")
            is_ansi_c = i > 0 and segment[i - 1] == "$" and ch == "'"
            if is_ansi_c or not prev_char.isspace() or is_redirect_target:
                out.append(ch)
                i += 1
                continue

            # 2. 扫描匹配闭合引号
            quote_char = ch
            j = i + 1
            closed = False
            while j < n:
                if quote_char == '"' and segment[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if segment[j] == quote_char:
                    closed = True
                    break
                j += 1

            if not closed:
                out.append(segment[i:])
                break

            # 3. 闭合引号后必须是行尾或空白（防止 "/"e"tc" 类拼接伪装）
            after_char = segment[j + 1] if j + 1 < n else " "
            if not after_char.isspace():
                out.append(segment[i : j + 1])
                i = j + 1
                continue

            inner = segment[i + 1 : j]
            # 4. 双引号内若包含命令替换或变量展开，保留原样受检，绝不掩码
            if quote_char == '"' and ("$(" in inner or "`" in inner or "${" in inner):
                out.append(segment[i : j + 1])
            else:
                out.append('""')
            i = j + 1
            continue

        out.append(ch)
        i += 1

    return "".join(out)


def _mask_safe_quoted_literals(command: str) -> str:
    """借鉴 hermes-agent 引号正文掩码策略：避免误杀 echo "rm -rf /" 类无害文本，同时绝不放过管道执行与拼接绕过。"""
    segments = _split_top_level_segments(command)
    rebuilt: list[str] = []
    total = len(segments)

    for idx, (seg, sep) in enumerate(segments):
        # 检查是否通过管道直接送给执行器/解码器/xargs 消费
        piped_to_executor = False
        if sep == "|" and idx + 1 < total:
            # 沿连续管道往后检查是否存在危险消费节点（例如 echo xxx | base64 -d | sh）
            for next_idx in range(idx + 1, total):
                next_seg, next_sep = segments[next_idx]
                next_cmd = _extract_leading_command_word(next_seg)
                # 若下游是包装器（如 env/timeout/xargs 等），一律视作不可掩码
                if next_cmd in _PIPE_EXEC_CONSUMERS or next_cmd in (
                    "env",
                    "timeout",
                    "nice",
                    "stdbuf",
                    "flock",
                    "exec",
                    "nohup",
                    "setsid",
                    "sudo",
                    "busybox",
                    "toybox",
                ):
                    piped_to_executor = True
                    break
                if next_sep != "|":
                    break

        cmd_word = _extract_leading_command_word(seg)
        if not piped_to_executor and cmd_word in _SAFE_LITERAL_DATA_COMMANDS:
            rebuilt.append(_mask_safe_segment_quotes(seg))
        else:
            rebuilt.append(seg)
        rebuilt.append(sep)

    return "".join(rebuilt)


def _unwrap_single_command(segment: str) -> str:
    """对单条命令片段递归剥离包装器（timeout/nice/xargs/stdbuf/flock/env -S 等），最多 16 轮。"""
    current = segment.strip()
    for _ in range(16):
        changed = False
        for pattern in _WRAPPER_UNWRAP_PATTERNS:
            match = pattern.match(current)
            if match:
                current = current[match.end() :].lstrip()
                changed = True
                break
        if not changed:
            break
    return current


def _unwrap_command_wrappers(text: str) -> str:
    """对整段标准化命令执行包装器递归剥离，并提取 find -exec/-execdir/-ok 内嵌命令一并受检。"""
    extracted_lines: list[str] = []

    # 1. 对每个顶层命令片段递归剥离包装器
    segments = _split_top_level_segments(text)
    unwrapped_parts: list[str] = []
    for seg, sep in segments:
        unwrapped_seg = _unwrap_single_command(seg)
        unwrapped_parts.append(unwrapped_seg)
        if sep:
            unwrapped_parts.append(" " + sep + " " if sep != "\n" else "\n")
    unwrapped_text = "".join(unwrapped_parts)
    if unwrapped_text != text:
        extracted_lines.append(unwrapped_text)

    # 2. 提取 find ... -exec / -execdir / -ok / -okdir 内嵌命令并同样递归剥离
    for match in _FIND_EXEC_EXTRACT_RE.finditer(text):
        inner_cmd = match.group(1).strip()
        if inner_cmd:
            extracted_lines.append(_unwrap_single_command(inner_cmd))

    # 3. 提取管道中 xargs 搭配删除或解释器的高危组合
    for idx, (seg, sep) in enumerate(segments):
        if sep == "|" and idx + 1 < len(segments):
            next_seg = segments[idx + 1][0].strip()
            if re.match(r"^(?:/?[A-Za-z0-9_.-]+/)*xargs(?:\.exe)?\b", next_seg, re.IGNORECASE):
                inner_xargs = _unwrap_single_command(next_seg)
                # 若上游喂入 / 或 ~ 等且 xargs 后接 rm，将替换占位符（{} 或 -I 指定串）替换为 / 以触发硬底线检查
                if re.search(r"(?:^|\s)(?:/+|~|[a-z]:/)(?:\s|$)", seg, re.IGNORECASE) and re.match(
                    r"^rm(?:\.exe)?\b", inner_xargs, re.IGNORECASE
                ):
                    m_replace = re.search(r"(?:-I|--replace=)\s*(\S+)", next_seg)
                    placeholder = m_replace.group(1) if m_replace else "{}"
                    if placeholder and placeholder in inner_xargs:
                        extracted_lines.append(inner_xargs.replace(placeholder, "/"))
                    else:
                        extracted_lines.append(f"{inner_xargs} /")
                else:
                    extracted_lines.append(inner_xargs)

    if not extracted_lines:
        return text
    return text + "\n" + "\n".join(extracted_lines)


def _build_normalized_command_variants(command: str) -> tuple[str, str]:
    """构造抗混淆标准化检测变体（含引号正文掩码、跨行管道折叠、包装器递归剥离及 POSIX/Windows 双视图）。"""
    # 1. 展开 ANSI-C $'...' 转义
    stage = _expand_ansi_c_quotes(command)
    # 2. 剥离 ANSI 终端控制序列与 NUL 字节，并做 Unicode NFKC 归一（防全角字符绕过）
    stage = _ANSI_ESCAPE_RE.sub("", stage).replace("\x00", "")
    stage = unicodedata.normalize("NFKC", stage)
    # 3. 折叠反斜杠续行符与管道符跨行续行（防 curl ... |\n sh、base64 -d |\n bash 绕过）
    stage = re.sub(r"\\\r?\n", "", stage)
    stage = re.sub(r"\|\s*\r?\n\s*", "| ", stage)
    # 4. 对安全数据输出命令的无害引号正文做掩码（如 echo "rm -rf /"）
    stage = _mask_safe_quoted_literals(stage)
    # 5. 折叠宿主机真实 HOME / USERPROFILE 绝对路径为 ~（防绕过 ~/.ssh 与 rm $HOME 规则）
    for env_key in ("HOME", "USERPROFILE"):
        host_home = os.environ.get(env_key, "").strip()
        if host_home and len(host_home) >= 3:
            home_norm = host_home.rstrip("/\\")
            home_posix = home_norm.replace("\\", "/")
            stage = re.sub(re.escape(home_norm), "~", stage, flags=re.IGNORECASE)
            if home_posix != home_norm:
                stage = re.sub(re.escape(home_posix), "~", stage, flags=re.IGNORECASE)

    # 6. 将 $IFS / ${IFS...} 折叠为空格
    stage = re.sub(r"\$\{?IFS(?::[^}]*)?\}?", " ", stage)

    # 变体 A：POSIX 视图——全局剥离字符级反斜杠插值（r\m、\r\m、s\u\d\o、/e\t\c）、剥离引号拼接并递归剥离包装器
    posix_view = re.sub(r"\\([A-Za-z0-9_./-])", r"\1", stage)
    posix_view = _strip_inline_quotes(posix_view)
    posix_view = _unwrap_command_wrappers(posix_view)

    # 变体 B：Windows 路径折叠视图——先将反斜杠统一转正斜杠，保留驱动器根目录 C:\ -> C:/ 与子路径语义，并递归剥离包装器
    win_view = stage.replace("\\", "/")
    win_view = _strip_inline_quotes(win_view)
    win_view = _unwrap_command_wrappers(win_view)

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
        # 角色越权保护：MainAgent 与只读影子角色严禁在命令中触及 BackAgentWorkSpace 或相对通配符穿越
        if caller_role in (AgentRole.MAIN, AgentRole.SHADOW_COMPACTOR):
            if _BACK_WORKSPACE_ACCESS_RE.search(variant):
                raise DangerousCommandError(
                    f"角色 {caller_role.value} 严禁通过脚本或 Shell 访问 BackAgentWorkSpace"
                )
            if _RELATIVE_ESCAPE_GLOB_RE.search(variant):
                raise DangerousCommandError(
                    f"角色 {caller_role.value} 严禁使用相对路径通配符或上级目录访问隔离工作区或敏感资产"
                )

        # 第一层：不可绕过硬底线规则
        for pattern, reason in HARDLINE_PATTERNS:
            if pattern.search(variant):
                raise DangerousCommandError(reason)

        # 第二层：系统红线与高危命令规则
        for pattern, reason in DANGEROUS_COMMAND_PATTERNS:
            if pattern.search(variant):
                raise DangerousCommandError(reason)


def _eval_static_str(node: ast.AST | None) -> str | None:
    """尽力对 AST 节点做无副作用静态字符串求值（支持常量、f-string 与字符串加号拼接）。"""
    if node is None:
        return None
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        parts: list[str] = []
        for val in node.values:
            if isinstance(val, ast.Constant) and isinstance(val.value, str):
                parts.append(val.value)
            else:
                parts.append("{expr}")
        return "".join(parts)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = _eval_static_str(node.left)
        right = _eval_static_str(node.right)
        if left is not None and right is not None:
            return left + right
    return None


def _eval_static_str_sequence(node: ast.AST | None) -> list[str] | None:
    """尽力对 AST 列表/元组节点提取静态字符串序列。"""
    if not isinstance(node, (ast.List, ast.Tuple)):
        return None
    items: list[str] = []
    for elem in node.elts:
        val = _eval_static_str(elem)
        if val is None:
            return None
        items.append(val)
    return items


def _check_python_str_literal(value: str, *, caller_role: AgentRole) -> None:
    """校验 Python 源码中的静态字符串是否引用主库、主密钥、宿主机凭据或越权工作区。"""
    if not value:
        return
    if caller_role in (AgentRole.MAIN, AgentRole.SHADOW_COMPACTOR):
        if _PYTHON_AST_BACK_ESCAPE_RE.search(value):
            raise DangerousCommandError(
                f"Python 脚本越权：角色 {caller_role.value} 严禁访问 BackAgentWorkSpace 或 card.yaml"
            )
    for pattern, reason in _PYTHON_AST_SENSITIVE_STR_PATTERNS:
        if pattern.search(value):
            raise DangerousCommandError(reason)


def audit_python_script(source: str, *, caller_role: AgentRole = AgentRole.MAIN) -> None:
    """对 Skill 的 .py 脚本执行轻量 AST 静态安全审计，拦截明显逃逸、提权与破坏性调用。"""
    if not isinstance(source, str):
        raise DangerousCommandError("Python 脚本内容必须是字符串")
    if "\x00" in source:
        raise DangerousCommandError("Python 脚本包含非法 NUL 字节，已拒绝")
    for ch in source:
        if ch in _INVISIBLE_OR_BIDI_CHARS:
            raise DangerousCommandError(
                f"Python 脚本包含不可见/BiDi/Unicode TAG 隐藏字符（U+{ord(ch):04X}），已拒绝"
            )

    try:
        tree = ast.parse(source)
    except SyntaxError:
        # 语法损坏时仍执行静态敏感路径保底扫描，防止逃逸文本绕过
        _check_python_str_literal(source, caller_role=caller_role)
        return

    # 追踪模块别名与直接导入的函数别名
    module_aliases: dict[str, str] = {}
    func_aliases: dict[str, tuple[str, str]] = {}

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root_mod = alias.name.split(".", 1)[0]
                if root_mod in _FORBIDDEN_PYTHON_MODULES or alias.name in _FORBIDDEN_PYTHON_MODULES:
                    raise DangerousCommandError(f"Python 脚本禁止导入高危底层/提权模块: {alias.name}")
                bound_name = alias.asname or root_mod
                module_aliases[bound_name] = alias.name
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            root_mod = mod.split(".", 1)[0]
            if root_mod in _FORBIDDEN_PYTHON_MODULES or mod in _FORBIDDEN_PYTHON_MODULES:
                raise DangerousCommandError(f"Python 脚本禁止导入高危底层/提权模块: {mod}")
            for alias in node.names:
                bound_name = alias.asname or alias.name
                func_aliases[bound_name] = (mod, alias.name)

    def _resolve_call_target(func_node: ast.AST) -> tuple[str | None, str | None]:
        """解析函数调用目标为 (module_name, func_name)。"""
        if isinstance(func_node, ast.Name):
            if func_node.id in func_aliases:
                return func_aliases[func_node.id]
            return None, func_node.id
        if isinstance(func_node, ast.Attribute) and isinstance(func_node.value, ast.Name):
            base_mod = module_aliases.get(func_node.value.id, func_node.value.id)
            return base_mod, func_node.attr
        return None, None

    for node in ast.walk(tree):
        # 1. 静态字符串字面量与拼接扫描
        if isinstance(node, (ast.Constant, ast.JoinedStr, ast.BinOp)):
            s_val = _eval_static_str(node)
            if s_val:
                _check_python_str_literal(s_val, caller_role=caller_role)

        if not isinstance(node, ast.Call):
            continue

        mod_name, func_name = _resolve_call_target(node.func)

        # 2. 动态导入 __import__ / importlib.import_module 拦截高危模块
        if (mod_name is None and func_name == "__import__") or (
            mod_name == "importlib" and func_name == "import_module"
        ):
            target_mod = _eval_static_str(node.args[0]) if node.args else None
            if target_mod is None:
                raise DangerousCommandError("Python 脚本禁止动态计算模块名调用 __import__/import_module")
            if target_mod.split(".", 1)[0] in _FORBIDDEN_PYTHON_MODULES:
                raise DangerousCommandError(f"Python 脚本禁止动态导入高危模块: {target_mod}")

        # 3. 拦截反射获取高危执行函数（如 getattr(os, "system")）
        if mod_name is None and func_name == "getattr" and len(node.args) >= 2:
            attr_str = _eval_static_str(node.args[1])
            if attr_str in _PYTHON_AST_DANGEROUS_OS_FUNCS or attr_str in _PYTHON_AST_SUBPROCESS_FUNCS:
                raise DangerousCommandError(f"Python 脚本禁止通过 getattr 反射获取高危执行函数: {attr_str}")

        # 4. os.system / os.popen / os.exec* / os.spawn* 审计
        if mod_name == "os" and func_name in _PYTHON_AST_DANGEROUS_OS_FUNCS:
            cmd_arg = _eval_static_str(node.args[0]) if node.args else None
            if cmd_arg is None:
                raise DangerousCommandError(
                    f"Python 脚本禁止使用动态拼接参数调用 os.{func_name} 执行外部命令"
                )
            validate_shell_command(cmd_arg, caller_role=caller_role)
            if func_name in ("system", "popen"):
                # 即使未命中黑名单，仍拦截直接通过 os.system/popen 调用 shell 解释器逃逸
                if re.match(
                    r"^\s*(?:/?[A-Za-z0-9_.-]+/)*(?:sh|bash|zsh|cmd|cmd\.exe|powershell|pwsh)\b",
                    cmd_arg,
                    re.IGNORECASE,
                ):
                    raise DangerousCommandError(f"Python 脚本禁止通过 os.{func_name} 派生交互或子 Shell")

        # 5. os.kill(-1, ...) 全进程查杀拦截
        if mod_name == "os" and func_name == "kill" and node.args:
            pid_node = node.args[0]
            if (
                isinstance(pid_node, ast.UnaryOp)
                and isinstance(pid_node.op, ast.USub)
                and isinstance(pid_node.operand, ast.Constant)
                and pid_node.operand.value == 1
            ):
                raise DangerousCommandError("Python 脚本禁止调用 os.kill(-1, ...) 查杀全部进程")

        # 6. subprocess.Popen / run / call / check_output 审计
        if mod_name == "subprocess" and func_name in _PYTHON_AST_SUBPROCESS_FUNCS:
            args_node = node.args[0] if node.args else None
            shell_true = False
            for kw in node.keywords:
                if kw.arg == "args" and args_node is None:
                    args_node = kw.value
                elif kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
                    shell_true = True

            static_cmd = _eval_static_str(args_node)
            static_seq = _eval_static_str_sequence(args_node)
            if static_cmd is not None:
                validate_shell_command(static_cmd, caller_role=caller_role)
            elif static_seq is not None and static_seq:
                joined = " ".join(static_seq)
                validate_shell_command(joined, caller_role=caller_role)
                exe_base = static_seq[0].replace("\\", "/").rsplit("/", 1)[-1].lower()
                if exe_base in ("sh", "bash", "zsh", "dash", "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe"):
                    for sub_arg in static_seq[1:]:
                        if sub_arg.strip() and not sub_arg.startswith(("-", "/")):
                            validate_shell_command(sub_arg, caller_role=caller_role)
            elif shell_true or func_name in ("Popen", "getoutput", "getstatusoutput"):
                raise DangerousCommandError(
                    f"Python 脚本禁止通过 subprocess.{func_name} 执行不可静态审计的动态外部命令"
                )

        # 7. asyncio.create_subprocess_shell 审计
        if mod_name == "asyncio" and func_name == "create_subprocess_shell":
            cmd_arg = _eval_static_str(node.args[0]) if node.args else None
            if cmd_arg is None:
                raise DangerousCommandError("Python 脚本禁止动态调用 asyncio.create_subprocess_shell")
            validate_shell_command(cmd_arg, caller_role=caller_role)

        # 8. shutil.rmtree 高危目录拦截
        if mod_name == "shutil" and func_name == "rmtree" and node.args:
            target_str = _eval_static_str(node.args[0])
            if target_str is not None:
                norm_target = target_str.strip().replace("\\", "/")
                if _PYTHON_AST_DANGEROUS_RMTREE_RE.match(norm_target):
                    raise DangerousCommandError(f"Python 脚本禁止调用 shutil.rmtree 递归删除敏感目录: {target_str}")

        # 9. eval / exec 高危载荷拦截
        if mod_name is None and func_name in ("eval", "exec") and node.args:
            code_str = _eval_static_str(node.args[0])
            if code_str is not None:
                _check_python_str_literal(code_str, caller_role=caller_role)
                if re.search(
                    r"\b(?:ctypes|os\.system|os\.popen|subprocess|__import__|shutil\.rmtree)\b",
                    code_str,
                ):
                    raise DangerousCommandError(f"Python 脚本禁止通过 {func_name}() 动态执行高危代码")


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


def _resolve_default_uv_cache_dir(sandbox_home: Path) -> Path:
    """将 UV_CACHE_DIR 固定隔离在沙箱目录内，严禁暴露或投毒宿主机用户缓存目录。"""
    return (sandbox_home / "uv-cache").resolve()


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
        else _resolve_default_uv_cache_dir(home_dir)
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


def _create_win32_job_and_assign(pid: int) -> object | None:
    """在 Windows 上创建启用 KILL_ON_JOB_CLOSE 的 Win32 Job Object 并绑定目标进程。"""
    if sys.platform != "win32" or not win32api or not win32con or not win32job or not pywintypes:
        return None
    job = None
    try:
        job = win32job.CreateJobObject(None, "")
        extended_info = win32job.QueryInformationJobObject(
            job, win32job.JobObjectExtendedLimitInformation
        )
        extended_info["BasicLimitInformation"]["LimitFlags"] |= (
            win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        )
        win32job.SetInformationJobObject(
            job, win32job.JobObjectExtendedLimitInformation, extended_info
        )
        proc_handle = win32api.OpenProcess(
            win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE, False, pid
        )
        if not proc_handle:
            raise pywintypes.error(0, "OpenProcess", "无法打开目标进程句柄")
        try:
            win32job.AssignProcessToJobObject(job, proc_handle)
        finally:
            win32api.CloseHandle(proc_handle)
        return job
    except Exception as exc:
        logger.debug("创建或绑定 Win32 Job Object 失败 (pid=%s)，将降级使用 taskkill 兜底: %s", pid, exc)
        if job is not None:
            _close_win32_job(job)
        return None


def _close_win32_job(job: object | None) -> None:
    """安全关闭 Win32 Job Object 句柄（容忍重复关闭或已退出）。"""
    if job is None or sys.platform != "win32" or not win32api or not pywintypes:
        return
    with suppress(Exception):
        win32api.CloseHandle(job)


async def _read_stream_bounded(
    stream: asyncio.StreamReader | None,
    *,
    capture_cap: int = _MAX_IN_MEMORY_CAPTURE_BYTES,
    secrets: Sequence[str] = (),
) -> bytes:
    """流式前置脱敏并有界读取子进程管道：在 2MB 截断前即通过滑动重叠窗完成脱敏，防密钥跨块/跨截断点劈裂。"""
    if stream is None:
        return b""

    head_limit = int(capture_cap * 0.4)
    tail_limit = capture_cap - head_limit
    head_buf = bytearray()
    tail_buf = bytearray()
    overflowed = False

    def _append_bounded(data: bytes) -> None:
        nonlocal overflowed, head_buf, tail_buf
        if not data:
            return
        if not overflowed:
            if len(head_buf) + len(data) <= capture_cap:
                head_buf.extend(data)
            else:
                overflowed = True
                combined = bytes(head_buf) + data
                head_buf = bytearray(combined[:head_limit])
                tail_buf = bytearray(combined[-tail_limit:])
        else:
            tail_buf.extend(data)
            if len(tail_buf) > tail_limit:
                del tail_buf[: len(tail_buf) - tail_limit]

    # 滑动重叠窗长度：足以覆盖已知最长秘钥与常见 Bearer/sk-/AIza 等正则秘钥，防跨 4KB 边界劈裂
    max_secret_len = max((len(s) for s in secrets if s), default=0)
    overlap_chars = max(256, max_secret_len + 64)
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    pending_text = ""

    while True:
        chunk = await stream.read(_STREAM_READ_CHUNK_SIZE)
        if not chunk:
            break
        decoded = decoder.decode(chunk, final=False)
        if not decoded:
            continue
        window = scrub_secrets(pending_text + decoded, secrets)
        if len(window) > overlap_chars:
            flush_part = window[:-overlap_chars]
            pending_text = window[-overlap_chars:]
            _append_bounded(flush_part.encode("utf-8", errors="replace"))
        else:
            pending_text = window

    # 刷出增量解码器尾字节与滑动窗剩余内容，执行最终一次脱敏
    tail_decoded = decoder.decode(b"", final=True)
    final_clean = scrub_secrets(pending_text + tail_decoded, secrets)
    if final_clean:
        _append_bounded(final_clean.encode("utf-8", errors="replace"))

    if not overflowed:
        return bytes(head_buf)
    return bytes(head_buf) + b"\n... [stream capped] ...\n" + bytes(tail_buf)


async def _kill_process_tree(
    proc: asyncio.subprocess.Process,
    *,
    job_handle: object | None = None,
) -> None:
    """跨平台强杀独立进程组及其整棵子进程树（Windows 优先 Win32 Job Object，降级 taskkill；POSIX killpg）。"""
    pid = proc.pid

    if os.name == "nt":
        terminated_via_job = False
        if job_handle is not None and win32job is not None:
            try:
                with suppress(Exception):
                    win32job.TerminateJobObject(job_handle, 1)
                terminated_via_job = True
            finally:
                _close_win32_job(job_handle)

        if proc.returncode is None and not terminated_via_job and pid is not None:
            # 无 Job Object 或绑定失败时降级通过 taskkill /F /T /PID 清理子进程树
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

    if proc.returncode is not None or pid is None:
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
        extra_secrets_provider: Callable[[], Iterable[str]] | None = None,
    ) -> None:
        self.default_timeout_seconds = float(default_timeout_seconds)
        self.max_output_bytes = int(max_output_bytes)
        self.sandbox_home = sandbox_home
        self.uv_cache_dir = uv_cache_dir
        self.extra_secrets_provider = extra_secrets_provider

    def _gather_all_secrets(self, src_env: Mapping[str, str]) -> list[str]:
        """汇总宿主机敏感环境变量值与外部动态密钥提供器（如已解密的供应商 API Key）。"""
        secrets = _collect_host_secret_values(src_env)
        seen = set(secrets)
        if self.extra_secrets_provider is not None:
            try:
                for val in self.extra_secrets_provider():
                    if isinstance(val, str) and len(val) >= 8 and val not in seen:
                        seen.add(val)
                        secrets.append(val)
            except Exception as exc:
                logger.warning("调用 extra_secrets_provider 收集脱敏密钥失败: %s", exc)
        return secrets

    async def _exec_sandboxed(
        self,
        *,
        argv: Sequence[str],
        cwd: Path,
        allowed_env: Sequence[str],
        timeout_seconds: float | None,
        extra_env_source: Mapping[str, str] | None,
        abort_event: asyncio.Event | None = None,
    ) -> ScriptRunResult:
        """在锁死 cwd、隔离环境、独立进程组/Job Object、流式前置脱敏与超时/中止强杀护栏下执行子进程（严禁 shell=True）。"""
        if abort_event is not None and abort_event.is_set():
            raise asyncio.CancelledError("脚本执行在启动前已收到中止信号")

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
        all_secrets = self._gather_all_secrets(src_env)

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
        job_handle = _create_win32_job_and_assign(proc.pid) if (os.name == "nt" and proc.pid) else None

        stdout_task = asyncio.create_task(_read_stream_bounded(proc.stdout, secrets=all_secrets))
        stderr_task = asyncio.create_task(_read_stream_bounded(proc.stderr, secrets=all_secrets))
        timed_out = False

        async def _cleanup_on_abort() -> None:
            """受 shield 保护的完整终止清理：强杀进程树并取消回收流读取任务。"""
            nonlocal job_handle
            handle = job_handle
            job_handle = None
            try:
                await _kill_process_tree(proc, job_handle=handle)
            finally:
                for task in (stdout_task, stderr_task):
                    if not task.done():
                        task.cancel()
                await asyncio.gather(stdout_task, stderr_task, return_exceptions=True)

        try:
            if abort_event is None:
                try:
                    await asyncio.wait_for(proc.wait(), timeout=effective_timeout)
                except TimeoutError:
                    timed_out = True
                    handle = job_handle
                    job_handle = None
                    await asyncio.shield(_kill_process_tree(proc, job_handle=handle))
            else:
                wait_proc_task = asyncio.create_task(proc.wait())
                wait_abort_task = asyncio.create_task(abort_event.wait())
                try:
                    done, pending = await asyncio.wait(
                        {wait_proc_task, wait_abort_task},
                        timeout=effective_timeout,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for pending_task in pending:
                        pending_task.cancel()
                    if pending:
                        await asyncio.gather(*pending, return_exceptions=True)

                    if not done:
                        timed_out = True
                        handle = job_handle
                        job_handle = None
                        await asyncio.shield(_kill_process_tree(proc, job_handle=handle))
                    elif wait_abort_task in done and wait_proc_task not in done:
                        raise asyncio.CancelledError("脚本执行已收到中止信号")
                except BaseException:
                    for t in (wait_proc_task, wait_abort_task):
                        if not t.done():
                            t.cancel()
                    await asyncio.gather(wait_proc_task, wait_abort_task, return_exceptions=True)
                    raise
        except asyncio.CancelledError:
            # 响应用户 Abort / 协程取消：在 asyncio.shield 保护下确保彻底杀灭子进程树后再重抛
            await asyncio.shield(_cleanup_on_abort())
            raise
        finally:
            if job_handle is not None:
                _close_win32_job(job_handle)
                job_handle = None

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

        # 流读取阶段已完成流式前置脱敏，此处再做一次终态兜底扫描确保零漏网
        stdout_text = scrub_secrets(raw_out.decode("utf-8", errors="replace"), all_secrets)
        stderr_text = scrub_secrets(raw_err.decode("utf-8", errors="replace"), all_secrets)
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
        abort_event: asyncio.Event | None = None,
    ) -> ScriptRunResult:
        """执行 Skill 的 L3 脚本（.py 走 AST 审计 + uv --no-project --script；.sh 先全量过危险命令黑名单）。"""
        abs_script_path = resolve_l3_script(skill, script_rel_path)

        safe_args: list[str] = []
        for arg in args:
            arg_str = str(arg)
            if "\x00" in arg_str:
                raise DangerousCommandError("脚本参数包含非法 NUL 字节")
            if caller_role in (AgentRole.MAIN, AgentRole.SHADOW_COMPACTOR):
                if _BACK_WORKSPACE_ACCESS_RE.search(arg_str) or _RELATIVE_ESCAPE_GLOB_RE.search(arg_str):
                    raise DangerousCommandError(
                        f"角色 {caller_role.value} 禁止在脚本参数中引用 BackAgentWorkSpace 或越权路径"
                    )
            safe_args.append(arg_str)

        suffix = abs_script_path.suffix.lower()
        if suffix == ".py":
            script_text = abs_script_path.read_bytes().decode("utf-8-sig")
            audit_python_script(script_text, caller_role=caller_role)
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
            abort_event=abort_event,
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
        abort_event: asyncio.Event | None = None,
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
            abort_event=abort_event,
        )
