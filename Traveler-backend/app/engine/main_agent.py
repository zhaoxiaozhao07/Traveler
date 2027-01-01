"""演员流式执行器（MainAgent）：受限路径监狱工具箱、流式事件转发、生图异步回填与 Abort 语义。"""

from __future__ import annotations

import asyncio
import base64
import fnmatch
import inspect
import json
import logging
import re
import time
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.config import Settings
from app.db.models import CardRecord, has_effective_reference_image
from app.llm.registry import LLMRegistry
from app.llm.st_preset_parser import StylePresetRecord, clean_assistant_output_with_preset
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
    UserMessage,
)
from app.llm.utils import AbortError
from app.narrative import prose_error
from app.sandbox.image_schema import (
    detect_image_input_params,
    ensure_required_negative_prompt,
    strip_managed_reference_image_params,
)
from app.sandbox.mcp_hub import MCPExposedTool, MCPHub
from app.sandbox.script_runner import ScriptRunner
from app.sandbox.skill_loader import SkillMeta, discover_skills, load_l2_skill
from app.sandbox.vfs import AgentRole, CardVFS
from app.state.ownership import transfer_error
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MediaWorker, resolve_card_image_cooldown_policy

logger = logging.getLogger(__name__)

# MainAgent 单轮最大工具循环步数，防止工具调用死循环
MAX_MAIN_TOOL_STEPS = 6
# 流式增量广播微合批节流窗口（秒）与字符上限：首帧零延迟直发，后续高频微碎片合批降低 Relay 帧压
_DELTA_BROADCAST_COALESCE_SECONDS = 0.03
_DELTA_BROADCAST_COALESCE_MAX_CHARS = 64
_ALLOWED_TOOL_TOKEN_RE = re.compile(r"[\s,]+")
_INTERNAL_XML_LEAK_RE = re.compile(
    r"<\s*/?\s*(?:user_input|director_note|world_recall|conversation_summary|current_state|image_gen_directive|style_preset_post)\b",
    re.IGNORECASE,
)
_BARE_MACRO_LEAK_RE = re.compile(r"\{\{\s*(?:char|user)\s*\}\}", re.IGNORECASE)


def _has_hard_narrative_leak(text: str) -> bool:
    """判定候选正文是否存在不可软放行的硬性协议泄漏（空文本、未替换宏占位符或内部 XML 标签裸露）。"""
    cleaned = (text or "").strip()
    if not cleaned:
        return True
    return bool(_BARE_MACRO_LEAK_RE.search(cleaned) or _INTERNAL_XML_LEAK_RE.search(cleaned))


class MainAgentResult(BaseModel):
    """MainAgent 单轮流式执行完整结果。"""

    assistant_message: AssistantMessage
    assistant_content_dicts: list[dict[str, Any]] = Field(default_factory=list)
    tool_trace: list[dict[str, Any]] = Field(default_factory=list)
    usage: dict[str, Any] = Field(default_factory=dict)
    model_used: str = ""
    api_type_used: ApiType | None = None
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


def _step_context_tokens(usage: Usage | dict[str, Any] | None) -> int:
    """计算单次主模型调用占用的当前完整上下文长度（非缓存输入 + 缓存读写 + 本步输出）。"""
    if usage is None:
        return 0
    data = usage.model_dump() if isinstance(usage, Usage) else dict(usage)
    return (
        int(data.get("input", 0) or 0)
        + int(data.get("cache_read", 0) or 0)
        + int(data.get("cache_write", 0) or 0)
        + int(data.get("output", 0) or 0)
    )


