"""MCP 常驻连接池：支持 stdio 与 Streamable HTTP 双协议、热重载与 Per-Server Owner Task 隔离。"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
import threading
import time
from collections import deque
from collections.abc import Callable, Mapping
from contextlib import AsyncExitStack, suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, TextIO

import httpx2
from mcp import Client, MCPError, StdioServerParameters, types
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamable_http_client
from mcp.types.jsonrpc import CONNECTION_CLOSED, INVALID_REQUEST, REQUEST_TIMEOUT
from pydantic import BaseModel, Field

from app.sandbox.image_schema import detect_image_input_params, detect_strength_param
from app.sandbox.script_runner import is_sensitive_env_var, truncate_output_head_tail

logger = logging.getLogger(__name__)

# 序列化返回给前端时的敏感凭据脱敏占位符
REDACTED_SECRET_PLACEHOLDER = "***"

# 单次 MCP 工具文本返回默认最大字节数（32KB，超出执行 40/60 头尾截断保护）
DEFAULT_MAX_TOOL_RESULT_BYTES = 32 * 1024

# 连续超时触发自动重连的默认阈值
DEFAULT_CONSECUTIVE_TIMEOUT_THRESHOLD = 3

# 无法连接时最大连续重试次数（首次连接失败后再重试 3 次，均失败则自动禁用服务）
DEFAULT_MAX_CONNECT_RETRIES = 3

# 重试退避步长（秒）
DEFAULT_CONNECT_BACKOFF_STEPS: tuple[float, ...] = (1.0, 2.0, 5.0)

# stdio 子进程独立 errlog 环形缓冲上限（最多保留 200 行，单行截断 2048 字符）
_STDIO_ERRLOG_MAX_LINES = 200
_STDIO_ERRLOG_MAX_LINE_CHARS = 2048

# 判定 env / headers 键名是否属于敏感凭据的特征片段（全大写匹配）
_SENSITIVE_KEY_TOKENS: tuple[str, ...] = (
    "TOKEN",
    "SECRET",
    "KEY",
    "PASS",
    "AUTH",
    "CREDENTIAL",
    "COOKIE",
    "JWT",
    "BEARER",
    "PRIVATE",
    "SIGNATURE",
)

# 判定 HTTP 请求头是否明确携带认证凭据的小写键名集合
_SENSITIVE_HEADER_NAMES_LOWER: frozenset[str] = frozenset(
    {
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
        "x-api-key",
        "api-key",
        "apikey",
        "x-auth-token",
    }
)

# 判定明文值本身呈现凭据形态的正则
_SENSITIVE_VALUE_RE = re.compile(
    r"(?i)(?:^\s*(?:Bearer|Basic|Token)\s+\S+"
    r"|\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}"
    r"|\bAIza[0-9A-Za-z_-]{12,}"
    r"|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}"
    r"|\bAKIA[0-9A-Z]{12,})"
)


def _is_sensitive_env_entry(key: str, value: str) -> bool:
    """判断单个 MCP env 配置项是否包含需脱敏的明文敏感凭据（保留空串与 env: 引用占位）。"""
    val = str(value or "")
    stripped = val.strip()
    if not stripped or stripped.startswith("env:"):
        return False
    upper_key = key.strip().upper()
    if is_sensitive_env_var(upper_key):
        return True
    if any(tok in upper_key for tok in _SENSITIVE_KEY_TOKENS):
        return True
    return bool(_SENSITIVE_VALUE_RE.search(stripped))


def _is_sensitive_header_entry(key: str, value: str) -> bool:
    """判断单个 MCP HTTP 请求头是否包含需脱敏的明文敏感凭据（保留空串与 env: 引用占位）。"""
    val = str(value or "")
    stripped = val.strip()
    if not stripped or stripped.startswith("env:"):
        return False
    lower_key = key.strip().lower()
    if lower_key in _SENSITIVE_HEADER_NAMES_LOWER:
        return True
    upper_key = key.strip().upper()
    if any(tok in upper_key for tok in _SENSITIVE_KEY_TOKENS):
        return True
    return bool(_SENSITIVE_VALUE_RE.search(stripped))


def _mask_secret_mapping(
    raw_map: Mapping[str, str],
    checker: Callable[[str, str], bool],
) -> tuple[dict[str, str], bool]:
    """对字典中的敏感值做掩码脱敏，保留键名并返回 (脱敏后字典, 是否存在敏感项)。"""
    masked: dict[str, str] = {}
    has_secret = False
    for k, v in raw_map.items():
        if checker(k, v):
            masked[k] = REDACTED_SECRET_PLACEHOLDER
            has_secret = True
        else:
            masked[k] = str(v)
    return masked, has_secret


def _create_http_client(
    *,
    headers: dict[str, str] | None,
    timeout: float,
    sse_read_timeout: float,
) -> httpx2.AsyncClient:
    """构造 MCP Streamable HTTP 客户端，优先兼容官方辅助工厂并在缺失私有模块时安全回退。"""
    timeout_obj = httpx2.Timeout(timeout, read=sse_read_timeout)
    try:
        from mcp.shared._httpx_utils import create_mcp_http_client  # type: ignore[import-not-found]

        return create_mcp_http_client(headers=headers, timeout=timeout_obj)
    except Exception as exc:
        logger.debug("回退使用 httpx2.AsyncClient 构造 MCP HTTP 客户端（未依赖 mcp 私有工具）: %s", exc)
        kwargs: dict[str, Any] = {"timeout": timeout_obj}
        if headers is not None:
            kwargs["headers"] = headers
        return httpx2.AsyncClient(**kwargs)


class _BoundedStdioErrlog:
    """基于匿名管道与有界环形缓冲的 stdio 子进程独立 stderr 捕获器，杜绝污染主进程 sys.stderr。"""

    def __init__(self, server_id: str, ring_buffer: deque[str]) -> None:
        self.server_id = server_id
        self._ring = ring_buffer
        self._stderr_logger = logging.getLogger(f"app.sandbox.mcp.stderr.{server_id}")
        self._read_file: TextIO | None = None
        self._write_file: TextIO | None = None
        self._thread: threading.Thread | None = None

    def open(self) -> TextIO:
        """创建 OS 管道与后台排空守护线程，返回可传给 stdio_client(errlog=...) 的写端文件对象。"""
        r_fd, w_fd = os.pipe()
        try:
            self._read_file = os.fdopen(r_fd, "r", encoding="utf-8", errors="replace")
            self._write_file = os.fdopen(w_fd, "w", encoding="utf-8", errors="replace")
        except Exception:
            with suppress(OSError):
                os.close(r_fd)
            with suppress(OSError):
                os.close(w_fd)
            raise

        self._thread = threading.Thread(
            target=self._drain_loop,
            name=f"mcp-errlog-{self.server_id}",
            daemon=True,
        )
        self._thread.start()
        return self._write_file

    def _drain_loop(self) -> None:
        """持续排空子进程 stderr 管道写入有界环形缓冲与独立日志器，防止管道写满死锁。"""
        read_fp = self._read_file
        if read_fp is None:
            return
        try:
            for raw_line in read_fp:
                line = raw_line.rstrip("\r\n")
                if len(line) > _STDIO_ERRLOG_MAX_LINE_CHARS:
                    line = line[:_STDIO_ERRLOG_MAX_LINE_CHARS] + "...[truncated]"
                if line:
                    self._ring.append(line)
                    self._stderr_logger.debug("[%s] %s", self.server_id, line)
        except Exception:
            pass
        finally:
            with suppress(Exception):
                read_fp.close()

    def close(self) -> None:
        """关闭写端触发读端 EOF 并回收排空线程与文件句柄。"""
        if self._write_file is not None:
            with suppress(Exception):
                self._write_file.close()
            self._write_file = None
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=1.0)
        self._thread = None
        if self._read_file is not None:
            with suppress(Exception):
                self._read_file.close()
            self._read_file = None


def _format_exception_detail(exc: BaseException) -> str:
    """递归解包 ExceptionGroup / TaskGroup 异常，提取人类可读的底层错误原因。"""
    if isinstance(exc, BaseExceptionGroup):
        parts: list[str] = []
        for sub in exc.exceptions:
            sub_msg = _format_exception_detail(sub)
            if sub_msg and sub_msg not in parts:
                parts.append(sub_msg)
        if parts:
            return "; ".join(parts)
    msg = str(exc).strip()
    return f"{exc.__class__.__name__}: {msg}" if msg else exc.__class__.__name__


class MCPServerConfig(BaseModel):
    """单个外部 MCP Server 配置（读取自 MainWorkSpace/mcp_servers.json）。"""

    transport: Literal["stdio", "streamable_http"] = "stdio"
    enabled: bool = True
    mode: Literal["auto", "legacy"] = "auto"

    # stdio 专属字段
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    cwd: str | None = None

    # streamable_http 专属字段
    url: str | None = None
    headers: dict[str, str] = Field(default_factory=dict)
    timeout: float = 30.0
    sse_read_timeout: float = 300.0

    # 权限、生图工具与单工具停用清单
    expose_to: list[str] = Field(default_factory=lambda: ["main", "back"])
    image_tools: list[str] = Field(default_factory=list)
    disabled_tools: list[str] = Field(default_factory=list)
    read_timeout_seconds: float = 60.0

    # 断连恢复策略：auto_disable（重试满后自动禁用）或 standby_probe（待机低功耗自动探活恢复）
    reconnect_policy: Literal["auto_disable", "standby_probe"] = "auto_disable"
    probe_interval_seconds: float = Field(default=60.0, ge=0.05, le=600.0)


@dataclass(frozen=True)
class MCPExposedTool:
    """对外暴露给 Agent 的命名空间化 MCP 工具定义。"""

    exposed_name: str  # 格式 <server_id>__<raw_name>
    server_id: str
    raw_name: str
    description: str
    input_schema: dict[str, Any]
    expose_to: tuple[str, ...]
    is_image_tool: bool = False


@dataclass
class MCPCallResult:
    """规范化后的 MCP 工具调用结果（提取纯文本、Base64 解码图片字节与结构化数据）。"""

    text: str = ""
    images: list[tuple[bytes, str]] = field(default_factory=list)  # (raw_bytes, mime_type)
    structured_content: Any = None
    is_error: bool = False


class _ServerConnectionActor:
    """单台 MCP Server 的独立所有权后台协程。

    关键设计：anyio TaskGroup / CancelScope 严禁跨 asyncio.Task 退出。
    本类确保 AsyncExitStack 与 Client 的进入与退出永远发生在同一个 Owner Task 内。
    """

    def __init__(
        self,
        server_id: str,
        config: MCPServerConfig,
        *,
        max_consecutive_timeouts: int = DEFAULT_CONSECUTIVE_TIMEOUT_THRESHOLD,
        max_tool_result_bytes: int = DEFAULT_MAX_TOOL_RESULT_BYTES,
        max_connect_retries: int = DEFAULT_MAX_CONNECT_RETRIES,
        backoff_steps: tuple[float, ...] = DEFAULT_CONNECT_BACKOFF_STEPS,
        on_auto_disable: Callable[[_ServerConnectionActor, str, int], Any] | None = None,
    ) -> None:
        self.server_id = server_id
        self.config = config
        self.status: Literal[
            "stopped", "connecting", "connected", "degraded", "standby", "failed"
        ] = "stopped"
        self.last_error: str | None = None
        self.failed_attempts: int = 0
        self.auto_disabled: bool = False
        self.tools: list[MCPExposedTool] = []
        self.recent_stderr: deque[str] = deque(maxlen=_STDIO_ERRLOG_MAX_LINES)
        self.last_probe_at: float = 0.0

        self._client: Client | None = None
        self._stop_event = asyncio.Event()
        self._reconnect_event = asyncio.Event()
        self._tools_refresh_event = asyncio.Event()
        self._probe_now_event = asyncio.Event()
        self._probe_waiters: list[asyncio.Event] = []
        self._initial_attempt_done = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self._call_semaphore = asyncio.Semaphore(16)
        self._consecutive_timeouts = 0
        self._max_consecutive_timeouts = max(1, int(max_consecutive_timeouts))
        self._max_tool_result_bytes = max(256, int(max_tool_result_bytes))
        self._max_connect_retries = max(0, int(max_connect_retries))
        self._backoff_steps = backoff_steps or DEFAULT_CONNECT_BACKOFF_STEPS
        self._on_auto_disable = on_auto_disable

    def start(self) -> None:
        """拉起该 Server 的专属 Owner Task。"""
        if self._task is not None and not self._task.done():
            return
        self._stop_event.clear()
        self._reconnect_event.clear()
        self._tools_refresh_event.clear()
        self._probe_now_event.clear()
        self._probe_waiters.clear()
        self._initial_attempt_done.clear()
        self._task = asyncio.create_task(self._owner_loop(), name=f"mcp-actor-{self.server_id}")

    async def wait_initial_ready(self, timeout: float = 10.0) -> None:
        """等待首次连接尝试完成（成功或首次失败，不永久阻塞服务启动）。"""
        try:
            await asyncio.wait_for(self._initial_attempt_done.wait(), timeout=timeout)
        except TimeoutError:
            logger.warning("MCP Server %s 首次初始化等待超时 (%.1fs)", self.server_id, timeout)

    async def stop(self, timeout: float = 8.0) -> None:
        """向 Owner Task 发送停止信号并等待其在同一协程内安全关闭连接。"""
        self._stop_event.set()
        self._reconnect_event.set()
        self._tools_refresh_event.set()
        self._probe_now_event.set()
        self._notify_probe_waiters()
        if self._task is None:
            self.status = "stopped"
            return
        try:
            await asyncio.wait_for(self._task, timeout=timeout)
        except TimeoutError:
            logger.warning("MCP Server %s 关闭超时，强制取消 Owner Task", self.server_id)
            self._task.cancel()
            try:
                await self._task
            except BaseException:
                pass
        except BaseException:
            pass
        finally:
            self._client = None
            self.tools = []
            self.status = "stopped"

    def _take_probe_waiters(self) -> list[asyncio.Event]:
        """原子取出本轮探活开始前已登记的等待者，避免正在收尾的旧探活误唤醒新等待者。"""
        if not self._probe_waiters:
            return []
        waiters = list(self._probe_waiters)
        self._probe_waiters.clear()
        return waiters

    @staticmethod
    def _notify_waiters(waiters: list[asyncio.Event]) -> None:
        """批量唤醒给定的一组等待者。"""
        for ev in waiters:
            ev.set()

    def _notify_probe_waiters(self) -> None:
        """唤醒当前挂起的全部探活等待者（用于停机或异常收口）。"""
        self._notify_waiters(self._take_probe_waiters())

    async def trigger_probe_now(self, *, wait_timeout: float = 1.2) -> bool:
        """对处于 standby 待机态的服务触发一次即时探活，返回是否已恢复 connected。"""
        if self.status == "connected":
            return True
        if self.status != "standby" or self._stop_event.is_set():
            return False
        waiter = asyncio.Event()
        self._probe_waiters.append(waiter)
        self._probe_now_event.set()
        if wait_timeout > 0:
            try:
                await asyncio.wait_for(waiter.wait(), timeout=wait_timeout)
            except TimeoutError:
                pass
        return self.status == "connected"

    def trigger_reconnect(self) -> None:
        """通知 Owner Task 销毁当前故障会话并立刻重建。"""
        self._reconnect_event.set()
        self._probe_now_event.set()

    async def _handle_server_message(self, message: Any) -> None:
        """监听服务端主动通知：收到 notifications/tools/list_changed 时唤醒 Owner Task 刷新工具快照。"""
        is_tools_changed = False
        tool_notif_cls = getattr(types, "ToolListChangedNotification", None)
        server_notif_cls = getattr(types, "ServerNotification", None)

        if tool_notif_cls is not None and isinstance(message, tool_notif_cls):
            is_tools_changed = True
        elif server_notif_cls is not None and isinstance(message, server_notif_cls):
            root = getattr(message, "root", None)
            if (tool_notif_cls is not None and isinstance(root, tool_notif_cls)) or (
                getattr(root, "method", None) == "notifications/tools/list_changed"
            ):
                is_tools_changed = True
        elif getattr(message, "method", None) == "notifications/tools/list_changed":
            is_tools_changed = True

        if is_tools_changed:
            logger.info("收到 MCP Server '%s' 的 notifications/tools/list_changed，调度刷新工具快照", self.server_id)
            self._tools_refresh_event.set()

    async def _fetch_all_tools(self, client: Client) -> list[MCPExposedTool]:
        """分页拉取该 Server 的全部工具并包装命名空间。"""
        cursor: str | None = None
        raw_tools: list[types.Tool] = []
        while True:
            res = await client.list_tools(cursor=cursor, cache_mode="refresh")
            raw_tools.extend(res.tools)
            if not res.next_cursor:
                break
            cursor = res.next_cursor

        image_set = set(self.config.image_tools)
        expose_tuple = tuple(self.config.expose_to)
        result: list[MCPExposedTool] = []
        for tool in raw_tools:
            is_img = tool.name in image_set
            result.append(
                MCPExposedTool(
                    exposed_name=f"{self.server_id}__{tool.name}",
                    server_id=self.server_id,
                    raw_name=tool.name,
                    description=tool.description or tool.title or f"MCP 工具 {tool.name}",
                    input_schema=dict(tool.input_schema or {"type": "object", "properties": {}}),
                    expose_to=expose_tuple,
                    is_image_tool=is_img,
                )
            )
        return result

    async def _owner_loop(self) -> None:
        """独占 AsyncExitStack 的连接保活、工具热刷新、有界重试与间歇服务待机探活。"""
        backoff_steps = self._backoff_steps
        retry_count = 0
        auto_disabled_triggered = False
        in_standby = False

        while not self._stop_event.is_set():
            was_standby = in_standby
            if not was_standby:
                self.status = "connecting"
            self._reconnect_event.clear()
            self._tools_refresh_event.clear()
            self._probe_now_event.clear()
            round_probe_waiters = self._take_probe_waiters() if was_standby else []
            stack = AsyncExitStack()
            try:
                async with stack:
                    probe_timeout = min(self.config.timeout, 5.0) if was_standby else None
                    client = await self._enter_client(
                        stack,
                        connect_timeout_override=probe_timeout,
                    )
                    self._client = client
                    self.tools = await self._fetch_all_tools(client)
                    self.status = "connected"
                    self.last_error = None
                    self._consecutive_timeouts = 0
                    self.failed_attempts = 0
                    self.auto_disabled = False
                    retry_count = 0
                    in_standby = False
                    self.last_probe_at = time.monotonic()
                    self._initial_attempt_done.set()
                    self._notify_waiters(round_probe_waiters)
                    self._notify_probe_waiters()
                    if was_standby:
                        logger.info(
                            "MCP Server '%s' 已从待机探活恢复上线（已发现 %d 个工具）",
                            self.server_id,
                            len(self.tools),
                        )

                    # 保活循环：响应停机、故障重连或服务端 tools/list_changed 通知刷新
                    while not self._stop_event.is_set() and not self._reconnect_event.is_set():
                        stop_waiter = asyncio.create_task(self._stop_event.wait())
                        reconnect_waiter = asyncio.create_task(self._reconnect_event.wait())
                        refresh_waiter = asyncio.create_task(self._tools_refresh_event.wait())
                        done, pending = await asyncio.wait(
                            {stop_waiter, reconnect_waiter, refresh_waiter},
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        for p in pending:
                            p.cancel()
                            try:
                                await p
                            except BaseException:
                                pass

                        if stop_waiter in done or reconnect_waiter in done:
                            break
                        if refresh_waiter in done:
                            self._tools_refresh_event.clear()
                            try:
                                self.tools = await self._fetch_all_tools(client)
                                logger.info(
                                    "MCP Server '%s' 工具快照已刷新（当前 %d 个工具）",
                                    self.server_id,
                                    len(self.tools),
                                )
                            except Exception as refresh_exc:
                                logger.warning(
                                    "MCP Server '%s' 刷新工具快照失败: %s",
                                    self.server_id,
                                    _format_exception_detail(refresh_exc),
                                )
            except asyncio.CancelledError:
                self._client = None
                self.status = "stopped"
                self._initial_attempt_done.set()
                self._notify_probe_waiters()
                raise
            except Exception as exc:
                self._client = None
                detail = _format_exception_detail(exc)
                self.failed_attempts += 1
                self.last_error = detail
                self.last_probe_at = time.monotonic()
                self._initial_attempt_done.set()

                if self._stop_event.is_set():
                    self._notify_probe_waiters()
                    break

                if was_standby:
                    # 处于待机探活模式时保持低功耗静默，不刷告警栈也不写回 disabled
                    self.tools = []
                    self.status = "standby"
                    logger.debug("MCP Server '%s' 待机探活仍未上线: %s", self.server_id, detail)
                    self._notify_waiters(round_probe_waiters)
                elif retry_count >= self._max_connect_retries:
                    if self.config.reconnect_policy == "standby_probe":
                        in_standby = True
                        self.tools = []
                        self.status = "standby"
                        self.auto_disabled = False
                        logger.info(
                            "MCP Server '%s' 连续 %d 次连接未通，已转入待机探活模式（每 %.0fs 自动检测恢复，不禁用配置）。最后错误：%s",
                            self.server_id,
                            self._max_connect_retries + 1,
                            self.config.probe_interval_seconds,
                            detail,
                        )
                        self._notify_probe_waiters()
                    else:
                        auto_disabled_triggered = True
                        self.auto_disabled = True
                        self.status = "failed"
                        reason = (
                            f"无法连接，重试 {self._max_connect_retries} 次后均失败，已自动禁用"
                            f"（可手动重新启用）。最后错误：{detail}"
                        )
                        self.last_error = reason
                        logger.warning(
                            "MCP Server '%s' %s",
                            self.server_id,
                            reason,
                        )
                        self._notify_probe_waiters()
                        if self._on_auto_disable is not None:
                            try:
                                maybe_coro = self._on_auto_disable(self, reason, self.failed_attempts)
                                if asyncio.iscoroutine(maybe_coro):
                                    await maybe_coro
                            except Exception as cb_exc:
                                logger.warning(
                                    "MCP Server '%s' 自动禁用回调执行异常: %s",
                                    self.server_id,
                                    cb_exc,
                                )
                        break
                else:
                    self.status = "degraded"
                    logger.warning(
                        "MCP Server %s 连接异常（即将进行第 %d/%d 次重试）: %s",
                        self.server_id,
                        retry_count + 1,
                        self._max_connect_retries,
                        detail,
                    )
            finally:
                self._client = None

            if self._stop_event.is_set() or auto_disabled_triggered:
                break

            if in_standby:
                # 待机休眠：支持定时唤醒或按需 trigger_probe_now 立即唤醒
                stop_waiter = asyncio.create_task(self._stop_event.wait())
                probe_waiter = asyncio.create_task(self._probe_now_event.wait())
                try:
                    _done, pending = await asyncio.wait(
                        {stop_waiter, probe_waiter},
                        timeout=self.config.probe_interval_seconds,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for p in pending:
                        p.cancel()
                        with suppress(BaseException):
                            await p
                except asyncio.CancelledError:
                    for t in (stop_waiter, probe_waiter):
                        if not t.done():
                            t.cancel()
                            with suppress(BaseException):
                                await t
                    raise
                continue

            delay = backoff_steps[min(retry_count, len(backoff_steps) - 1)]
            retry_count += 1
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=delay)
            except TimeoutError:
                continue

        if not auto_disabled_triggered:
            self.status = "stopped"
        self._initial_attempt_done.set()
        self._notify_probe_waiters()

    async def _enter_client(
        self,
        stack: AsyncExitStack,
        *,
        connect_timeout_override: float | None = None,
    ) -> Client:
        """在当前 Owner Task 的 ExitStack 上进入对应传输协议的 MCP Client。"""
        if self.config.transport == "stdio":
            if not self.config.command:
                raise ValueError(f"MCP Server {self.server_id} 缺少 stdio command 配置")
            params = StdioServerParameters(
                command=self.config.command,
                args=list(self.config.args),
                env=dict(self.config.env) if self.config.env else None,
                cwd=self.config.cwd,
            )
            # 先将独立 errlog 管道登记到 ExitStack，确保退出时先关子进程再关管道写端
            errlog_capture = _BoundedStdioErrlog(self.server_id, self.recent_stderr)
            errlog_fp = errlog_capture.open()
            stack.callback(errlog_capture.close)
            transport = stdio_client(params, errlog=errlog_fp)
            client = Client(
                transport,
                mode=self.config.mode,
                read_timeout_seconds=self.config.read_timeout_seconds,
                message_handler=self._handle_server_message,
            )
            return await stack.enter_async_context(client)

        if self.config.transport == "streamable_http":
            if not self.config.url:
                raise ValueError(f"MCP Server {self.server_id} 缺少 streamable_http url 配置")
            eff_timeout = (
                connect_timeout_override
                if connect_timeout_override is not None
                else self.config.timeout
            )
            http_client = _create_http_client(
                headers=self.config.headers or None,
                timeout=eff_timeout,
                sse_read_timeout=self.config.sse_read_timeout,
            )
            await stack.enter_async_context(http_client)
            transport = streamable_http_client(
                url=self.config.url,
                http_client=http_client,
                terminate_on_close=True,
            )
            client = Client(
                transport,
                mode=self.config.mode,
                read_timeout_seconds=self.config.read_timeout_seconds,
                message_handler=self._handle_server_message,
            )
            return await stack.enter_async_context(client)

        raise ValueError(f"不支持的 MCP 传输协议: {self.config.transport}")

    def _record_timeout_and_maybe_reconnect(self, raw_name: str, effective_timeout: float) -> MCPCallResult:
        """累计连续超时次数，达到阈值时自动降级并触发重连。"""
        self._consecutive_timeouts += 1
        if self._consecutive_timeouts >= self._max_consecutive_timeouts:
            logger.warning(
                "MCP Server '%s' 连续超时达到 %d 次，自动触发重连",
                self.server_id,
                self._consecutive_timeouts,
            )
            self._consecutive_timeouts = 0
            self.status = "degraded"
            self.trigger_reconnect()
        return MCPCallResult(
            text=f"MCP 工具 '{raw_name}' 调用超时 ({effective_timeout}s)",
            is_error=True,
        )

    async def call_tool(
        self,
        raw_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
        abort_event: asyncio.Event | None = None,
    ) -> MCPCallResult:
        """经由活跃 Client 调用指定工具，支持 abort_event 即时取消、连续超时自动重连与结果截断保护。"""
        if abort_event is not None and abort_event.is_set():
            raise asyncio.CancelledError(f"MCP 工具 '{raw_name}' 在调用前已收到中止信号")

        client = self._client
        if client is None or self.status != "connected":
            return MCPCallResult(
                text=f"MCP Server '{self.server_id}' 当前未连接（状态: {self.status}）",
                is_error=True,
            )

        effective_timeout = timeout or self.config.read_timeout_seconds
        async with self._call_semaphore:
            if abort_event is not None and abort_event.is_set():
                raise asyncio.CancelledError(f"MCP 工具 '{raw_name}' 已收到中止信号")

            try:
                coro = client.call_tool(
                    name=raw_name,
                    arguments=arguments or {},
                    read_timeout_seconds=effective_timeout,
                )
                if abort_event is None:
                    res = await coro
                else:
                    call_task = asyncio.create_task(coro)
                    abort_task = asyncio.create_task(abort_event.wait())
                    try:
                        done, pending = await asyncio.wait(
                            {call_task, abort_task},
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        for p in pending:
                            p.cancel()
                        if pending:
                            await asyncio.gather(*pending, return_exceptions=True)

                        if abort_task in done and call_task not in done:
                            raise asyncio.CancelledError(f"MCP 工具 '{raw_name}' 调用已中止")
                        res = await call_task
                    except BaseException:
                        for t in (call_task, abort_task):
                            if not t.done():
                                t.cancel()
                        await asyncio.gather(call_task, abort_task, return_exceptions=True)
                        raise
            except asyncio.CancelledError:
                raise
            except TimeoutError as exc:
                self.last_error = str(exc) or f"调用超时 ({effective_timeout}s)"
                return self._record_timeout_and_maybe_reconnect(raw_name, effective_timeout)
            except MCPError as exc:
                self.last_error = str(exc)
                if exc.code in (CONNECTION_CLOSED, INVALID_REQUEST):
                    self._consecutive_timeouts = 0
                    self.status = "degraded"
                    self.trigger_reconnect()
                elif exc.code == REQUEST_TIMEOUT:
                    return self._record_timeout_and_maybe_reconnect(raw_name, effective_timeout)
                return MCPCallResult(text=f"MCP 协议错误 (code={exc.code}): {exc}", is_error=True)
            except Exception as exc:
                self.last_error = str(exc)
                self._consecutive_timeouts = 0
                self.status = "degraded"
                self.trigger_reconnect()
                return MCPCallResult(text=f"MCP 调用失败: {exc}", is_error=True)

        self._consecutive_timeouts = 0
        return _parse_call_tool_result(res, max_text_bytes=self._max_tool_result_bytes)


def _parse_call_tool_result(
    res: types.CallToolResult,
    *,
    max_text_bytes: int = DEFAULT_MAX_TOOL_RESULT_BYTES,
) -> MCPCallResult:
    """将 mcp 2.3.0 的 CallToolResult 统一解析为文本（带 32KB 头尾截断保护）+ 解码后的图片字节列表。"""
    text_parts: list[str] = []
    images: list[tuple[bytes, str]] = []

    for block in res.content:
        block_type = getattr(block, "type", None)
        if block_type == "text":
            text_val = getattr(block, "text", "")
            if text_val:
                text_parts.append(text_val)
        elif block_type == "image":
            b64_data = getattr(block, "data", "")
            mime_type = getattr(block, "mime_type", "image/png") or "image/png"
            if b64_data:
                try:
                    images.append((base64.b64decode(b64_data), mime_type))
                except Exception as exc:
                    text_parts.append(f"[图片 Base64 解码失败: {exc}]")
        elif block_type == "resource_link":
            uri = getattr(block, "uri", "")
            name = getattr(block, "name", "")
            text_parts.append(f"[ResourceLink: {name} ({uri})]")
        elif block_type == "resource":
            resource = getattr(block, "resource", None)
            if resource is not None and getattr(resource, "text", None):
                text_parts.append(str(resource.text))

    if not text_parts and res.structured_content is not None:
        text_parts.append(json.dumps(res.structured_content, ensure_ascii=False))

    joined_text = "\n".join(text_parts)
    if max_text_bytes > 0 and len(joined_text.encode("utf-8")) > max_text_bytes:
        joined_text, _ = truncate_output_head_tail(joined_text, max_bytes=max_text_bytes)

    return MCPCallResult(
        text=joined_text,
        images=images,
        structured_content=res.structured_content,
        is_error=bool(res.is_error),
    )


class MCPHub:
    """全局 MCP 常驻连接池与工具路由注册中心。"""

    def __init__(
        self,
        config_path: Path,
        *,
        max_connect_retries: int = DEFAULT_MAX_CONNECT_RETRIES,
        connect_backoff_steps: tuple[float, ...] = DEFAULT_CONNECT_BACKOFF_STEPS,
    ) -> None:
        self.config_path = config_path
        self._actors: dict[str, _ServerConnectionActor] = {}
        self._configs: dict[str, MCPServerConfig] = {}
        self._auto_disabled: dict[str, str] = {}
        self._failed_attempts: dict[str, int] = {}
        self._max_connect_retries = max(0, int(max_connect_retries))
        self._connect_backoff_steps = connect_backoff_steps or DEFAULT_CONNECT_BACKOFF_STEPS
        self._lock = asyncio.Lock()

    def _build_actor(self, server_id: str, runtime_cfg: MCPServerConfig) -> _ServerConnectionActor:
        """创建带连续重试自动禁用回调的单机连接 Actor。"""
        return _ServerConnectionActor(
            server_id,
            runtime_cfg,
            max_connect_retries=self._max_connect_retries,
            backoff_steps=self._connect_backoff_steps,
            on_auto_disable=self._handle_actor_auto_disable,
        )

    async def _handle_actor_auto_disable(
        self,
        actor: _ServerConnectionActor,
        reason: str,
        failed_attempts: int,
    ) -> None:
        """连续连接失败达到上限时，将该服务持久化设为禁用并释放 Actor，避免后台无限重试。"""
        sid = actor.server_id
        async with self._lock:
            # 防止旧 Actor 的异步退出覆盖用户刚刚手动重新启用的新 Actor
            if self._actors.get(sid) is not actor:
                return
            self._actors.pop(sid, None)
            self._auto_disabled[sid] = reason
            self._failed_attempts[sid] = failed_attempts

            raw_configs = self._load_raw_configs()
            existing = raw_configs.get(sid) or self._configs.get(sid)
            if existing is not None:
                disabled_cfg = existing.model_copy(update={"enabled": False})
                raw_configs[sid] = disabled_cfg
                try:
                    self._save_raw_configs(raw_configs)
                except Exception as save_exc:
                    logger.error(
                        "自动禁用 MCP Server '%s' 写回配置失败: %s",
                        sid,
                        save_exc,
                    )
                self._configs = dict(raw_configs)

    @staticmethod
    def _validate_server_id(server_id: str) -> str:
        """校验 MCP Server ID 合法性（禁止空串、双下划线与路径分隔符）。"""
        cleaned = (server_id or "").strip()
        if not cleaned or len(cleaned) > 64:
            raise ValueError("MCP Server ID 长度须为 1-64 个字符")
        if "__" in cleaned or "/" in cleaned or "\\" in cleaned or any(ch.isspace() for ch in cleaned):
            raise ValueError("MCP Server ID 不能包含空白字符、路径分隔符或 '__'")
        return cleaned

    @staticmethod
    def _validate_server_config(server_id: str, cfg: MCPServerConfig) -> None:
        """校验单台 MCP Server 的传输协议与必填连接参数。"""
        if cfg.transport == "stdio":
            if not (cfg.command or "").strip():
                raise ValueError(f"MCP Server '{server_id}' 使用 stdio 协议时必须填写启动命令 command")
        elif cfg.transport == "streamable_http":
            url = (cfg.url or "").strip()
            if not url or not (url.startswith("http://") or url.startswith("https://")):
                raise ValueError(
                    f"MCP Server '{server_id}' 使用 streamable_http 协议时必须填写以 http:// 或 https:// 开头的 url"
                )

    @staticmethod
    def _resolve_runtime_config(cfg: MCPServerConfig) -> MCPServerConfig:
        """解析运行态环境变量/请求头占位符（env:VAR_NAME），叠加敏感环境变量黑名单防止宿主机凭据外泄。"""
        def _resolve_env_placeholder(raw_value: Any, *, field_label: str, key_name: str) -> str:
            if isinstance(raw_value, str) and raw_value.startswith("env:"):
                var_name = raw_value[4:].strip()
                if not var_name or is_sensitive_env_var(var_name):
                    logger.warning(
                        "安全拦截：MCP 配置 %s[%s] 引用的 env:%s 命中宿主机敏感环境变量黑名单，已拒绝读取",
                        field_label,
                        key_name,
                        var_name,
                    )
                    return ""
                return os.environ.get(var_name, "")
            return str(raw_value)

        resolved_env: dict[str, str] = {
            k: _resolve_env_placeholder(v, field_label="env", key_name=k)
            for k, v in cfg.env.items()
        }
        resolved_headers: dict[str, str] = {
            k: _resolve_env_placeholder(v, field_label="headers", key_name=k)
            for k, v in cfg.headers.items()
        }

        return cfg.model_copy(update={"env": resolved_env, "headers": resolved_headers})

    @staticmethod
    def _preserve_redacted_secrets(
        incoming: MCPServerConfig,
        existing: MCPServerConfig | None,
    ) -> MCPServerConfig:
        """当 upsert_server 收到脱敏占位符（***）时，保留已有配置中的原始明文值不被覆写。"""
        if existing is None:
            return incoming

        merged_env: dict[str, str] = {}
        for k, v in incoming.env.items():
            if isinstance(v, str) and v.strip() == REDACTED_SECRET_PLACEHOLDER and k in existing.env:
                merged_env[k] = existing.env[k]
            else:
                merged_env[k] = str(v)

        existing_headers_lower = {ek.lower(): ev for ek, ev in existing.headers.items()}
        merged_headers: dict[str, str] = {}
        for k, v in incoming.headers.items():
            if isinstance(v, str) and v.strip() == REDACTED_SECRET_PLACEHOLDER:
                if k in existing.headers:
                    merged_headers[k] = existing.headers[k]
                elif k.lower() in existing_headers_lower:
                    merged_headers[k] = existing_headers_lower[k.lower()]
                else:
                    merged_headers[k] = str(v)
            else:
                merged_headers[k] = str(v)

        return incoming.model_copy(update={"env": merged_env, "headers": merged_headers})

    def _load_raw_configs(self) -> dict[str, MCPServerConfig]:
        """读取并校验 MainWorkSpace/mcp_servers.json 中的原始配置（保留 env: 占位）。"""
        if not self.config_path.exists():
            return {}
        try:
            raw = json.loads(self.config_path.read_text(encoding="utf-8-sig"))
        except Exception as exc:
            logger.error("读取 MCP 配置文件 %s 失败: %s", self.config_path, exc)
            return {}

        servers_raw = raw.get("mcpServers", {}) if isinstance(raw, dict) else {}
        parsed: dict[str, MCPServerConfig] = {}
        for server_id, cfg_dict in servers_raw.items():
            if not isinstance(cfg_dict, dict):
                continue
            try:
                cfg = MCPServerConfig.model_validate(cfg_dict)
                parsed[str(server_id)] = cfg
            except Exception as exc:
                logger.warning("忽略非法 MCP Server 配置 %s: %s", server_id, exc)
        return parsed

    def _load_configs(self) -> dict[str, MCPServerConfig]:
        """读取配置并解析运行态 env: 环境变量占位。"""
        raw_configs = self._load_raw_configs()
        return {sid: self._resolve_runtime_config(cfg) for sid, cfg in raw_configs.items()}

    def _save_raw_configs(self, configs: dict[str, MCPServerConfig]) -> None:
        """将全部 MCP Server 配置原子写回 mcp_servers.json。"""
        self.config_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "mcpServers": {
                sid: configs[sid].model_dump(mode="json")
                for sid in sorted(configs.keys())
            }
        }
        serialized = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        tmp_path = self.config_path.with_suffix(self.config_path.suffix + ".tmp")
        tmp_path.write_text(serialized, encoding="utf-8")
        tmp_path.replace(self.config_path)

    async def start(self, *, wait_ready_timeout: float = 10.0) -> None:
        """读取配置并启动全部已启用 MCP Server 的常驻 Owner Task。"""
        async with self._lock:
            raw_configs = self._load_raw_configs()
            self._configs = dict(raw_configs)
            actors_to_wait: list[_ServerConnectionActor] = []
            for server_id, raw_cfg in raw_configs.items():
                if not raw_cfg.enabled:
                    continue
                self._auto_disabled.pop(server_id, None)
                self._failed_attempts.pop(server_id, None)
                runtime_cfg = self._resolve_runtime_config(raw_cfg)
                actor = self._build_actor(server_id, runtime_cfg)
                actor.start()
                self._actors[server_id] = actor
                actors_to_wait.append(actor)

        if actors_to_wait:
            await asyncio.gather(
                *(a.wait_initial_ready(timeout=wait_ready_timeout) for a in actors_to_wait),
                return_exceptions=True,
            )

    async def stop(self) -> None:
        """优雅关闭所有 MCP Server 连接池。"""
        async with self._lock:
            actors = list(self._actors.values())
            self._actors.clear()
        if actors:
            await asyncio.gather(*(a.stop() for a in actors), return_exceptions=True)

    async def reload(self, *, wait_ready_timeout: float = 10.0) -> list[dict[str, Any]]:
        """热重载 mcp_servers.json：安全停掉旧 Owner Task 后重建最新连接池。"""
        await self.stop()
        await self.start(wait_ready_timeout=wait_ready_timeout)
        return self.list_servers()

    async def upsert_server(
        self,
        server_id: str,
        config: MCPServerConfig,
        *,
        wait_ready_timeout: float = 10.0,
    ) -> dict[str, Any]:
        """新增或修改单台 MCP Server 配置，保留脱敏占位符对应原明文，写入 mcp_servers.json 并立即热连接/停用。"""
        sid = self._validate_server_id(server_id)
        self._validate_server_config(sid, config)

        old_actor: _ServerConnectionActor | None = None
        new_actor: _ServerConnectionActor | None = None

        async with self._lock:
            raw_configs = self._load_raw_configs()
            existing_cfg = raw_configs.get(sid) or self._configs.get(sid)
            effective_cfg = self._preserve_redacted_secrets(config, existing_cfg)
            # 去重规范化 disabled_tools
            normalized_disabled = list(
                dict.fromkeys(
                    str(name).strip() for name in effective_cfg.disabled_tools if str(name).strip()
                )
            )
            effective_cfg = effective_cfg.model_copy(update={"disabled_tools": normalized_disabled})
            raw_configs[sid] = effective_cfg
            self._save_raw_configs(raw_configs)
            self._configs = dict(raw_configs)
            self._auto_disabled.pop(sid, None)
            self._failed_attempts.pop(sid, None)
            old_actor = self._actors.pop(sid, None)

        if old_actor is not None:
            await old_actor.stop()

        if effective_cfg.enabled:
            runtime_cfg = self._resolve_runtime_config(effective_cfg)
            new_actor = self._build_actor(sid, runtime_cfg)
            async with self._lock:
                self._actors[sid] = new_actor
            new_actor.start()
            await new_actor.wait_initial_ready(timeout=wait_ready_timeout)

        return self._serialize_server(sid)

    async def set_server_enabled(
        self,
        server_id: str,
        enabled: bool,
        *,
        wait_ready_timeout: float = 10.0,
    ) -> dict[str, Any]:
        """快捷启用或停用指定 MCP Server（支持手动重新启用被自动禁用的服务）。"""
        sid = self._validate_server_id(server_id)
        old_actor: _ServerConnectionActor | None = None
        target_cfg: MCPServerConfig | None = None

        async with self._lock:
            raw_configs = self._load_raw_configs()
            cfg = raw_configs.get(sid) or self._configs.get(sid)
            if cfg is None:
                raise KeyError(f"MCP Server 不存在: {sid}")
            updated_cfg = cfg.model_copy(update={"enabled": bool(enabled)})
            raw_configs[sid] = updated_cfg
            self._save_raw_configs(raw_configs)
            self._configs = dict(raw_configs)
            self._auto_disabled.pop(sid, None)
            self._failed_attempts.pop(sid, None)
            old_actor = self._actors.pop(sid, None)
            target_cfg = updated_cfg

        if old_actor is not None:
            await old_actor.stop()

        if target_cfg is not None and target_cfg.enabled:
            runtime_cfg = self._resolve_runtime_config(target_cfg)
            actor = self._build_actor(sid, runtime_cfg)
            async with self._lock:
                self._actors[sid] = actor
            actor.start()
            await actor.wait_initial_ready(timeout=wait_ready_timeout)

        return self._serialize_server(sid)

    async def set_tool_enabled(
        self,
        server_id: str,
        raw_tool_name: str,
        enabled: bool,
    ) -> dict[str, Any]:
        """热启用或停用指定 MCP Server 下的单个工具（无需重启/重连 MCP Server）。"""
        sid = self._validate_server_id(server_id)
        tool_name = (raw_tool_name or "").strip()
        if not tool_name:
            raise ValueError("MCP 工具名称不能为空")

        async with self._lock:
            raw_configs = self._load_raw_configs()
            cfg = raw_configs.get(sid) or self._configs.get(sid)
            if cfg is None:
                raise KeyError(f"MCP Server 不存在: {sid}")

            disabled_list = [
                str(name).strip() for name in cfg.disabled_tools if str(name).strip()
            ]
            if enabled:
                disabled_list = [name for name in disabled_list if name != tool_name]
            elif tool_name not in disabled_list:
                disabled_list.append(tool_name)

            updated_cfg = cfg.model_copy(update={"disabled_tools": disabled_list})
            raw_configs[sid] = updated_cfg
            self._save_raw_configs(raw_configs)
            self._configs = dict(raw_configs)

            actor = self._actors.get(sid)
            if actor is not None:
                actor.config = actor.config.model_copy(
                    update={"disabled_tools": list(disabled_list)}
                )

        return self._serialize_server(sid)

    async def delete_server(self, server_id: str) -> bool:
        """删除指定 MCP Server 配置并优雅关闭其后台连接。"""
        sid = self._validate_server_id(server_id)
        old_actor: _ServerConnectionActor | None = None

        async with self._lock:
            raw_configs = self._load_raw_configs()
            existed = sid in raw_configs or sid in self._actors
            if not existed:
                return False
            raw_configs.pop(sid, None)
            self._save_raw_configs(raw_configs)
            self._configs = dict(raw_configs)
            self._auto_disabled.pop(sid, None)
            self._failed_attempts.pop(sid, None)
            old_actor = self._actors.pop(sid, None)

        if old_actor is not None:
            await old_actor.stop()
        return True

    async def reconnect_server(
        self,
        server_id: str,
        *,
        wait_ready_timeout: float = 10.0,
    ) -> dict[str, Any]:
        """单独重建并重新连接指定 MCP Server（若当前处于禁用/自动禁用态则一并恢复启用）。"""
        sid = self._validate_server_id(server_id)
        async with self._lock:
            raw_configs = self._load_raw_configs()
            cfg = raw_configs.get(sid)
            if cfg is None:
                raise KeyError(f"MCP Server 不存在: {sid}")
            if not cfg.enabled:
                cfg = cfg.model_copy(update={"enabled": True})
                raw_configs[sid] = cfg
                self._save_raw_configs(raw_configs)
            self._configs = dict(raw_configs)
            self._auto_disabled.pop(sid, None)
            self._failed_attempts.pop(sid, None)
            old_actor = self._actors.pop(sid, None)

        if old_actor is not None:
            await old_actor.stop()

        runtime_cfg = self._resolve_runtime_config(cfg)
        actor = self._build_actor(sid, runtime_cfg)
        async with self._lock:
            self._actors[sid] = actor
        actor.start()
        await actor.wait_initial_ready(timeout=wait_ready_timeout)

        return self._serialize_server(sid)

    def _serialize_server(self, server_id: str) -> dict[str, Any]:
        """将单台受管 MCP Server 的配置与运行态序列化为前端展示字典（对敏感 env/headers 做脱敏掩码）。"""
        actor = self._actors.get(server_id)
        cfg = self._configs.get(server_id) or (actor.config if actor is not None else None)
        if cfg is None:
            raise KeyError(f"MCP Server 不存在: {server_id}")

        masked_env, env_has_secret = _mask_secret_mapping(cfg.env, _is_sensitive_env_entry)
        masked_headers, headers_has_secret = _mask_secret_mapping(
            cfg.headers, _is_sensitive_header_entry
        )
        has_secret = env_has_secret or headers_has_secret
        auto_disabled = server_id in self._auto_disabled or bool(actor and actor.auto_disabled)
        disabled_tools_list = list(cfg.disabled_tools)
        disabled_tools_set = set(disabled_tools_list)

        if actor is not None:
            status = actor.status
            last_error = actor.last_error
            failed_attempts = actor.failed_attempts
        else:
            status = "failed" if auto_disabled else "stopped"
            last_error = self._auto_disabled.get(server_id)
            failed_attempts = self._failed_attempts.get(server_id, 0)

        return {
            "id": server_id,
            "transport": cfg.transport,
            "enabled": cfg.enabled,
            "auto_disabled": auto_disabled,
            "failed_attempts": failed_attempts,
            "status": status,
            "last_error": last_error,
            "expose_to": list(cfg.expose_to),
            "disabled_tools": disabled_tools_list,
            "has_secret": has_secret,
            "reconnect_policy": cfg.reconnect_policy,
            "probe_interval_seconds": cfg.probe_interval_seconds,
            "config": {
                "transport": cfg.transport,
                "enabled": cfg.enabled,
                "mode": cfg.mode,
                "command": cfg.command,
                "args": list(cfg.args),
                "env": masked_env,
                "cwd": cfg.cwd,
                "url": cfg.url,
                "headers": masked_headers,
                "timeout": cfg.timeout,
                "sse_read_timeout": cfg.sse_read_timeout,
                "expose_to": list(cfg.expose_to),
                "image_tools": list(cfg.image_tools),
                "disabled_tools": disabled_tools_list,
                "read_timeout_seconds": cfg.read_timeout_seconds,
                "reconnect_policy": cfg.reconnect_policy,
                "probe_interval_seconds": cfg.probe_interval_seconds,
            },
            "tools": [
                {
                    "exposed_name": t.exposed_name,
                    "raw_name": t.raw_name,
                    "description": t.description,
                    "is_image_tool": t.is_image_tool,
                    "enabled": t.raw_name not in disabled_tools_set,
                }
                for t in (actor.tools if actor is not None else [])
            ],
        }

    def list_servers(self) -> list[dict[str, Any]]:
        """返回所有受管 MCP Server 的配置、实时状态与工具摘要（供 GET /mcp/servers）。"""
        all_ids = sorted(set(self._configs.keys()) | set(self._actors.keys()))
        return [self._serialize_server(server_id) for server_id in all_ids]

    def list_tools_for_agent(self, agent_role: str) -> list[MCPExposedTool]:
        """列出允许暴露给指定角色（如 'main' / 'back' / 'media_worker'）的全部已启用 MCP 工具。"""
        tools: list[MCPExposedTool] = []
        for server_id in sorted(self._actors.keys()):
            actor = self._actors[server_id]
            if actor.status != "connected":
                continue
            cfg = self._configs.get(server_id) or actor.config
            if not cfg.enabled:
                continue
            disabled_set = set(cfg.disabled_tools)
            for tool in actor.tools:
                if tool.raw_name in disabled_set:
                    continue
                if agent_role in tool.expose_to:
                    tools.append(tool)
        return tools

    def list_image_tools_for_agent(self, agent_role: str = "main") -> list[MCPExposedTool]:
        """列出指定角色当前实时在线且启用的全部生图 MCP 工具。"""
        return [t for t in self.list_tools_for_agent(agent_role) if t.is_image_tool]

    async def probe_standby_image_servers_if_stale(
        self,
        *,
        min_gap_seconds: float = 15.0,
        wait_timeout: float = 1.2,
    ) -> bool:
        """若存在处于 standby 待机态的生图 MCP 服务且距上次探活超过阈值，发起一次短超时即时探活。"""
        if self.list_image_tools_for_agent("main"):
            return True

        now_mono = time.monotonic()
        candidates: list[_ServerConnectionActor] = []
        for server_id, actor in list(self._actors.items()):
            if actor.status != "standby":
                continue
            cfg = self._configs.get(server_id) or actor.config
            if not cfg.enabled or not cfg.image_tools or "main" not in cfg.expose_to:
                continue
            if now_mono - actor.last_probe_at >= max(0.0, float(min_gap_seconds)):
                candidates.append(actor)

        if candidates:
            await asyncio.gather(
                *(a.trigger_probe_now(wait_timeout=wait_timeout) for a in candidates),
                return_exceptions=True,
            )

        return bool(self.list_image_tools_for_agent("main"))

    def get_image_mcp_runtime_status(self) -> dict[str, Any]:
        """返回面向前端展示的生图 MCP 实时聚合可用性摘要。"""
        online_tools = self.list_image_tools_for_agent("main")
        standby_servers: list[str] = []
        disabled_servers: list[str] = []
        configured_servers: list[str] = []
        for server_id in sorted(set(self._configs.keys()) | set(self._actors.keys())):
            actor = self._actors.get(server_id)
            cfg = self._configs.get(server_id) or (actor.config if actor is not None else None)
            if cfg is None or not cfg.image_tools or "main" not in cfg.expose_to:
                continue
            configured_servers.append(server_id)
            if not cfg.enabled:
                disabled_servers.append(server_id)
            elif actor is not None and actor.status in ("standby", "degraded", "connecting"):
                standby_servers.append(server_id)

        if online_tools:
            state = "online"
        elif standby_servers:
            state = "standby"
        elif configured_servers:
            state = "disabled"
        else:
            state = "unconfigured"

        return {
            "state": state,
            "online_tools": [
                {
                    "exposed_name": t.exposed_name,
                    "server_id": t.server_id,
                    "raw_name": t.raw_name,
                    "description": t.description,
                    "image_input_params": (img_params := detect_image_input_params(t.input_schema)),
                    "supports_reference_image": bool(img_params),
                    "strength_param": detect_strength_param(t.input_schema),
                }
                for t in online_tools
            ],
            "standby_servers": standby_servers,
            "disabled_servers": disabled_servers,
        }

    def get_exposed_tool(self, exposed_name: str) -> MCPExposedTool | None:
        """按命名空间化工具名反查工具元信息（跳过已停用服务或已停用工具）。"""
        for server_id, actor in self._actors.items():
            cfg = self._configs.get(server_id) or actor.config
            if not cfg.enabled:
                continue
            disabled_set = set(cfg.disabled_tools)
            for tool in actor.tools:
                if tool.exposed_name == exposed_name:
                    if tool.raw_name in disabled_set:
                        return None
                    return tool
        return None

    async def call_exposed_tool(
        self,
        exposed_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
        abort_event: asyncio.Event | None = None,
    ) -> MCPCallResult:
        """按 <server_id>__<raw_name> 路由调用对应的常驻 MCP Server 工具，支持 abort_event 取消传播与停用拦截。"""
        if abort_event is not None and abort_event.is_set():
            raise asyncio.CancelledError(f"MCP 工具 '{exposed_name}' 调用已中止")
        if "__" not in exposed_name:
            return MCPCallResult(text=f"无效的 MCP 工具名称格式: {exposed_name}", is_error=True)
        server_id, raw_name = exposed_name.split("__", 1)
        cfg = self._configs.get(server_id)
        if cfg is not None and not cfg.enabled:
            return MCPCallResult(text=f"MCP Server '{server_id}' 已被停用", is_error=True)
        if cfg is not None and raw_name in set(cfg.disabled_tools):
            return MCPCallResult(text=f"MCP 工具 '{exposed_name}' 已被停用", is_error=True)
        actor = self._actors.get(server_id)
        if actor is None:
            return MCPCallResult(text=f"未找到 MCP Server: {server_id}", is_error=True)
        return await actor.call_tool(raw_name, arguments, timeout=timeout, abort_event=abort_event)
