"""MCP 常驻连接池：支持 stdio 与 Streamable HTTP 双协议、热重载与 Per-Server Owner Task 隔离。"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import httpx2
from mcp import Client, MCPError, StdioServerParameters, types
from mcp.client.streamable_http import streamable_http_client
from mcp.shared._httpx_utils import create_mcp_http_client
from mcp.types.jsonrpc import CONNECTION_CLOSED, INVALID_REQUEST, REQUEST_TIMEOUT
from pydantic import BaseModel, Field

logger = logging.getLogger(__name__)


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

    # 权限与生图工具标记
    expose_to: list[str] = Field(default_factory=lambda: ["main", "back"])
    image_tools: list[str] = Field(default_factory=list)
    read_timeout_seconds: float = 60.0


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

    def __init__(self, server_id: str, config: MCPServerConfig) -> None:
        self.server_id = server_id
        self.config = config
        self.status: Literal["stopped", "connecting", "connected", "degraded", "failed"] = "stopped"
        self.last_error: str | None = None
        self.tools: list[MCPExposedTool] = []

        self._client: Client | None = None
        self._stop_event = asyncio.Event()
        self._reconnect_event = asyncio.Event()
        self._initial_attempt_done = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self._call_semaphore = asyncio.Semaphore(16)

    def start(self) -> None:
        """拉起该 Server 的专属 Owner Task。"""
        if self._task is not None and not self._task.done():
            return
        self._stop_event.clear()
        self._reconnect_event.clear()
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

    def trigger_reconnect(self) -> None:
        """通知 Owner Task 销毁当前故障会话并立刻重建。"""
        self._reconnect_event.set()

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
        """独占 AsyncExitStack 的连接保活与指数退避重连循环。"""
        backoff_steps = (1.0, 2.0, 5.0, 15.0)
        attempt = 0

        while not self._stop_event.is_set():
            self.status = "connecting"
            self._reconnect_event.clear()
            stack = AsyncExitStack()
            try:
                async with stack:
                    client = await self._enter_client(stack)
                    self._client = client
                    self.tools = await self._fetch_all_tools(client)
                    self.status = "connected"
                    self.last_error = None
                    attempt = 0
                    self._initial_attempt_done.set()

                    # 阻塞直至收到停机或故障重连指令
                    stop_waiter = asyncio.create_task(self._stop_event.wait())
                    reconnect_waiter = asyncio.create_task(self._reconnect_event.wait())
                    done, pending = await asyncio.wait(
                        {stop_waiter, reconnect_waiter},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for p in pending:
                        p.cancel()
                        try:
                            await p
                        except BaseException:
                            pass
            except asyncio.CancelledError:
                self._client = None
                self.status = "stopped"
                self._initial_attempt_done.set()
                raise
            except Exception as exc:
                self._client = None
                detail = _format_exception_detail(exc)
                self.last_error = detail
                self.status = "failed" if attempt >= len(backoff_steps) else "degraded"
                logger.warning("MCP Server %s 连接异常: %s", self.server_id, detail)
                self._initial_attempt_done.set()
            finally:
                self._client = None

            if self._stop_event.is_set():
                break

            delay = backoff_steps[min(attempt, len(backoff_steps) - 1)]
            attempt += 1
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=delay)
            except TimeoutError:
                continue

        self.status = "stopped"
        self._initial_attempt_done.set()

    async def _enter_client(self, stack: AsyncExitStack) -> Client:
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
            client = Client(
                params,
                mode=self.config.mode,
                read_timeout_seconds=self.config.read_timeout_seconds,
            )
            return await stack.enter_async_context(client)

        if self.config.transport == "streamable_http":
            if not self.config.url:
                raise ValueError(f"MCP Server {self.server_id} 缺少 streamable_http url 配置")
            http_client = create_mcp_http_client(
                headers=self.config.headers or None,
                timeout=httpx2.Timeout(self.config.timeout, read=self.config.sse_read_timeout),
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
            )
            return await stack.enter_async_context(client)

        raise ValueError(f"不支持的 MCP 传输协议: {self.config.transport}")

    async def call_tool(
        self,
        raw_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> MCPCallResult:
        """经由活跃 Client 调用指定工具，并根据 mcp 2.3.0 错误码执行断连感知。"""
        client = self._client
        if client is None or self.status != "connected":
            return MCPCallResult(
                text=f"MCP Server '{self.server_id}' 当前未连接（状态: {self.status}）",
                is_error=True,
            )

        effective_timeout = timeout or self.config.read_timeout_seconds
        async with self._call_semaphore:
            try:
                res = await client.call_tool(
                    name=raw_name,
                    arguments=arguments or {},
                    read_timeout_seconds=effective_timeout,
                )
            except MCPError as exc:
                self.last_error = str(exc)
                if exc.code in (CONNECTION_CLOSED, INVALID_REQUEST):
                    self.status = "degraded"
                    self.trigger_reconnect()
                elif exc.code == REQUEST_TIMEOUT:
                    return MCPCallResult(
                        text=f"MCP 工具 '{raw_name}' 调用超时 ({effective_timeout}s)",
                        is_error=True,
                    )
                return MCPCallResult(text=f"MCP 协议错误 (code={exc.code}): {exc}", is_error=True)
            except Exception as exc:
                self.last_error = str(exc)
                self.status = "degraded"
                self.trigger_reconnect()
                return MCPCallResult(text=f"MCP 调用失败: {exc}", is_error=True)

        return _parse_call_tool_result(res)


def _parse_call_tool_result(res: types.CallToolResult) -> MCPCallResult:
    """将 mcp 2.3.0 的 CallToolResult 统一解析为文本 + 解码后的图片字节列表。"""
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

    return MCPCallResult(
        text="\n".join(text_parts),
        images=images,
        structured_content=res.structured_content,
        is_error=bool(res.is_error),
    )


class MCPHub:
    """全局 MCP 常驻连接池与工具路由注册中心。"""

    def __init__(self, config_path: Path) -> None:
        self.config_path = config_path
        self._actors: dict[str, _ServerConnectionActor] = {}
        self._configs: dict[str, MCPServerConfig] = {}
        self._lock = asyncio.Lock()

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
        """解析运行态环境变量/请求头占位符（env:VAR_NAME），不改写原始持久化配置。"""
        resolved_env: dict[str, str] = {}
        for k, v in cfg.env.items():
            if isinstance(v, str) and v.startswith("env:"):
                resolved_env[k] = os.environ.get(v[4:], "")
            else:
                resolved_env[k] = str(v)

        resolved_headers: dict[str, str] = {}
        for k, v in cfg.headers.items():
            if isinstance(v, str) and v.startswith("env:"):
                resolved_headers[k] = os.environ.get(v[4:], "")
            else:
                resolved_headers[k] = str(v)

        return cfg.model_copy(update={"env": resolved_env, "headers": resolved_headers})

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
                runtime_cfg = self._resolve_runtime_config(raw_cfg)
                actor = _ServerConnectionActor(server_id, runtime_cfg)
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
        """新增或修改单台 MCP Server 配置，写入 mcp_servers.json 并立即热连接/停用。"""
        sid = self._validate_server_id(server_id)
        self._validate_server_config(sid, config)

        old_actor: _ServerConnectionActor | None = None
        new_actor: _ServerConnectionActor | None = None

        async with self._lock:
            raw_configs = self._load_raw_configs()
            raw_configs[sid] = config
            self._save_raw_configs(raw_configs)
            self._configs = dict(raw_configs)
            old_actor = self._actors.pop(sid, None)

        if old_actor is not None:
            await old_actor.stop()

        if config.enabled:
            runtime_cfg = self._resolve_runtime_config(config)
            new_actor = _ServerConnectionActor(sid, runtime_cfg)
            async with self._lock:
                self._actors[sid] = new_actor
            new_actor.start()
            await new_actor.wait_initial_ready(timeout=wait_ready_timeout)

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
        """单独重建并重新连接指定 MCP Server。"""
        sid = self._validate_server_id(server_id)
        async with self._lock:
            raw_configs = self._load_raw_configs()
            self._configs = dict(raw_configs)
            cfg = raw_configs.get(sid)
            if cfg is None:
                raise KeyError(f"MCP Server 不存在: {sid}")
            old_actor = self._actors.pop(sid, None)

        if old_actor is not None:
            await old_actor.stop()

        if cfg.enabled:
            runtime_cfg = self._resolve_runtime_config(cfg)
            actor = _ServerConnectionActor(sid, runtime_cfg)
            async with self._lock:
                self._actors[sid] = actor
            actor.start()
            await actor.wait_initial_ready(timeout=wait_ready_timeout)

        return self._serialize_server(sid)

    def _serialize_server(self, server_id: str) -> dict[str, Any]:
        """将单台受管 MCP Server 的配置与运行态序列化为前端展示字典。"""
        actor = self._actors.get(server_id)
        cfg = self._configs.get(server_id) or (actor.config if actor is not None else None)
        if cfg is None:
            raise KeyError(f"MCP Server 不存在: {server_id}")

        return {
            "id": server_id,
            "transport": cfg.transport,
            "enabled": cfg.enabled,
            "status": actor.status if actor is not None else "stopped",
            "last_error": actor.last_error if actor is not None else None,
            "expose_to": list(cfg.expose_to),
            "config": {
                "transport": cfg.transport,
                "enabled": cfg.enabled,
                "mode": cfg.mode,
                "command": cfg.command,
                "args": list(cfg.args),
                "env": dict(cfg.env),
                "cwd": cfg.cwd,
                "url": cfg.url,
                "headers": dict(cfg.headers),
                "timeout": cfg.timeout,
                "sse_read_timeout": cfg.sse_read_timeout,
                "expose_to": list(cfg.expose_to),
                "image_tools": list(cfg.image_tools),
                "read_timeout_seconds": cfg.read_timeout_seconds,
            },
            "tools": [
                {
                    "exposed_name": t.exposed_name,
                    "raw_name": t.raw_name,
                    "description": t.description,
                    "is_image_tool": t.is_image_tool,
                }
                for t in (actor.tools if actor is not None else [])
            ],
        }

    def list_servers(self) -> list[dict[str, Any]]:
        """返回所有受管 MCP Server 的配置、实时状态与工具摘要（供 GET /mcp/servers）。"""
        all_ids = sorted(set(self._configs.keys()) | set(self._actors.keys()))
        return [self._serialize_server(server_id) for server_id in all_ids]

    def list_tools_for_agent(self, agent_role: str) -> list[MCPExposedTool]:
        """列出允许暴露给指定角色（如 'main' / 'back' / 'media_worker'）的全部 MCP 工具。"""
        tools: list[MCPExposedTool] = []
        for server_id in sorted(self._actors.keys()):
            actor = self._actors[server_id]
            if actor.status != "connected":
                continue
            for tool in actor.tools:
                if agent_role in tool.expose_to:
                    tools.append(tool)
        return tools

    def get_exposed_tool(self, exposed_name: str) -> MCPExposedTool | None:
        """按命名空间化工具名反查工具元信息。"""
        for actor in self._actors.values():
            for tool in actor.tools:
                if tool.exposed_name == exposed_name:
                    return tool
        return None

    async def call_exposed_tool(
        self,
        exposed_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> MCPCallResult:
        """按 <server_id>__<raw_name> 路由调用对应的常驻 MCP Server 工具。"""
        if "__" not in exposed_name:
            return MCPCallResult(text=f"无效的 MCP 工具名称格式: {exposed_name}", is_error=True)
        server_id, raw_name = exposed_name.split("__", 1)
        actor = self._actors.get(server_id)
        if actor is None:
            return MCPCallResult(text=f"未找到 MCP Server: {server_id}", is_error=True)
        return await actor.call_tool(raw_name, arguments, timeout=timeout)