def _attach_main_telemetry_metrics(
    total_usage: dict[str, Any],
    *,
    elapsed_seconds: float,
    last_context_tokens: int,
    context_window: int | None,
    has_visible_text: bool,
) -> None:
    """将正文 Token、生成速度（tok/s）、当前上下文长度与窗口上限附加到 MainAgent usage 字典中。"""
    raw_out = int(total_usage.get("output", 0) or 0)
    raw_reason = int(total_usage.get("reasoning", 0) or 0)
    if raw_reason > 0 and raw_out >= raw_reason:
        candidate = raw_out - raw_reason
        text_output = raw_out if (candidate == 0 and has_visible_text) else candidate
    else:
        text_output = raw_out
    total_usage["text_output"] = max(0, text_output)

    if elapsed_seconds > 0:
        total_usage["duration_ms"] = max(1, int(round(elapsed_seconds * 1000)))
    if raw_out > 0 and elapsed_seconds >= 0.05:
        total_usage["tps"] = round(raw_out / elapsed_seconds, 1)
    if last_context_tokens > 0:
        total_usage["context_tokens"] = int(last_context_tokens)
    if context_window is not None and context_window > 0:
        total_usage["context_window"] = int(context_window)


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


def _parse_allowed_tools_patterns(raw_spec: str | None) -> list[str]:
    """解析技能 Frontmatter 的 allowed-tools 声明为工具名匹配模式列表。"""
    if not raw_spec or not isinstance(raw_spec, str):
        return []
    patterns: list[str] = []
    seen: set[str] = set()
    for raw_token in _ALLOWED_TOOL_TOKEN_RE.split(raw_spec.strip()):
        token = raw_token.strip()
        if not token:
            continue
        if "(" in token and token.endswith(")"):
            token = token.split("(", 1)[0].strip()
        if token and token not in seen:
            seen.add(token)
            patterns.append(token)
    return patterns


def _check_activated_skills_tool_policy(
    tool_name: str,
    activated_skills: Sequence[SkillMeta],
) -> tuple[bool, list[str]]:
    """校验待调用工具是否符合已激活技能声明的 allowed-tools 白名单。"""
    constrained_patterns: list[str] = []
    seen: set[str] = set()
    for skill in activated_skills:
        for pat in _parse_allowed_tools_patterns(skill.allowed_tools):
            if pat not in seen:
                seen.add(pat)
                constrained_patterns.append(pat)

    if not constrained_patterns or tool_name == "read_skill":
        return True, constrained_patterns

    for pat in constrained_patterns:
        if tool_name == pat or fnmatch.fnmatchcase(tool_name, pat):
            return True, constrained_patterns
    return False, constrained_patterns


def _accepts_kwarg(fn: Callable[..., Any], kwarg_name: str) -> bool:
    """检查目标可调用对象是否支持指定关键字参数或 **kwargs。"""
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return True
        if param.name == kwarg_name and param.kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        ):
            return True
    return False


async def _await_with_abort(
    coro: Awaitable[Any],
    abort_event: asyncio.Event | None,
    *,
    abort_message: str,
) -> Any:
    """配合 abort_event 等待阻塞工具调用，中断时立即取消子任务并抛 AbortError。"""
    if abort_event is None:
        return await coro
    if abort_event.is_set():
        task_to_close = asyncio.ensure_future(coro)
        task_to_close.cancel()
        try:
            await task_to_close
        except BaseException:
            pass
        raise AbortError(abort_message)

    exec_task = asyncio.ensure_future(coro)
    abort_task = asyncio.create_task(abort_event.wait())
    try:
        done, pending = await asyncio.wait(
            {exec_task, abort_task},
            return_when=asyncio.FIRST_COMPLETED,
        )
        for p in pending:
            p.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        if abort_task in done and not exec_task.done():
            raise AbortError(abort_message)
        if exec_task.cancelled():
            raise AbortError(abort_message)
        return exec_task.result()
    except BaseException:
        for task in (exec_task, abort_task):
            if not task.done():
                task.cancel()
        await asyncio.gather(exec_task, abort_task, return_exceptions=True)
        raise


