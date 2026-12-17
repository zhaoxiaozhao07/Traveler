"""演员流式执行器（MainAgent）：受限路径监狱工具箱、流式事件转发、生图异步回填与 Abort 语义。"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.config import Settings
from app.db.models import CardRecord
from app.llm.registry import LLMRegistry
from app.llm.types import (
    ApiType,
    AssistantContentBlock,
    AssistantMessage,
    ImageBlock,
    LLMContext,
    Message,
    StreamDoneEvent,
    StreamErrorEvent,
    StreamOptions,
    TextBlock,
    TextDeltaEvent,
    ThinkingBlock,
    ThinkingDeltaEvent,
    ToolCallBlock,
    ToolDef,
    ToolResultMessage,
    Usage,
    UserContentBlock,
)
from app.llm.utils import AbortError
from app.sandbox.mcp_hub import MCPExposedTool, MCPHub
from app.sandbox.script_runner import ScriptRunner
from app.sandbox.skill_loader import discover_skills, load_l2_skill
from app.sandbox.vfs import AgentRole, CardVFS
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MediaWorker

logger = logging.getLogger(__name__)

# MainAgent 单轮最大工具循环步数，防止工具调用死循环
MAX_MAIN_TOOL_STEPS = 6


class MainAgentResult(BaseModel):
    """MainAgent 单轮流式执行完整结果。"""

    assistant_message: AssistantMessage
    assistant_content_dicts: list[dict[str, Any]] = Field(default_factory=list)
    tool_trace: list[dict[str, Any]] = Field(default_factory=list)
    usage: dict[str, Any] = Field(default_factory=dict)
    model_used: str = ""
    status: Literal["completed", "aborted", "error"] = "completed"
    error_message: str | None = None


def _empty_usage_dict() -> dict[str, Any]:
    """构造零值 Token 计量字典。"""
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
    """将单步流式调用的 Usage 累加至总计量字典。"""
    if usage is None:
        return
    data = usage.model_dump() if isinstance(usage, Usage) else dict(usage)
    for key in ("input", "output", "cache_read", "cache_write", "cache_write_1h", "reasoning", "total_tokens"):
        acc[key] = int(acc.get(key, 0)) + int(data.get(key, 0) or 0)
    acc["cost"] = round(float(acc.get("cost", 0.0)) + float(data.get("cost", 0.0) or 0.0), 8)


def _usage_is_nonzero(usage: Usage | None) -> bool:
    """判断 Usage 对象是否包含任意非零计数或费用。"""
    if usage is None:
        return False
    return bool(
        usage.input
        or usage.output
        or usage.cache_read
        or usage.cache_write
        or usage.reasoning
        or usage.total_tokens
        or usage.cost
    )


def _build_builtin_main_tools() -> list[ToolDef]:
    """构造 MainAgent 专属内置工具箱（严格不含 delete_file 与任何导演目录权限）。"""
    return [
        ToolDef(
            name="read_file",
            description="读取角色自身工作区（MainAgentWorkSpace）内的文本文件（如设定、记忆或共享只读技能）。",
            parameters={
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "相对于 MainAgentWorkSpace 的文件路径。",
                    }
                },
                "required": ["path"],
            },
        ),
        ToolDef(
            name="write_file",
            description="在角色自身工作区（MainAgentWorkSpace）内创建或覆盖文本文件。",
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对于 MainAgentWorkSpace 的文件路径。"},
                    "content": {"type": "string", "description": "完整 UTF-8 文本内容。"},
                },
                "required": ["path", "content"],
            },
        ),
        ToolDef(
            name="edit_file",
            description="对角色自身工作区（MainAgentWorkSpace）内的文件执行唯一精确子串替换。",
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对于 MainAgentWorkSpace 的文件路径。"},
                    "target": {"type": "string", "description": "待替换的唯一原始文本片段。"},
                    "replacement": {"type": "string", "description": "替换后的新文本片段。"},
                },
                "required": ["path", "target", "replacement"],
            },
        ),
        ToolDef(
            name="list_dir",
            description="列出角色自身工作区（MainAgentWorkSpace）内指定目录的文件与子目录。",
            parameters={
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "相对于 MainAgentWorkSpace 的目录路径，默认为 '.'。",
                        "default": ".",
                    }
                },
            },
        ),
        ToolDef(
            name="read_skill",
            description="按需加载角色可用技能的 L2 完整 SKILL.md 指南及附属资源清单。",
            parameters={
                "type": "object",
                "properties": {
                    "name": {"type": "string", "description": "技能名称。"},
                },
                "required": ["name"],
            },
        ),
        ToolDef(
            name="run_skill_script",
            description="在沙箱隔离环境下运行角色可用技能的 L3 脚本（工作目录锁定在 MainAgentWorkSpace）。",
            parameters={
                "type": "object",
                "properties": {
                    "skill_name": {"type": "string", "description": "技能名称。"},
                    "script_rel_path": {"type": "string", "description": "技能 scripts/ 下的脚本相对路径。"},
                    "args": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "传递给脚本的命令行参数列表。",
                        "default": [],
                    },
                },
                "required": ["skill_name", "script_rel_path"],
            },
        ),
    ]


def _extract_image_prompt_summary(arguments: dict[str, Any]) -> str:
    """从生图 MCP 工具参数中提取简洁可读的画面提示词摘要。"""
    for key in ("prompt", "image_prompt", "description", "caption", "text"):
        val = arguments.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()[:500]
    try:
        return json.dumps(arguments, ensure_ascii=False)[:500]
    except Exception:
        return str(arguments)[:500]


def _blocks_to_persistable_dicts(
    blocks: list[AssistantContentBlock],
    *,
    media_refs: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """将面向用户的回复块转为持久化 JSON 字典列表（过滤工具调用块防跨轮孤儿 tool_call）。"""
    result: list[dict[str, Any]] = []
    for block in blocks:
        if isinstance(block, TextBlock):
            if block.text or block.text_signature:
                item: dict[str, Any] = {"type": "text", "text": block.text}
                if block.text_signature is not None:
                    item["text_signature"] = block.text_signature
                result.append(item)
        elif isinstance(block, ThinkingBlock):
            if block.thinking or block.redacted or block.thinking_signature:
                item = {
                    "type": "thinking",
                    "thinking": block.thinking,
                    "redacted": block.redacted,
                }
                if block.thinking_signature is not None:
                    item["thinking_signature"] = block.thinking_signature
                result.append(item)
    if media_refs:
        result.extend(media_refs)
    return result


def _build_partial_blocks_from_deltas(
    thinking_chunks: dict[int, list[str]],
    text_chunks: dict[int, list[str]],
) -> list[AssistantContentBlock]:
    """根据流式过程中实时收集的 delta 碎片拼装中断前已产出的思考块与正文块。"""
    indexed: dict[int, AssistantContentBlock] = {}
    for idx, parts in thinking_chunks.items():
        combined = "".join(parts)
        if combined:
            indexed[idx] = ThinkingBlock(thinking=combined)
    for idx, parts in text_chunks.items():
        combined = "".join(parts)
        if combined:
            indexed[idx] = TextBlock(text=combined)
    return [indexed[i] for i in sorted(indexed.keys())]


class MainAgentExecutor:
    """演员（MainAgent）流式执行器：强隔离工具执行、无膨胀增量广播与生图异步占位回填。"""

    def __init__(
        self,
        *,
        settings: Settings,
        llm_registry: LLMRegistry,
        mcp_hub: MCPHub | None,
        media_worker: MediaWorker,
        script_runner: ScriptRunner,
        ws_manager: WSManager,
    ) -> None:
        self.settings = settings
        self.llm_registry = llm_registry
        self.mcp_hub = mcp_hub
        self.media_worker = media_worker
        self.script_runner = script_runner
        self.ws_manager = ws_manager

    def build_tool_defs(self) -> list[ToolDef]:
        """构造当前可供 MainAgent 调用的全部工具定义（内置工具 + 授权的 MCP 工具）。"""
        tool_defs, _ = self._collect_tools()
        return tool_defs

    def _collect_tools(self) -> tuple[list[ToolDef], dict[str, MCPExposedTool]]:
        """收集 MainAgent 内置工具及 mcp_hub 暴露给 main 角色的工具映射。"""
        tool_defs = _build_builtin_main_tools()
        mcp_map: dict[str, MCPExposedTool] = {}
        if self.mcp_hub is not None:
            for mcp_tool in self.mcp_hub.list_tools_for_agent("main"):
                mcp_map[mcp_tool.exposed_name] = mcp_tool
                tool_defs.append(
                    ToolDef(
                        name=mcp_tool.exposed_name,
                        description=mcp_tool.description,
                        parameters=dict(mcp_tool.input_schema),
                    )
                )
        return tool_defs, mcp_map

    async def _execute_tool(
        self,
        *,
        card: CardRecord,
        vfs: CardVFS,
        turn_id: str,
        tool_call: ToolCallBlock,
        mcp_map: dict[str, MCPExposedTool],
    ) -> tuple[ToolResultMessage, dict[str, Any], dict[str, Any] | None]:
        """执行单个 MainAgent 工具调用，并在执行前后广播 tool_start / tool_end 瞬态事件。

        返回：(ToolResultMessage, trace_entry, 可选 media_ref_dict)。
        """
        await self.ws_manager.broadcast_transient(
            "tool_start",
            {
                "turn_id": turn_id,
                "tool_call_id": tool_call.id,
                "tool_name": tool_call.name,
                "arguments": tool_call.arguments,
            },
            card_id=card.id,
        )
        try:
            tool_result, trace_entry, media_ref = await self._execute_tool_inner(
                card=card,
                vfs=vfs,
                turn_id=turn_id,
                tool_call=tool_call,
                mcp_map=mcp_map,
            )
        except AbortError as exc:
            await self.ws_manager.broadcast_transient(
                "tool_end",
                {
                    "turn_id": turn_id,
                    "tool_call_id": tool_call.id,
                    "tool_name": tool_call.name,
                    "arguments": tool_call.arguments,
                    "is_error": True,
                    "result_preview": str(exc) or "工具执行已被中断",
                    "is_image_tool": False,
                    "media_id": None,
                    "media_status": None,
                },
                card_id=card.id,
            )
            raise

        await self.ws_manager.broadcast_transient(
            "tool_end",
            {
                "turn_id": turn_id,
                "tool_call_id": tool_call.id,
                "tool_name": tool_call.name,
                "arguments": tool_call.arguments,
                "is_error": bool(trace_entry.get("is_error", tool_result.is_error)),
                "result_preview": str(trace_entry.get("result_preview", "")),
                "is_image_tool": bool(trace_entry.get("is_image_tool", False)),
                "media_id": trace_entry.get("media_id"),
                "media_status": trace_entry.get("media_status"),
            },
            card_id=card.id,
        )
        return tool_result, trace_entry, media_ref

    async def _execute_tool_inner(
        self,
        *,
        card: CardRecord,
        vfs: CardVFS,
        turn_id: str,
        tool_call: ToolCallBlock,
        mcp_map: dict[str, MCPExposedTool],
    ) -> tuple[ToolResultMessage, dict[str, Any], dict[str, Any] | None]:
        """执行单个 MainAgent 工具核心逻辑，严格经 AgentRole.MAIN 路径监狱与生图异步拦截。"""
        name = tool_call.name
        args = tool_call.arguments

        if tool_call.arguments_error:
            err_text = f"工具参数 JSON 解析失败: {tool_call.arguments_error}"
            return (
                ToolResultMessage(
                    tool_call_id=tool_call.id,
                    tool_name=name,
                    content=[TextBlock(text=err_text)],
                    is_error=True,
                ),
                {
                    "agent": "main",
                    "tool_call_id": tool_call.id,
                    "tool_name": name,
                    "arguments": args,
                    "is_error": True,
                    "result_preview": err_text[:300],
                },
                None,
            )

        try:
            if name == "read_file":
                path = str(args.get("path", ""))
                result_text = await vfs.read_file(AgentRole.MAIN, path)

            elif name == "write_file":
                path = str(args.get("path", ""))
                content = str(args.get("content", ""))
                written_rel = await vfs.write_file(AgentRole.MAIN, path, content)
                result_text = json.dumps({"status": "ok", "path": written_rel}, ensure_ascii=False)

            elif name == "edit_file":
                path = str(args.get("path", ""))
                target = str(args.get("target", ""))
                replacement = str(args.get("replacement", ""))
                edited_rel = await vfs.edit_file(AgentRole.MAIN, path, target, replacement)
                result_text = json.dumps({"status": "ok", "path": edited_rel}, ensure_ascii=False)

            elif name == "list_dir":
                path = str(args.get("path", ".") or ".")
                entries = await vfs.list_dir(AgentRole.MAIN, path)
                result_text = json.dumps(entries, ensure_ascii=False)

            elif name == "read_skill":
                skill_name = str(args.get("name", "")).strip()
                skills = discover_skills(
                    vfs.card_dir / "MainAgentWorkSpace" / "Skills",
                    self.settings.global_skills_dir,
                )
                skill = skills.get(skill_name)
                if skill is None:
                    raise FileNotFoundError(f"未找到名为 '{skill_name}' 的可用技能")
                result_text = load_l2_skill(skill)

            elif name == "run_skill_script":
                skill_name = str(args.get("skill_name", "")).strip()
                script_rel_path = str(args.get("script_rel_path", "")).strip()
                raw_args = args.get("args") or []
                script_args = [str(a) for a in raw_args] if isinstance(raw_args, list) else []
                skills = discover_skills(
                    vfs.card_dir / "MainAgentWorkSpace" / "Skills",
                    self.settings.global_skills_dir,
                )
                skill = skills.get(skill_name)
                if skill is None:
                    raise FileNotFoundError(f"未找到名为 '{skill_name}' 的可用技能")
                run_res = await self.script_runner.run_skill_script(
                    skill=skill,
                    script_rel_path=script_rel_path,
                    args=script_args,
                    cwd=vfs.get_workspace_dir(AgentRole.MAIN),
                    caller_role=AgentRole.MAIN,
                )
                result_text = json.dumps(
                    {
                        "exit_code": run_res.exit_code,
                        "stdout": run_res.stdout,
                        "stderr": run_res.stderr,
                        "timed_out": run_res.timed_out,
                        "truncated": run_res.truncated,
                    },
                    ensure_ascii=False,
                )

            elif name in mcp_map:
                mcp_tool = mcp_map[name]
                # 核心护栏：生图类 MCP 工具绝不阻塞前台流式输出，拦截并转交 MediaWorker 异步排队
                if mcp_tool.is_image_tool:
                    prompt_summary = _extract_image_prompt_summary(args)
                    enqueue_res = await self.media_worker.enqueue_image_generation(
                        card_id=card.id,
                        turn_id=turn_id,
                        exposed_tool_name=mcp_tool.exposed_name,
                        arguments=args,
                        prompt_summary=prompt_summary,
                    )
                    res_text = json.dumps(enqueue_res, ensure_ascii=False)
                    media_ref: dict[str, Any] | None = None
                    if enqueue_res.get("status") == "queued" and enqueue_res.get("media_id"):
                        media_ref = {
                            "type": "media_ref",
                            "media_id": str(enqueue_res["media_id"]),
                            "status": "pending",
                        }
                    trace_entry = {
                        "agent": "main",
                        "tool_call_id": tool_call.id,
                        "tool_name": name,
                        "arguments": args,
                        "is_error": False,
                        "is_image_tool": True,
                        "media_status": enqueue_res.get("status"),
                        "media_id": enqueue_res.get("media_id"),
                        "result_preview": res_text[:300],
                    }
                    return (
                        ToolResultMessage(
                            tool_call_id=tool_call.id,
                            tool_name=name,
                            content=[TextBlock(text=res_text)],
                            is_error=False,
                        ),
                        trace_entry,
                        media_ref,
                    )

                if self.mcp_hub is None:
                    raise RuntimeError("MCPHub 未初始化")
                mcp_res = await self.mcp_hub.call_exposed_tool(mcp_tool.exposed_name, args)
                content_blocks: list[UserContentBlock] = []
                if mcp_res.text:
                    content_blocks.append(TextBlock(text=mcp_res.text))
                for raw_bytes, mime_type in mcp_res.images:
                    content_blocks.append(
                        ImageBlock(
                            data=base64.b64encode(raw_bytes).decode("ascii"),
                            mime_type=mime_type,
                        )
                    )
                if not content_blocks:
                    content_blocks.append(TextBlock(text='{"status": "ok"}'))
                return (
                    ToolResultMessage(
                        tool_call_id=tool_call.id,
                        tool_name=name,
                        content=content_blocks,
                        is_error=mcp_res.is_error,
                    ),
                    {
                        "agent": "main",
                        "tool_call_id": tool_call.id,
                        "tool_name": name,
                        "arguments": args,
                        "is_error": mcp_res.is_error,
                        "result_preview": (mcp_res.text or "")[:300],
                    },
                    None,
                )

            else:
                raise PermissionError(f"未知或禁止 MainAgent 调用的工具: {name}")

            return (
                ToolResultMessage(
                    tool_call_id=tool_call.id,
                    tool_name=name,
                    content=[TextBlock(text=result_text)],
                    is_error=False,
                ),
                {
                    "agent": "main",
                    "tool_call_id": tool_call.id,
                    "tool_name": name,
                    "arguments": args,
                    "is_error": False,
                    "result_preview": result_text[:300],
                },
                None,
            )

        except (AbortError, asyncio.CancelledError):
            raise
        except Exception as exc:
            err_msg = f"工具 {name} 执行失败: {exc}"
            return (
                ToolResultMessage(
                    tool_call_id=tool_call.id,
                    tool_name=name,
                    content=[TextBlock(text=err_msg)],
                    is_error=True,
                ),
                {
                    "agent": "main",
                    "tool_call_id": tool_call.id,
                    "tool_name": name,
                    "arguments": args,
                    "is_error": True,
                    "result_preview": err_msg[:300],
                },
                None,
            )

    async def run_turn(
        self,
        *,
        card: CardRecord,
        vfs: CardVFS,
        context: LLMContext,
        turn_id: str,
        abort_event: asyncio.Event | None = None,
    ) -> MainAgentResult:
        """执行 MainAgent 单轮流式对话（支持最多 6 轮工具循环、增量广播与 Abort 保留落库）。"""
        # 预解析槽位元数据（失败时仍允许 stream_for_slot 返回统一 StreamErrorEvent）
        resolved_provider_id = ""
        resolved_api_type: ApiType = "openai-completions"
        resolved_model_name = ""
        model_used = ""
        try:
            resolved = self.llm_registry.resolve_slot(card.id, "main")
            resolved_provider_id = resolved.provider.id
            resolved_api_type = resolved.provider.api_type
            resolved_model_name = resolved.model.model_name
            model_used = resolved.model.id
        except Exception:
            pass

        builtin_and_mcp_defs, mcp_map = self._collect_tools()
        active_tools = list(context.tools) if context.tools else builtin_and_mcp_defs
        working_messages: list[Message] = list(context.messages)

        total_usage = _empty_usage_dict()
        tool_trace: list[dict[str, Any]] = []
        media_refs: list[dict[str, Any]] = []
        accumulated_non_tool_blocks: list[AssistantContentBlock] = []
        last_assistant_msg: AssistantMessage | None = None

        def _make_aborted_result(
            *,
            msg: AssistantMessage | None = None,
            extra_blocks: list[AssistantContentBlock] | None = None,
            err_msg: str = "生成已被用户中断",
        ) -> MainAgentResult:
            final_blocks: list[AssistantContentBlock] = list(accumulated_non_tool_blocks)
            if msg is not None and msg.content:
                final_blocks.extend(b for b in msg.content if not isinstance(b, ToolCallBlock))
            elif extra_blocks:
                final_blocks.extend(extra_blocks)

            aborted_msg = (
                msg.model_copy(update={"content": final_blocks, "stop_reason": "aborted"})
                if msg is not None
                else AssistantMessage(
                    content=final_blocks,
                    provider_id=resolved_provider_id,
                    api_type=resolved_api_type,
                    model_name=resolved_model_name,
                    stop_reason="aborted",
                    error_message=err_msg,
                )
            )
            return MainAgentResult(
                assistant_message=aborted_msg,
                assistant_content_dicts=_blocks_to_persistable_dicts(final_blocks, media_refs=media_refs),
                tool_trace=tool_trace,
                usage=total_usage,
                model_used=model_used,
                status="aborted",
                error_message=err_msg,
            )

        for step in range(MAX_MAIN_TOOL_STEPS):
            if abort_event is not None and abort_event.is_set():
                return _make_aborted_result()

            await self.ws_manager.broadcast_transient(
                "phase",
                {"phase": "main_streaming", "turn_id": turn_id},
                card_id=card.id,
            )

            # 最后一步不再提供工具，确保必然产出面向用户的最终正文
            step_tools = active_tools if step < MAX_MAIN_TOOL_STEPS - 1 else []
            step_context = LLMContext(
                system_prompt=context.system_prompt,
                messages=list(working_messages),
                tools=step_tools,
            )
            opts = StreamOptions(
                abort_event=abort_event,
                session_id=card.id,
            )

            step_thinking_chunks: dict[int, list[str]] = {}
            step_text_chunks: dict[int, list[str]] = {}
            step_done: StreamDoneEvent | None = None
            step_error: StreamErrorEvent | None = None

            try:
                async for event in self.llm_registry.stream_for_slot(
                    card.id,
                    "main",
                    step_context,
                    opts,
                ):
                    if isinstance(event, ThinkingDeltaEvent):
                        step_thinking_chunks.setdefault(event.content_index, []).append(event.delta)
                        # 严禁附带 partial 全量文本，仅广播本次增量 delta
                        await self.ws_manager.broadcast_transient(
                            "thinking_delta",
                            {
                                "turn_id": turn_id,
                                "content_index": event.content_index,
                                "delta": event.delta,
                            },
                            card_id=card.id,
                        )
                    elif isinstance(event, TextDeltaEvent):
                        step_text_chunks.setdefault(event.content_index, []).append(event.delta)
                        # 严禁附带 partial 全量文本，仅广播本次增量 delta
                        await self.ws_manager.broadcast_transient(
                            "text_delta",
                            {
                                "turn_id": turn_id,
                                "content_index": event.content_index,
                                "delta": event.delta,
                            },
                            card_id=card.id,
                        )
                    elif isinstance(event, StreamDoneEvent):
                        step_done = event
                        break
                    elif isinstance(event, StreamErrorEvent):
                        step_error = event
                        break

                    # 兜底检测：若底层驱动未及时中断，在消费下一事件前立即响应 abort_event
                    if abort_event is not None and abort_event.is_set():
                        partial_blocks = _build_partial_blocks_from_deltas(
                            step_thinking_chunks,
                            step_text_chunks,
                        )
                        return _make_aborted_result(extra_blocks=partial_blocks)

            except (AbortError, asyncio.CancelledError) as exc:
                partial_blocks = _build_partial_blocks_from_deltas(
                    step_thinking_chunks,
                    step_text_chunks,
                )
                return _make_aborted_result(
                    extra_blocks=partial_blocks,
                    err_msg=str(exc) or "生成已被中断",
                )

            if step_error is not None:
                err_msg_obj = step_error.message
                if err_msg_obj.provider_id and err_msg_obj.model_name:
                    model_used = f"{err_msg_obj.provider_id}/{err_msg_obj.model_name}"
                _accumulate_usage(total_usage, err_msg_obj.usage)

                if step_error.stop_reason == "aborted" or (
                    abort_event is not None and abort_event.is_set()
                ):
                    extra_blocks = (
                        None
                        if err_msg_obj.content
                        else _build_partial_blocks_from_deltas(step_thinking_chunks, step_text_chunks)
                    )
                    return _make_aborted_result(
                        msg=err_msg_obj,
                        extra_blocks=extra_blocks,
                        err_msg=step_error.error_message or "生成已被用户中断",
                    )

                # 普通错误：同样保留已生成内容块供诊断与落库
                final_blocks = list(accumulated_non_tool_blocks)
                if err_msg_obj.content:
                    final_blocks.extend(b for b in err_msg_obj.content if not isinstance(b, ToolCallBlock))
                else:
                    final_blocks.extend(
                        _build_partial_blocks_from_deltas(step_thinking_chunks, step_text_chunks)
                    )
                err_final = err_msg_obj.model_copy(update={"content": final_blocks, "stop_reason": "error"})
                return MainAgentResult(
                    assistant_message=err_final,
                    assistant_content_dicts=_blocks_to_persistable_dicts(final_blocks, media_refs=media_refs),
                    tool_trace=tool_trace,
                    usage=total_usage,
                    model_used=model_used,
                    status="error",
                    error_message=step_error.error_message or err_msg_obj.error_message or "模型流式输出异常",
                )

            if step_done is None:
                partial_blocks = _build_partial_blocks_from_deltas(step_thinking_chunks, step_text_chunks)
                if abort_event is not None and abort_event.is_set():
                    return _make_aborted_result(extra_blocks=partial_blocks)
                final_blocks = [*accumulated_non_tool_blocks, *partial_blocks]
                err_final = AssistantMessage(
                    content=final_blocks,
                    provider_id=resolved_provider_id,
                    api_type=resolved_api_type,
                    model_name=resolved_model_name,
                    stop_reason="error",
                    error_message="模型流提前结束且未返回 done 事件",
                )
                return MainAgentResult(
                    assistant_message=err_final,
                    assistant_content_dicts=_blocks_to_persistable_dicts(final_blocks, media_refs=media_refs),
                    tool_trace=tool_trace,
                    usage=total_usage,
                    model_used=model_used,
                    status="error",
                    error_message="模型流提前结束且未返回 done 事件",
                )

            step_msg = step_done.message
            last_assistant_msg = step_msg
            if step_msg.provider_id and step_msg.model_name:
                model_used = f"{step_msg.provider_id}/{step_msg.model_name}"

            usage_to_add = step_done.usage if _usage_is_nonzero(step_done.usage) else step_msg.usage
            _accumulate_usage(total_usage, usage_to_add)

            tool_calls = [b for b in step_msg.content if isinstance(b, ToolCallBlock)]
            non_tool_blocks = [b for b in step_msg.content if not isinstance(b, ToolCallBlock)]
            accumulated_non_tool_blocks.extend(non_tool_blocks)

            if not tool_calls or step >= MAX_MAIN_TOOL_STEPS - 1:
                final_msg = step_msg.model_copy(
                    update={"content": list(accumulated_non_tool_blocks)}
                )
                return MainAgentResult(
                    assistant_message=final_msg,
                    assistant_content_dicts=_blocks_to_persistable_dicts(
                        accumulated_non_tool_blocks,
                        media_refs=media_refs,
                    ),
                    tool_trace=tool_trace,
                    usage=total_usage,
                    model_used=model_used,
                    status="completed",
                    error_message=None,
                )

            # 进入工具执行阶段
            await self.ws_manager.broadcast_transient(
                "phase",
                {
                    "phase": "tool_running",
                    "turn_id": turn_id,
                    "tools": [tc.name for tc in tool_calls],
                },
                card_id=card.id,
            )
            working_messages.append(step_msg)

            try:
                for tc in tool_calls:
                    if abort_event is not None and abort_event.is_set():
                        return _make_aborted_result()
                    tool_result, trace_entry, maybe_media_ref = await self._execute_tool(
                        card=card,
                        vfs=vfs,
                        turn_id=turn_id,
                        tool_call=tc,
                        mcp_map=mcp_map,
                    )
                    tool_trace.append(trace_entry)
                    if maybe_media_ref is not None:
                        media_refs.append(maybe_media_ref)
                    working_messages.append(tool_result)
            except (AbortError, asyncio.CancelledError) as exc:
                return _make_aborted_result(err_msg=str(exc) or "工具执行阶段被中断")

        # 理论不可达的保底收尾
        final_msg = (
            last_assistant_msg.model_copy(update={"content": list(accumulated_non_tool_blocks)})
            if last_assistant_msg is not None
            else AssistantMessage(
                content=list(accumulated_non_tool_blocks),
                provider_id=resolved_provider_id,
                api_type=resolved_api_type,
                model_name=resolved_model_name,
                stop_reason="stop",
            )
        )
        return MainAgentResult(
            assistant_message=final_msg,
            assistant_content_dicts=_blocks_to_persistable_dicts(
                accumulated_non_tool_blocks,
                media_refs=media_refs,
            ),
            tool_trace=tool_trace,
            usage=total_usage,
            model_used=model_used,
            status="completed",
            error_message=None,
        )