def _build_builtin_main_tools(skill_names: Sequence[str] | None = None) -> list[ToolDef]:
    """动态构造 MainAgent 专属内置工具箱（严格不含 delete_file；无技能时不注册技能工具，有技能时注入 enum）。"""
    tools: list[ToolDef] = [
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
    ]

    valid_skill_names = sorted({s.strip() for s in (skill_names or ()) if s and s.strip()})
    if valid_skill_names:
        tools.extend(
            [
                ToolDef(
                    name="read_skill",
                    description="按需加载角色可用技能的 L2 完整 SKILL.md 指南及附属资源清单。",
                    parameters={
                        "type": "object",
                        "properties": {
                            "name": {
                                "type": "string",
                                "description": "技能名称。",
                                "enum": valid_skill_names,
                            },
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
                            "skill_name": {
                                "type": "string",
                                "description": "技能名称。",
                                "enum": valid_skill_names,
                            },
                            "script_rel_path": {
                                "type": "string",
                                "description": "技能 scripts/ 下的脚本相对路径。",
                            },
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
        )

    return tools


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

    def _discover_main_skills(self, card_dir: Path | None = None) -> dict[str, SkillMeta]:
        """发现当前角色卡演员侧可用技能（含全局共享技能）。"""
        if card_dir is not None:
            return discover_skills(
                card_dir / "MainAgentWorkSpace" / "Skills",
                self.settings.global_skills_dir,
            )
        return discover_skills(self.settings.global_skills_dir, self.settings.global_skills_dir)

    def build_tool_defs(
        self,
        *,
        vfs: CardVFS | None = None,
        card_dir: Path | None = None,
        allow_image_tools: bool = True,
        card: CardRecord | None = None,
    ) -> list[ToolDef]:
        """动态构造当前可供 MainAgent 调用的全部工具定义（内置工具 + 按需技能工具 + 授权 MCP 工具）。"""
        resolved_card_dir = card_dir if card_dir is not None else (vfs.card_dir if vfs is not None else None)
        tool_defs, _ = self._collect_tools(
            card_dir=resolved_card_dir,
            allow_image_tools=allow_image_tools,
            card=card,
        )
        return tool_defs

    def _collect_tools(
        self,
        *,
        card_dir: Path | None = None,
        allow_image_tools: bool = True,
        card: CardRecord | None = None,
    ) -> tuple[list[ToolDef], dict[str, MCPExposedTool]]:
        """收集 MainAgent 动态内置工具及 mcp_hub 暴露给 main 角色的工具映射。"""
        skills = self._discover_main_skills(card_dir)
        tool_defs = _build_builtin_main_tools(list(skills.keys()))
        mcp_map: dict[str, MCPExposedTool] = {}
        ref_active = (
            has_effective_reference_image(
                card.image_gen_config,
                avatar_media_id=card.avatar_media_id,
            )
            if card is not None
            else False
        )
        explicit_ref_param = (
            card.image_gen_config.reference_image_param if card is not None else None
        )
        if self.mcp_hub is not None:
            for mcp_tool in self.mcp_hub.list_tools_for_agent("main"):
                if not allow_image_tools and mcp_tool.is_image_tool:
                    continue
                mcp_map[mcp_tool.exposed_name] = mcp_tool
                tool_desc = mcp_tool.description
                tool_params = dict(mcp_tool.input_schema)
                if (
                    mcp_tool.is_image_tool
                    and ref_active
                    and (
                        detect_image_input_params(mcp_tool.input_schema)
                        or (explicit_ref_param or "").strip()
                    )
                ):
                    tool_params = strip_managed_reference_image_params(
                        mcp_tool.input_schema,
                        explicit_param=explicit_ref_param,
                    )
                    tool_desc = (
                        f"{tool_desc}\n"
                        "[系统托管说明：固定参考图已由宿主在后台自动绑定注入，调用时仅需填写画面描述及相关生成参数，无需提供参考图参数。]"
                    )
                tool_defs.append(
                    ToolDef(
                        name=mcp_tool.exposed_name,
                        description=tool_desc,
                        parameters=tool_params,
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
        activated_skills: list[SkillMeta],
        abort_event: asyncio.Event | None = None,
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
                activated_skills=activated_skills,
                abort_event=abort_event,
            )
        except (AbortError, asyncio.CancelledError) as exc:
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
        activated_skills: list[SkillMeta],
        abort_event: asyncio.Event | None = None,
    ) -> tuple[ToolResultMessage, dict[str, Any], dict[str, Any] | None]:
        """执行单个 MainAgent 工具核心逻辑，严格经 AgentRole.MAIN 路径监狱、技能约束与生图异步拦截。"""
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

        # Skill 运行时契约：若已激活技能声明了 allowed-tools，强制校验工具是否在允许范围内
        allowed, allowed_patterns = _check_activated_skills_tool_policy(name, activated_skills)
        if not allowed:
            err_text = (
                f"工具 '{name}' 被已激活技能的 allowed-tools 策略拦截"
                f"（仅允许: {', '.join(allowed_patterns)}）"
            )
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
                    "blocked_by_skill_allowed_tools": True,
                    "allowed_tools": allowed_patterns,
                    "result_preview": err_text[:300],
                },
                None,
            )

        extra_trace: dict[str, Any] = {}

        try:
            if name == "read_file":
                path = str(args.get("path", ""))
                result_text = await vfs.read_file(AgentRole.MAIN, path)

            elif name in {"write_file", "edit_file", "delete_file"}:
                raise PermissionError("前台演员不能改写角色档案或记忆")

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
                if all(existing.name != skill.name for existing in activated_skills):
                    activated_skills.append(skill)
                extra_trace["activated_skill"] = skill.name
                if skill.allowed_tools:
                    extra_trace["allowed_tools"] = _parse_allowed_tools_patterns(skill.allowed_tools)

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
                run_kwargs: dict[str, Any] = {
                    "skill": skill,
                    "script_rel_path": script_rel_path,
                    "args": script_args,
                    "cwd": vfs.get_workspace_dir(AgentRole.MAIN),
                    "caller_role": AgentRole.MAIN,
                }
                if abort_event is not None and _accepts_kwarg(
                    self.script_runner.run_skill_script, "abort_event"
                ):
                    run_kwargs["abort_event"] = abort_event
                run_res = await _await_with_abort(
                    self.script_runner.run_skill_script(**run_kwargs),
                    abort_event,
                    abort_message="MainAgent 技能脚本执行被中断",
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
                    if card.image_gen_config.mode == "off":
                        raise PermissionError("当前角色卡已关闭生图工具调用")
                    sanitized_args = ensure_required_negative_prompt(
                        mcp_tool.input_schema,
                        dict(args),
                    )
                    prompt_summary = _extract_image_prompt_summary(sanitized_args)
                    bypass_cd, override_turns = resolve_card_image_cooldown_policy(
                        card.image_gen_config
                    )
                    enqueue_kwargs: dict[str, Any] = {
                        "card_id": card.id,
                        "turn_id": turn_id,
                        "exposed_tool_name": mcp_tool.exposed_name,
                        "arguments": sanitized_args,
                        "prompt_summary": prompt_summary,
                    }
                    if _accepts_kwarg(self.media_worker.enqueue_image_generation, "bypass_cooldown"):
                        enqueue_kwargs["bypass_cooldown"] = bypass_cd
                    if _accepts_kwarg(
                        self.media_worker.enqueue_image_generation, "override_min_turns"
                    ):
                        enqueue_kwargs["override_min_turns"] = override_turns
                    enqueue_res = await self.media_worker.enqueue_image_generation(
                        **enqueue_kwargs
                    )
                    res_text = json.dumps(enqueue_res, ensure_ascii=False)
                    media_ref: dict[str, Any] | None = None
                    if enqueue_res.get("status") == "queued" and enqueue_res.get("media_id"):
                        media_ref = {
                            "type": "media_ref",
                            "media_id": str(enqueue_res["media_id"]),
                            "status": "pending",
                        }
                    trace_entry: dict[str, Any] = {
                        "agent": "main",
                        "tool_call_id": tool_call.id,
                        "tool_name": name,
                        "arguments": sanitized_args,
                        "is_error": False,
                        "is_image_tool": True,
                        "media_status": enqueue_res.get("status"),
                        "media_id": enqueue_res.get("media_id"),
                        "result_preview": res_text[:300],
                    }
                    if has_effective_reference_image(
                        card.image_gen_config,
                        avatar_media_id=card.avatar_media_id,
                    ) and (
                        detect_image_input_params(mcp_tool.input_schema)
                        or (card.image_gen_config.reference_image_param or "").strip()
                    ):
                        trace_entry["reference_image_source"] = (
                            card.image_gen_config.reference_image_source
                        )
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
                call_kwargs: dict[str, Any] = {}
                if abort_event is not None and _accepts_kwarg(
                    self.mcp_hub.call_exposed_tool, "abort_event"
                ):
                    call_kwargs["abort_event"] = abort_event
                mcp_res = await _await_with_abort(
                    self.mcp_hub.call_exposed_tool(mcp_tool.exposed_name, args, **call_kwargs),
                    abort_event,
                    abort_message="MainAgent MCP 工具执行被中断",
                )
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
                    **extra_trace,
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
        pending_offers: dict[str, str] | None = None,
        user_text: str = '',
        style_preset: StylePresetRecord | None = None,
        abort_event: asyncio.Event | None = None,
    ) -> MainAgentResult:
        """执行 MainAgent 单轮流式对话（支持最多 6 轮工具循环、增量广播与 Abort 保留落库）。"""
        # 预解析槽位元数据（失败时仍允许 stream_for_slot 返回统一 StreamErrorEvent）
        resolved_provider_id = ""
        resolved_api_type: ApiType = "openai-completions"
        resolved_model_name = ""
        resolved_context_window: int | None = None
        model_used = ""
        try:
            resolved = self.llm_registry.resolve_slot(card.id, "main")
            resolved_provider_id = resolved.provider.id
            resolved_api_type = resolved.provider.api_type
            resolved_model_name = resolved.model.model_name
            resolved_context_window = (
                int(resolved.model.context_window)
                if resolved.model.context_window and resolved.model.context_window > 0
                else None
            )
            model_used = resolved.model.id
        except Exception:
            pass

        allow_img_tools = card.image_gen_config.mode != "off"
        builtin_and_mcp_defs, mcp_map = self._collect_tools(
            card_dir=vfs.card_dir,
            allow_image_tools=allow_img_tools,
            card=card,
        )
        active_tools = list(context.tools) if context.tools else builtin_and_mcp_defs
        working_messages: list[Message] = list(context.messages)

        total_usage = _empty_usage_dict()
        llm_elapsed_seconds = 0.0
        last_step_context_tokens = 0
        tool_trace: list[dict[str, Any]] = []
        media_refs: list[dict[str, Any]] = []
        activated_skills: list[SkillMeta] = []
        accumulated_non_tool_blocks: list[AssistantContentBlock] = []
        last_assistant_msg: AssistantMessage | None = None
        api_type_used: ApiType | None = resolved_api_type if model_used else None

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
                api_type_used=aborted_msg.api_type or api_type_used,
                status="aborted",
                error_message=err_msg,
            )

        for step in range(MAX_MAIN_TOOL_STEPS):
            if abort_event is not None and abort_event.is_set():
                return _make_aborted_result()

            await self.ws_manager.broadcast_transient(
                "phase",
                {
                    "phase": "main_streaming",
                    "turn_id": turn_id,
                    "supports_state_phase": True,
                },
                card_id=card.id,
            )

            # 最后一步不再提供工具，确保必然产出面向用户的最终正文
            step_tools = active_tools if step < MAX_MAIN_TOOL_STEPS - 1 else []
            step_context = LLMContext(
                system_prompt=context.system_prompt,
                messages=list(working_messages),
                tools=step_tools,
            )
            preset_sampling = (
                style_preset.sampling
                if (style_preset is not None and style_preset.sampling.apply_sampling)
                else None
            )
            opts = StreamOptions(
                temperature=(
                    preset_sampling.temperature
                    if (preset_sampling is not None and preset_sampling.temperature is not None)
                    else None
                ),
                top_p=preset_sampling.top_p if preset_sampling is not None else None,
                frequency_penalty=(
                    preset_sampling.frequency_penalty if preset_sampling is not None else None
                ),
                presence_penalty=(
                    preset_sampling.presence_penalty if preset_sampling is not None else None
                ),
                abort_event=abort_event,
                session_id=card.id,
                prompt_agent="main",
                apply_pinned_prompt=card.use_pinned_system_prompts,
            )

            step_thinking_chunks: dict[int, list[str]] = {}
            step_text_chunks: dict[int, list[str]] = {}
            step_done: StreamDoneEvent | None = None
            step_error: StreamErrorEvent | None = None

            # 流式增量微合批缓冲：每段首帧零延迟直发，后续 30ms 内同类同索引小碎片合并发送，
            # 显著降低公网 Relay 加密帧频与慢消费者 1013 风险，并严格在切换/完成/中断/异常前刷出。
            pending_delta_type: str | None = None
            pending_delta_index: int | None = None
            pending_delta_parts: list[str] = []
            pending_delta_chars = 0
            last_delta_sent_at = 0.0
            emitted_first_keys: set[tuple[str, int]] = set()

            async def _flush_pending_delta(
                _parts: list[str] = pending_delta_parts,
            ) -> None:
                nonlocal pending_delta_type, pending_delta_index, pending_delta_chars, last_delta_sent_at
                if not _parts or pending_delta_type is None or pending_delta_index is None:
                    _parts.clear()
                    pending_delta_chars = 0
                    return
                merged = "".join(_parts)
                ev_type = pending_delta_type
                c_idx = pending_delta_index
                _parts.clear()
                pending_delta_chars = 0
                pending_delta_type = None
                pending_delta_index = None
                last_delta_sent_at = time.monotonic()
                await self.ws_manager.broadcast_transient(
                    ev_type,
                    {
                        "turn_id": turn_id,
                        "content_index": c_idx,
                        "delta": merged,
                    },
                    card_id=card.id,
                )

            async def _emit_delta_throttled(
                ev_type: str,
                content_index: int,
                delta: str,
                _parts: list[str] = pending_delta_parts,
                _first_keys: set[tuple[str, int]] = emitted_first_keys,
            ) -> None:
                nonlocal pending_delta_type, pending_delta_index, pending_delta_chars, last_delta_sent_at
                if not delta:
                    return
                key = (ev_type, content_index)
                now_mono = time.monotonic()

                # 切换事件类型或 content_index 前必须先保序刷出旧缓冲
                if _parts and (
                    pending_delta_type != ev_type or pending_delta_index != content_index
                ):
                    await _flush_pending_delta()

                # 每个分段的首帧立即直发保证 TTFT 零延迟
                if key not in _first_keys:
                    _first_keys.add(key)
                    last_delta_sent_at = now_mono
                    await self.ws_manager.broadcast_transient(
                        ev_type,
                        {
                            "turn_id": turn_id,
                            "content_index": content_index,
                            "delta": delta,
                        },
                        card_id=card.id,
                    )
                    return

                pending_delta_type = ev_type
                pending_delta_index = content_index
                _parts.append(delta)
                pending_delta_chars += len(delta)

                if (
                    now_mono - last_delta_sent_at >= _DELTA_BROADCAST_COALESCE_SECONDS
                    or pending_delta_chars >= _DELTA_BROADCAST_COALESCE_MAX_CHARS
                ):
                    await _flush_pending_delta()

            step_started_at = time.monotonic()
            try:
                async for event in self.llm_registry.stream_for_slot(
                    card.id,
                    "main",
                    step_context,
                    opts,
                ):
                    if isinstance(event, ThinkingDeltaEvent):
                        step_thinking_chunks.setdefault(event.content_index, []).append(event.delta)
                        # 严禁附带 partial 全量文本，仅广播增量 delta
                        await _emit_delta_throttled(
                            "thinking_delta",
                            event.content_index,
                            event.delta,
                        )
                    elif isinstance(event, TextDeltaEvent):
                        step_text_chunks.setdefault(event.content_index, []).append(event.delta)
                        # 严禁附带 partial 全量文本，仅广播增量 delta
                        await _emit_delta_throttled(
                            "text_delta",
                            event.content_index,
                            event.delta,
                        )
                    elif isinstance(event, StreamDoneEvent):
                        await _flush_pending_delta()
                        step_done = event
                        break
                    elif isinstance(event, StreamErrorEvent):
                        await _flush_pending_delta()
                        step_error = event
                        break

                    # 兜底检测：若底层驱动未及时中断，在消费下一事件前立即响应 abort_event
                    if abort_event is not None and abort_event.is_set():
                        await _flush_pending_delta()
                        partial_blocks = _build_partial_blocks_from_deltas(
                            step_thinking_chunks,
                            step_text_chunks,
                        )
                        return _make_aborted_result(extra_blocks=partial_blocks)

                await _flush_pending_delta()

            except (AbortError, asyncio.CancelledError) as exc:
                try:
                    await _flush_pending_delta()
                except Exception:
                    pass
                partial_blocks = _build_partial_blocks_from_deltas(
                    step_thinking_chunks,
                    step_text_chunks,
                )
                return _make_aborted_result(
                    extra_blocks=partial_blocks,
                    err_msg=str(exc) or "生成已被中断",
                )
            finally:
                llm_elapsed_seconds += max(0.0, time.monotonic() - step_started_at)

            if step_error is not None:
                err_msg_obj = step_error.message
                if err_msg_obj.provider_id and err_msg_obj.model_name:
                    model_used = f"{err_msg_obj.provider_id}/{err_msg_obj.model_name}"
                if err_msg_obj.api_type:
                    api_type_used = err_msg_obj.api_type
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
                    api_type_used=api_type_used,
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
                    api_type_used=api_type_used,
                    status="error",
                    error_message="模型流提前结束且未返回 done 事件",
                )

            step_msg = step_done.message
            last_assistant_msg = step_msg
            if step_msg.provider_id and step_msg.model_name:
                model_used = f"{step_msg.provider_id}/{step_msg.model_name}"
            if step_msg.api_type:
                api_type_used = step_msg.api_type

            usage_to_add = step_done.usage if _usage_is_nonzero(step_done.usage) else step_msg.usage
            _accumulate_usage(total_usage, usage_to_add)
            step_ctx = _step_context_tokens(usage_to_add)
            if step_ctx > 0:
                last_step_context_tokens = step_ctx

            tool_calls = [b for b in step_msg.content if isinstance(b, ToolCallBlock)]
            non_tool_blocks = [b for b in step_msg.content if not isinstance(b, ToolCallBlock)]
            accumulated_non_tool_blocks.extend(non_tool_blocks)

            if not tool_calls or step >= MAX_MAIN_TOOL_STEPS - 1:
                # 先按生效文风预设执行外壳解包与输出净化正则，再进入叙事契约终审
                if style_preset is not None:
                    cleaned_blocks: list[AssistantContentBlock] = []
                    for blk in accumulated_non_tool_blocks:
                        if isinstance(blk, TextBlock):
                            cleaned_txt = clean_assistant_output_with_preset(
                                blk.text,
                                style_preset,
                                for_history_prompt_only=False,
                            )
                            cleaned_blocks.append(blk.model_copy(update={"text": cleaned_txt}))
                        else:
                            cleaned_blocks.append(blk)
                    accumulated_non_tool_blocks = cleaned_blocks

                # 只重写可见正文，不重跑工具；最终 turn_completed 是持久化正文的权威版本。
                visible = "\n".join(b.text for b in accumulated_non_tool_blocks if isinstance(b, TextBlock))

                def review(text: str) -> str | None:
                    issue = prose_error(text, card.role_contract, user_text=user_text)
                    return issue or transfer_error(pending_offers or {}, text)

                issue = review(visible)
                if issue:
                    polishing_payload: dict[str, Any] = {"phase": "narrative_polishing"}
                    if turn_id is not None:
                        polishing_payload["turn_id"] = turn_id
                    await self.ws_manager.broadcast_transient(
                        "phase",
                        polishing_payload,
                        card_id=card.id,
                    )
                    corr_started_at = time.monotonic()
                    correction = await self.llm_registry.complete_for_slot(
                        card.id, "main", LLMContext(
                            system_prompt=context.system_prompt,
                            messages=[*working_messages, AssistantMessage(content=[TextBlock(text=visible)]),
                                      UserMessage(content=f"【旁白校对】{issue}。按角色契约原意重写，仅返回完整正文，不调用工具。")],
                            tools=[],
                        ), opts,
                    )
                    llm_elapsed_seconds += max(0.0, time.monotonic() - corr_started_at)
                    _accumulate_usage(total_usage, correction.usage)
                    corr_ctx = _step_context_tokens(correction.usage)
                    if corr_ctx > 0:
                        last_step_context_tokens = corr_ctx
                    fixed = [b for b in correction.content if isinstance(b, TextBlock)]
                    if style_preset is not None:
                        fixed = [
                            b.model_copy(
                                update={
                                    "text": clean_assistant_output_with_preset(
                                        b.text,
                                        style_preset,
                                        for_history_prompt_only=False,
                                    )
                                }
                            )
                            for b in fixed
                        ]
                    fixed_text = "\n".join(b.text for b in fixed).strip()
                    if correction.stop_reason == "aborted":
                        return _make_aborted_result()
                    post_issue = review(fixed_text) if (correction.stop_reason == "stop" and fixed_text) else issue
                    failed = correction.stop_reason != "stop" or not fixed_text or bool(post_issue)
                    if not failed:
                        tool_trace.append({"type": "narrative_review", "reason": issue, "corrected": True})
                        accumulated_non_tool_blocks = list(fixed)
                        step_msg = correction
                    else:
                        # 柔性防毁文降级：若二次重写仍命中轻微启发式正则，只要候选正文非空且无硬性宏/XML协议泄漏，保留可读正文软放行
                        can_use_fixed = (
                            correction.stop_reason == "stop"
                            and bool(fixed_text)
                            and not _has_hard_narrative_leak(fixed_text)
                        )
                        can_use_original = bool(visible.strip()) and not _has_hard_narrative_leak(visible)
                        if can_use_fixed or can_use_original:
                            if can_use_fixed:
                                accumulated_non_tool_blocks = list(fixed)
                                step_msg = correction
                            tool_trace.append(
                                {
                                    "type": "narrative_review",
                                    "reason": issue,
                                    "post_issue": str(post_issue or ""),
                                    "corrected": False,
                                    "soft_accepted": True,
                                }
                            )
                        else:
                            tool_trace.append({"type": "narrative_review", "reason": issue, "corrected": False})
                            _attach_main_telemetry_metrics(
                                total_usage,
                                elapsed_seconds=llm_elapsed_seconds,
                                last_context_tokens=last_step_context_tokens,
                                context_window=resolved_context_window,
                                has_visible_text=False,
                            )
                            return MainAgentResult(
                                assistant_message=correction.model_copy(update={"content": [], "stop_reason": "error"}),
                                assistant_content_dicts=[], status="error", error_message=f"叙事校验未通过：{issue}",
                                tool_trace=tool_trace, usage=total_usage, model_used=model_used, api_type_used=api_type_used,
                            )
                final_msg = step_msg.model_copy(
                    update={"content": list(accumulated_non_tool_blocks)}
                )
                has_visible = any(
                    isinstance(b, TextBlock) and bool(b.text.strip())
                    for b in accumulated_non_tool_blocks
                )
                _attach_main_telemetry_metrics(
                    total_usage,
                    elapsed_seconds=llm_elapsed_seconds,
                    last_context_tokens=last_step_context_tokens,
                    context_window=resolved_context_window,
                    has_visible_text=has_visible,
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
                    api_type_used=api_type_used,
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
                        activated_skills=activated_skills,
                        abort_event=abort_event,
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
            api_type_used=api_type_used,
            status="completed",
            error_message=None,
        )
