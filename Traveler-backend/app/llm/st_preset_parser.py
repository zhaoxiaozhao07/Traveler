"""酒馆（SillyTavern）Chat Completion 文风预设解析、清洗、分组提取与运行时装配引擎。

核心设计原则：
1. 纯确定性解析与静态提取，绝不执行第三方 JavaScript（彻底杜绝 XSS/RCE）；
2. 自动兼容主流 SillyTavern OpenAI/Claude/DeepSeek 预设 JSON（prompts 数组/字典、prompt_order 多分组）；
3. 基于双锚点（charDescription 与 chatHistory）将启用条目映射为缓存安全的前区（Pre-Char / Post-Char）
   与当轮尾部近因后区（Post-History Ephemeral），兼顾 Prefix Cache 100% 命中与强控风能力；
4. 自动体检与 Traveler 原生架构重叠的外壳区块标签（<正文>/<摘要>/<状态>/<选项>/<预演>），
   默认非破坏性休眠，保留开关供用户按需调整；
5. 对 extensions.regex_scripts 执行安全转换与 Python re 编译预检，不兼容的 JS 变长后行断言自动标记跳过。
"""

from __future__ import annotations

import datetime
import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.narrative import RoleContract

# 上传预设 JSON 最大体积限制（5MB）
MAX_ST_PRESET_BYTES = 5 * 1024 * 1024
# 单条正则模式最大长度与清洗文本最大长度保护
MAX_PRESET_REGEX_LEN = 4000
MAX_REGEX_APPLY_TEXT_LEN = 60_000

StylePresetSection = Literal["pre_char", "post_char", "post_history", "in_chat_depth", "marker"]
StylePresetSlotOverride = Literal["auto", "pre_char", "post_char", "post_history"]
StylePresetMode = Literal["inherit", "custom", "off"]

# 酒馆内置结构定位锚点集合（在 Traveler 中由原生工作区文件/历史/工具承载）
_ST_KNOWN_MARKERS: frozenset[str] = frozenset(
    {
        "personaDescription",
        "worldInfoBefore",
        "charDescription",
        "charPersonality",
        "worldInfoAfter",
        "scenario",
        "dialogueExamples",
        "chatHistory",
        "agentTask",
        "agentSystemPrompt",
        "agentResults",
    }
)

# 重叠区块外壳识别正则（与 Traveler 原生状态师/压缩器/帮写师/前端渲染重叠）
_OVERLAP_BLOCK_CONTENT_RE = re.compile(
    r"(?:<(?:正文|摘要|状态|选项|预演|status|options|summary)\b|</(?:正文|摘要|状态|选项|预演|status|options|summary)>)",
    re.IGNORECASE,
)
_OVERLAP_BLOCK_NAME_RE = re.compile(
    r"(?:正文标签|场记|状态栏|行动选项|^摘要$)",
    re.IGNORECASE,
)

# 通用标题分隔行匹配（如 "── 玩家代行（单选）"、"=== 文风 ==="）
_SEPARATOR_TITLE_RE = re.compile(
    r"^[\s─━═\-=*·•【\[]*(.+?)(?:[（(]\s*(单选|多选)\s*[)）])?[\s─━═\-=*·•】\]]*$"
)
# 用于检测危险嵌套量词以防 ReDoS
_DANGEROUS_NESTED_QUANTIFIER_RE = re.compile(
    r"\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?{]"
)

# 酒馆注释宏与变量宏清理正则
_ST_COMMENT_MACRO_RE = re.compile(r"\{\{\s*//[\s\S]*?\}\}")
_ST_TRIM_MACRO_RE = re.compile(r"\{\{\s*trim\s*\}\}", re.IGNORECASE)
_ST_USER_MACRO_RE = re.compile(r"(?:\{\{\s*user\s*\}\}|<\s*user\s*>)", re.IGNORECASE)
_ST_CHAR_MACRO_RE = re.compile(r"(?:\{\{\s*char\s*\}\}|<\s*char\s*>)", re.IGNORECASE)
_ST_DATE_MACRO_RE = re.compile(r"\{\{\s*date\s*\}\}", re.IGNORECASE)
_ST_TIME_MACRO_RE = re.compile(r"\{\{\s*time\s*\}\}", re.IGNORECASE)
_ST_RESIDUAL_MACRO_RE = re.compile(r"\{\{[^{}]*\}\}")

# 输出兜底解包正则
_OUTPUT_BODY_BLOCK_RE = re.compile(r"<正文>\s*([\s\S]+?)\s*</正文>")
_OUTPUT_AUX_BLOCKS_RE = re.compile(
    r"<(?:预演|摘要|状态|选项)\b[^>]*>[\s\S]*?</(?:预演|摘要|状态|选项)>[ \t]*(?:\r?\n)?",
    re.IGNORECASE,
)
_OUTPUT_LEAKED_THINK_RE = re.compile(
    r"(?:<think(?:\s[^<>]*)?>[\s\S]*?</think>|<\|begin_of_thinking\|>[\s\S]*?<\|end_of_thinking\|>)[ \t]*(?:\r?\n)?",
    re.IGNORECASE,
)
_MULTI_EMPTY_LINES_RE = re.compile(r"\r?\n(?:[ \t]*\r?\n){2,}")

# 强制中文内部推理思考约束文本
CHINESE_REASONING_DIRECTIVE = (
    "【内部推理语种约束】若本轮启用内部思考/推理过程（Thinking/Reasoning），"
    "思考过程亦须全程使用简体中文围绕当前人物处境、信息边界与自然表达推演，"
    "严禁使用英文列提纲，严禁在中文正文中夹杂英文单词。"
)

# 后置契约优先级收口护栏
POST_HISTORY_CONTRACT_GUARD = (
    "（内部优先级说明：叙事人称、视角边界与玩家指代一律以顶部【角色归属契约】为准；"
    "请直接输出纯净叙事正文，严禁输出 <正文>/<摘要>/<状态>/<选项>/<预演> 等区块标签或提及任何 internal 标签。）"
)

# 玩家帮写/扩写（PlayerPredictor）同源文风预设视角与篇幅收口护栏
PLAYER_ASSIST_PRESET_GUARD = (
    "（视角与篇幅适配说明：以上文风、口语自然度、句式复查与场景连续性规范与主对话共享，以保持玩家发言与剧情正文笔触统一；"
    "注意本次任务固定为【纯玩家本人视角代笔/扩写】，凡规范中涉及发言与行动主体的要求均作用于玩家本人，"
    "严禁越权代写对方角色的反应或回答；最终字数一律以本次帮写任务指定的目标字数区间为准，"
    "请直接输出纯净回复正文，严禁输出 <正文>/<摘要>/<状态>/<选项>/<预演> 等任何区块标签。）"
)

# 仅针对 NPC 视角且与玩家代笔正交互斥的分组/条目识别正则
_PLAYER_ASSIST_SKIP_GROUP_RE = re.compile(
    r"^(?:代行|玩家代行|人称|叙事人称|态度|字数|篇幅|word\s*count|length)$",
    re.IGNORECASE,
)
_PLAYER_ASSIST_SKIP_NAME_RE = re.compile(
    r"^(?:Main Prompt|主提示词|玩家权限|不抢话|有限代行|字数统计规则)$|^字数\s*[·:：]",
    re.IGNORECASE,
)
_PLAYER_ASSIST_SKIP_CONTENT_RE = re.compile(
    r"(?:【正文目标|【正文计字】|【代行档|【权限边界】|不补写玩家的言语、动作)",
    re.IGNORECASE,
)


class STPresetParseError(ValueError):
    """酒馆预设 JSON 格式非法、超限或无法解析时抛出。"""


class StylePresetPromptItem(BaseModel):
    """标准化后的单条文风预设提示词模块。"""

    identifier: str
    name: str
    enabled: bool = True
    default_enabled: bool = True
    marker: bool = False
    is_separator: bool = False
    role: Literal["system", "user", "assistant"] = "system"
    content: str = ""
    section_hint: StylePresetSection = "post_history"
    slot_override: StylePresetSlotOverride = "auto"
    injection_position: int | None = None
    injection_depth: int | None = None
    injection_order: int | None = None
    auto_disabled_reason: str | None = None


class StylePresetGroupOption(BaseModel):
    """分组中的单个条目引用。"""

    identifier: str
    label: str


class StylePresetUIGroup(BaseModel):
    """面向双端界面的分组与单选互斥结构。"""

    id: str
    title: str
    kind: Literal["radio", "checkbox", "adult"] = "checkbox"
    collapsed_by_default: bool = False
    items: list[StylePresetGroupOption] = Field(default_factory=list)


class StylePresetSampling(BaseModel):
    """预设附带的可选采样参数包（默认不覆盖模型槽位原有配置）。"""

    apply_sampling: bool = False
    temperature: float | None = Field(default=None, ge=0.0, le=2.0)
    top_p: float | None = Field(default=None, gt=0.0, le=1.0)
    frequency_penalty: float | None = Field(default=None, ge=-2.0, le=2.0)
    presence_penalty: float | None = Field(default=None, ge=-2.0, le=2.0)


class StylePresetRegexRule(BaseModel):
    """经安全预检后的纯文本清洗正则规则。"""

    id: str
    name: str
    pattern: str
    flags: str = ""
    replace: str = ""
    enabled: bool = True
    prompt_only: bool = False
    markdown_only: bool = False
    compatible: bool = True
    skip_reason: str | None = None


class StylePresetPolicy(BaseModel):
    """预设运行时注入与净化策略。"""

    post_history_placement: Literal["tail_ephemeral", "system_end"] = "tail_ephemeral"
    depth_injection_policy: Literal["clamp_to_tail", "strict_depth"] = "clamp_to_tail"
    enforce_chinese_reasoning: bool = True
    auto_unwrap_output_blocks: bool = True


class CardStylePresetOverrides(BaseModel):
    """单卡局部档位开关、文本与策略覆写配置。"""

    enabled_identifiers: list[str] = Field(default_factory=list)
    disabled_identifiers: list[str] = Field(default_factory=list)
    content_overrides: dict[str, str] = Field(default_factory=dict)
    policy_overrides: dict[str, Any] = Field(default_factory=dict)


class StylePresetRecord(BaseModel):
    """style_presets 表完整领域模型。"""

    id: str
    name: str
    description: str = ""
    source_format: Literal["sillytavern_oai", "native"] = "sillytavern_oai"
    prompts: list[StylePresetPromptItem] = Field(default_factory=list)
    ui_groups: list[StylePresetUIGroup] = Field(default_factory=list)
    lite_identifiers: list[str] = Field(default_factory=list)
    sampling: StylePresetSampling = Field(default_factory=StylePresetSampling)
    regex_rules: list[StylePresetRegexRule] = Field(default_factory=list)
    policy: StylePresetPolicy = Field(default_factory=StylePresetPolicy)
    import_report: dict[str, Any] = Field(default_factory=dict)
    created_at: int = 0
    updated_at: int = 0


@dataclass
class CompiledStylePreset:
    """面向 MainAgent 单轮上下文装配的编译后文风预设片段。"""

    preset_id: str
    preset_name: str
    pre_char_text: str = ""
    post_char_text: str = ""
    post_history_text: str = ""
    strict_depth_injections: list[tuple[int, str]] = field(default_factory=list)
    pre_chat_fingerprint: str = ""


@dataclass
class CompiledPlayerAssistPreset:
    """面向玩家帮写/扩写（PlayerPredictor）编译的同源文风预设产物。"""

    preset_id: str
    preset_name: str
    system_style_text: str = ""
    tail_style_text: str = ""


def _strip_control_and_symbol_prefix(text: str) -> str:
    """清理标题中非文字装饰符号（如私用区或增补平面的图形符号），保证界面展示整洁。"""
    cleaned_chars: list[str] = []
    for ch in text:
        cp = ord(ch)
        if cp >= 0x1F000 or (0x2600 <= cp <= 0x27BF):
            continue
        cleaned_chars.append(ch)
    result = "".join(cleaned_chars).strip()
    return result or text.strip()


def _extract_balanced_json_after(script_text: str, anchor: str) -> dict[str, Any] | None:
    """使用括号深度与字符串状态机从文本中静态提取紧跟 anchor 后的 JSON 对象（零脚本执行）。"""
    idx = script_text.find(anchor)
    if idx < 0:
        return None
    start = script_text.find("{", idx + len(anchor))
    if start < 0:
        return None

    depth = 0
    in_string = False
    escaped = False
    end = -1
    for pos in range(start, len(script_text)):
        ch = script_text[pos]
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                end = pos + 1
                break
    if end <= start:
        return None
    try:
        parsed = json.loads(script_text[start:end])
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _parse_js_regex_literal(raw_find: str) -> tuple[str, str]:
    """解析 SillyTavern 正则脚本的 /pattern/flags 字符串，返回 (pattern, python_flags_str)。"""
    cleaned = (raw_find or "").strip()
    if len(cleaned) >= 2 and cleaned.startswith("/"):
        last_slash = cleaned.rfind("/")
        if last_slash > 0:
            raw_pattern = cleaned[1:last_slash]
            raw_flags = cleaned[last_slash + 1 :]
            # 仅保留 Python re 对应的标志位（忽略 g/u/y）
            py_flags = "".join(ch for ch in raw_flags.lower() if ch in ("i", "m", "s"))
            return raw_pattern, py_flags
    return cleaned, ""


def _convert_js_replace_to_python(replace_str: str) -> str:
    """将 JS replace 字符串中的 $1/$2/$$ 捕获组引用安全转换为 Python re.sub 语法。"""
    if not replace_str:
        return ""
    out: list[str] = []
    idx = 0
    n = len(replace_str)
    while idx < n:
        ch = replace_str[idx]
        if ch == "$" and idx + 1 < n:
            nxt = replace_str[idx + 1]
            if nxt == "$":
                out.append("$")
                idx += 2
                continue
            if nxt == "&":
                out.append(r"\g<0>")
                idx += 2
                continue
            if nxt.isdigit():
                end_d = idx + 2
                while end_d < n and replace_str[end_d].isdigit():
                    end_d += 1
                group_num = replace_str[idx + 1 : end_d]
                out.append(rf"\g<{group_num}>")
                idx = end_d
                continue
        if ch == "\\":
            # 保留普通反斜杠并防止在 re.sub 中触发非法转义
            if idx + 1 < n and replace_str[idx + 1] in ("n", "r", "t"):
                esc_map = {"n": "\n", "r": "\r", "t": "\t"}
                out.append(esc_map[replace_str[idx + 1]])
                idx += 2
                continue
        out.append(ch)
        idx += 1
    return "".join(out)


def _compile_flags(flags_str: str) -> int:
    """将标志位字符串转为 Python re 编译标志整数。"""
    flags = 0
    for ch in (flags_str or "").lower():
        if ch == "i":
            flags |= re.IGNORECASE
        elif ch == "m":
            flags |= re.MULTILINE
        elif ch == "s":
            flags |= re.DOTALL
    return flags


def _parse_regex_scripts(raw_scripts: Any) -> tuple[list[StylePresetRegexRule], list[str]]:
    """提取作用于 AI 回复（placement 含 2）的安全正则清洗规则，并记录不兼容跳过说明。"""
    if not isinstance(raw_scripts, list):
        return [], []
    rules: list[StylePresetRegexRule] = []
    skipped_notes: list[str] = []

    for idx, item in enumerate(raw_scripts):
        if not isinstance(item, dict):
            continue
        placement = item.get("placement")
        if isinstance(placement, list) and placement and 2 not in placement:
            continue
        raw_find = str(item.get("findRegex") or "").strip()
        if not raw_find:
            continue
        rule_id = str(item.get("id") or f"regex_{idx}").strip()
        raw_name = str(item.get("scriptName") or f"规则 #{idx + 1}").strip()
        name = _strip_control_and_symbol_prefix(raw_name)
        pattern, py_flags = _parse_js_regex_literal(raw_find)
        py_replace = _convert_js_replace_to_python(str(item.get("replaceString") or ""))
        disabled = bool(item.get("disabled", False))
        prompt_only = bool(item.get("promptOnly", False))
        markdown_only = bool(item.get("markdownOnly", False))

        compatible = True
        skip_reason: str | None = None
        if len(pattern) > MAX_PRESET_REGEX_LEN:
            compatible = False
            skip_reason = f"正则长度（{len(pattern)}）超过安全上限（{MAX_PRESET_REGEX_LEN}）"
        elif _DANGEROUS_NESTED_QUANTIFIER_RE.search(pattern):
            compatible = False
            skip_reason = "检测到潜在回溯风险的嵌套量词，已安全跳过"
        else:
            try:
                re.compile(pattern, _compile_flags(py_flags))
            except re.error as exc:
                compatible = False
                skip_reason = f"包含 Python 正则引擎不兼容的 JS 语法（{exc}）"

        if not compatible and skip_reason:
            skipped_notes.append(f"{name}：{skip_reason}")

        rules.append(
            StylePresetRegexRule(
                id=rule_id,
                name=name,
                pattern=pattern,
                flags=py_flags,
                replace=py_replace,
                enabled=(not disabled) and compatible,
                prompt_only=prompt_only,
                markdown_only=markdown_only,
                compatible=compatible,
                skip_reason=skip_reason,
            )
        )
    return rules, skipped_notes


def _extract_ui_groups_from_tavern_helper(
    raw_extensions: dict[str, Any],
    prompt_by_id: dict[str, StylePresetPromptItem],
) -> tuple[list[StylePresetUIGroup], list[str]]:
    """静态提取 tavern_helper 脚本内嵌的声明式 SPEC 分组、单选组与精简模式列表。"""
    th = raw_extensions.get("tavern_helper") or raw_extensions.get("TavernHelper")
    if not isinstance(th, dict):
        return [], []
    scripts = th.get("scripts")
    if not isinstance(scripts, list):
        return [], []

    spec: dict[str, Any] | None = None
    for sc in scripts:
        if not isinstance(sc, dict):
            continue
        content = str(sc.get("content") or "")
        if "const SPEC=" in content or "const SPEC =" in content:
            spec = _extract_balanced_json_after(content, "const SPEC")
            if spec is not None:
                break
    if not isinstance(spec, dict):
        return [], []

    meta_map = spec.get("m")
    if not isinstance(meta_map, dict):
        return [], []

    def _resolve_num_key(num_key: Any, fallback_label: str | None = None) -> StylePresetGroupOption | None:
        entry = meta_map.get(str(num_key))
        if not isinstance(entry, list) or not entry:
            return None
        ident = str(entry[0] or "").strip()
        if not ident or ident not in prompt_by_id:
            return None
        p_item = prompt_by_id[ident]
        if p_item.marker or p_item.is_separator:
            return None
        raw_lbl = fallback_label or (str(entry[1]) if len(entry) > 1 else p_item.name)
        label = _strip_control_and_symbol_prefix(raw_lbl)
        return StylePresetGroupOption(identifier=ident, label=label or p_item.name)

    ui_groups: list[StylePresetUIGroup] = []
    used_ids: set[str] = set()

    # 1. 互斥单选组（SPEC.groups）
    raw_groups = spec.get("groups")
    if isinstance(raw_groups, list):
        for idx, grp in enumerate(raw_groups):
            if not isinstance(grp, list) or len(grp) < 2:
                continue
            title = _strip_control_and_symbol_prefix(str(grp[0] or f"档位组 {idx + 1}"))
            raw_opts = grp[1] if isinstance(grp[1], list) else []
            opts: list[StylePresetGroupOption] = []
            for opt_pair in raw_opts:
                if isinstance(opt_pair, list) and len(opt_pair) >= 2:
                    resolved = _resolve_num_key(opt_pair[0], str(opt_pair[1]))
                else:
                    resolved = _resolve_num_key(opt_pair)
                if resolved is not None and resolved.identifier not in used_ids:
                    opts.append(resolved)
                    used_ids.add(resolved.identifier)
            if opts:
                ui_groups.append(
                    StylePresetUIGroup(
                        id=f"radio_{idx}_{title}",
                        title=title,
                        kind="radio",
                        collapsed_by_default=False,
                        items=opts,
                    )
                )

    # 2. 功能分区（SPEC.sections）与表达质检组（SPEC.voice）
    for prefix, key in (("sec", "sections"), ("voice", "voice")):
        raw_secs = spec.get(key)
        if not isinstance(raw_secs, list):
            continue
        for idx, sec in enumerate(raw_secs):
            if not isinstance(sec, list) or len(sec) < 2:
                continue
            title = _strip_control_and_symbol_prefix(str(sec[0] or f"分区 {idx + 1}"))
            raw_keys = sec[1] if isinstance(sec[1], list) else []
            opts = []
            for k in raw_keys:
                resolved = _resolve_num_key(k)
                if resolved is not None and resolved.identifier not in used_ids:
                    opts.append(resolved)
                    used_ids.add(resolved.identifier)
            if opts:
                ui_groups.append(
                    StylePresetUIGroup(
                        id=f"{prefix}_{idx}_{title}",
                        title=title,
                        kind="checkbox",
                        collapsed_by_default=(prefix == "voice"),
                        items=opts,
                    )
                )

    # 3. 成人扩展模块折叠区（SPEC.adult）
    raw_adult = spec.get("adult")
    if isinstance(raw_adult, list):
        adult_opts: list[StylePresetGroupOption] = []
        for k in raw_adult:
            resolved = _resolve_num_key(k)
            if resolved is not None and resolved.identifier not in used_ids:
                adult_opts.append(resolved)
                used_ids.add(resolved.identifier)
        if adult_opts:
            ui_groups.append(
                StylePresetUIGroup(
                    id="adult_modules",
                    title="进阶成人描写模块（默认关闭）",
                    kind="adult",
                    collapsed_by_default=True,
                    items=adult_opts,
                )
            )

    # 4. 轻量精简集（SPEC.lite）
    lite_ids: list[str] = []
    raw_lite = spec.get("lite")
    if isinstance(raw_lite, list):
        for k in raw_lite:
            resolved = _resolve_num_key(k)
            if resolved is not None and resolved.identifier not in lite_ids:
                lite_ids.append(resolved.identifier)

    return ui_groups, lite_ids


def _extract_ui_groups_generic(
    prompts: list[StylePresetPromptItem],
) -> list[StylePresetUIGroup]:
    """当预设不含 SPEC 定义时，基于分隔标题行与前/后区段自动聚类出结构化 UI 分组。"""
    groups: list[StylePresetUIGroup] = []
    current_title: str | None = None
    current_kind: Literal["radio", "checkbox", "adult"] = "checkbox"
    current_items: list[StylePresetGroupOption] = []

    def _flush() -> None:
        nonlocal current_title, current_kind, current_items
        if current_items:
            title = current_title or "通用模块"
            groups.append(
                StylePresetUIGroup(
                    id=f"gen_{len(groups)}_{title}",
                    title=title,
                    kind=current_kind,
                    collapsed_by_default=(current_kind == "adult"),
                    items=list(current_items),
                )
            )
        current_title = None
        current_kind = "checkbox"
        current_items = []

    has_any_separator = any(p.is_separator for p in prompts)
    if has_any_separator:
        for p in prompts:
            if p.marker:
                _flush()
                continue
            if p.is_separator:
                _flush()
                m = _SEPARATOR_TITLE_RE.match(p.name)
                raw_t = m.group(1).strip() if m else p.name.strip()
                mode_hint = m.group(2) if m else None
                current_title = _strip_control_and_symbol_prefix(raw_t) or "未命名分组"
                current_kind = "radio" if mode_hint == "单选" else "checkbox"
                continue
            if not p.content.strip():
                continue
            if current_title is None:
                current_title = "前置规则" if p.section_hint in ("pre_char", "post_char") else "后置文风与表达"
                current_kind = "checkbox"
            current_items.append(
                StylePresetGroupOption(
                    identifier=p.identifier,
                    label=_strip_control_and_symbol_prefix(p.name) or p.identifier,
                )
            )
        _flush()
        return groups

    # 无分隔头时按前/后区聚类
    pre_opts: list[StylePresetGroupOption] = []
    post_opts: list[StylePresetGroupOption] = []
    for p in prompts:
        if p.marker or p.is_separator or not p.content.strip():
            continue
        opt = StylePresetGroupOption(
            identifier=p.identifier,
            label=_strip_control_and_symbol_prefix(p.name) or p.identifier,
        )
        if p.section_hint in ("pre_char", "post_char"):
            pre_opts.append(opt)
        else:
            post_opts.append(opt)
    if pre_opts:
        groups.append(
            StylePresetUIGroup(
                id="pre_chat_rules",
                title="前置系统规则（随前缀冻结缓存）",
                kind="checkbox",
                collapsed_by_default=False,
                items=pre_opts,
            )
        )
    if post_opts:
        groups.append(
            StylePresetUIGroup(
                id="post_chat_rules",
                title="后置文风与表达规范（当轮尾部近因注入）",
                kind="checkbox",
                collapsed_by_default=False,
                items=post_opts,
            )
        )
    return groups


def _parse_optional_float(val: Any, *, lo: float, hi: float) -> float | None:
    """安全解析可选浮点采样参数，越界或缺失时返回 None。"""
    if isinstance(val, bool) or val is None:
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    if num < lo or num > hi:
        return None
    return round(num, 4)


def parse_sillytavern_preset(
    raw_bytes: bytes,
    *,
    filename: str = "",
    preset_id: str | None = None,
    preset_name_override: str | None = None,
) -> StylePresetRecord:
    """将标准 SillyTavern Chat Completion 预设 JSON 无损解析并体检为 StylePresetRecord。"""
    if not raw_bytes:
        raise STPresetParseError("上传的预设文件内容为空")
    if len(raw_bytes) > MAX_ST_PRESET_BYTES:
        raise STPresetParseError(f"预设文件超过 {MAX_ST_PRESET_BYTES // (1024 * 1024)}MB 体积上限")

    try:
        decoded = raw_bytes.decode("utf-8-sig")
        data = json.loads(decoded)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise STPresetParseError(f"预设 JSON 解码失败: {exc}") from exc

    if not isinstance(data, dict):
        raise STPresetParseError("预设 JSON 顶层必须是对象")

    raw_prompts = data.get("prompts")
    if not isinstance(raw_prompts, (list, dict)) or not raw_prompts:
        raise STPresetParseError("未检测到有效的 SillyTavern prompts 列表")

    # 1. 构建 identifier -> raw_prompt 映射
    prompt_map: dict[str, dict[str, Any]] = {}
    fallback_order: list[dict[str, Any]] = []
    if isinstance(raw_prompts, list):
        for idx, item in enumerate(raw_prompts):
            if not isinstance(item, dict):
                continue
            ident = str(item.get("identifier") or f"prompt_{idx}").strip()
            if not ident:
                continue
            prompt_map[ident] = item
            fallback_order.append({"identifier": ident, "enabled": bool(item.get("enabled", True))})
    else:
        for k, item in raw_prompts.items():
            if not isinstance(item, dict):
                continue
            ident = str(item.get("identifier") or k).strip()
            if not ident:
                continue
            prompt_map[ident] = item
            fallback_order.append({"identifier": ident, "enabled": bool(item.get("enabled", True))})

    # 2. 解析 prompt_order（优先 character_id == 100001 全局默认排序组）
    selected_order: list[dict[str, Any]] = []
    raw_orders = data.get("prompt_order")
    if isinstance(raw_orders, list) and raw_orders:
        best_group: list[dict[str, Any]] = []
        for grp in raw_orders:
            if not isinstance(grp, dict):
                continue
            ord_items = grp.get("order")
            if not isinstance(ord_items, list):
                continue
            if grp.get("character_id") == 100001:
                selected_order = [x for x in ord_items if isinstance(x, dict)]
                break
            if len(ord_items) > len(best_group):
                best_group = [x for x in ord_items if isinstance(x, dict)]
        if not selected_order:
            selected_order = best_group
    if not selected_order:
        selected_order = fallback_order

    # 补充未出现在 prompt_order 中的非空自定义条目（默认关闭）
    ordered_ids = {str(x.get("identifier") or "").strip() for x in selected_order}
    for ident, raw_item in prompt_map.items():
        if ident not in ordered_ids:
            raw_content = str(raw_item.get("content") or "")
            if raw_content.strip():
                selected_order.append({"identifier": ident, "enabled": False})

    # 3. 定位双锚点坐标（charDescription / chatHistory）
    order_identifiers = [str(x.get("identifier") or "").strip() for x in selected_order]
    chat_idx = (
        order_identifiers.index("chatHistory")
        if "chatHistory" in order_identifiers
        else len(order_identifiers)
    )
    char_idx = chat_idx
    for marker_key in ("charDescription", "personaDescription", "worldInfoBefore"):
        if marker_key in order_identifiers:
            pos = order_identifiers.index(marker_key)
            if pos < char_idx:
                char_idx = pos
            break

    # 4. 归一化所有条目并执行重叠区块与助手预填充体检
    normalized_items: list[StylePresetPromptItem] = []
    auto_disabled_notes: list[str] = []
    prefill_converted_notes: list[str] = []

    for idx, ord_entry in enumerate(selected_order):
        ident = str(ord_entry.get("identifier") or "").strip()
        if not ident:
            continue
        raw_obj = prompt_map.get(ident) or {}
        raw_name = str(raw_obj.get("name") or ident).strip()
        clean_name = _strip_control_and_symbol_prefix(raw_name) or raw_name
        raw_content = str(raw_obj.get("content") or "").replace("\r\n", "\n").replace("\r", "\n")
        is_marker = bool(raw_obj.get("marker", False)) or (
            ident in _ST_KNOWN_MARKERS and not raw_content.strip()
        )
        is_separator = (not is_marker) and (not raw_content.strip())
        enabled = bool(ord_entry.get("enabled", raw_obj.get("enabled", True)))
        raw_role = str(raw_obj.get("role") or "system").strip().lower()
        role: Literal["system", "user", "assistant"] = (
            raw_role if raw_role in ("system", "user", "assistant") else "system"
        )
        inj_pos = raw_obj.get("injection_position")
        inj_pos_int = int(inj_pos) if isinstance(inj_pos, int) and not isinstance(inj_pos, bool) else None
        inj_depth = raw_obj.get("injection_depth")
        inj_depth_int = (
            int(inj_depth) if isinstance(inj_depth, int) and not isinstance(inj_depth, bool) else None
        )
        inj_order = raw_obj.get("injection_order")
        inj_order_int = (
            int(inj_order) if isinstance(inj_order, int) and not isinstance(inj_order, bool) else None
        )

        if is_marker:
            section_hint: StylePresetSection = "marker"
        elif inj_pos_int == 1:
            section_hint = "in_chat_depth"
        elif idx < char_idx:
            section_hint = "pre_char"
        elif idx < chat_idx:
            section_hint = "post_char"
        else:
            section_hint = "post_history"

        auto_disabled_reason: str | None = None
        # 重叠区块外壳体检（如 <正文> / <摘要> / <状态> / <选项> / <预演>）
        if (
            not is_marker
            and not is_separator
            and (
                _OVERLAP_BLOCK_CONTENT_RE.search(raw_content)
                or _OVERLAP_BLOCK_NAME_RE.search(clean_name)
            )
        ):
            if enabled:
                enabled = False
                auto_disabled_reason = "与 Traveler 原生状态/摘要/界面系统重叠，导入时已默认关闭以防裸标签输出"
                auto_disabled_notes.append(f"{clean_name}（已默认关闭）")
            else:
                auto_disabled_reason = "与 Traveler 原生状态/摘要/界面系统重叠，建议保持关闭"

        # 助手预填充块安全转化（防止在原生 Thinking / Tool Call 下触发协议 400）
        if not is_marker and not is_separator and role == "assistant" and idx >= chat_idx:
            role = "system"
            section_hint = "post_history"
            prefill_converted_notes.append(clean_name)

        normalized_items.append(
            StylePresetPromptItem(
                identifier=ident,
                name=clean_name,
                enabled=enabled,
                default_enabled=enabled,
                marker=is_marker,
                is_separator=is_separator,
                role=role,
                content=raw_content,
                section_hint=section_hint,
                slot_override="auto",
                injection_position=inj_pos_int,
                injection_depth=inj_depth_int,
                injection_order=inj_order_int,
                auto_disabled_reason=auto_disabled_reason,
            )
        )

    prompt_by_id = {item.identifier: item for item in normalized_items}

    # 5. 提取 UI 分组与精简模式列表
    raw_ext = data.get("extensions") if isinstance(data.get("extensions"), dict) else {}
    ui_groups, lite_ids = _extract_ui_groups_from_tavern_helper(raw_ext, prompt_by_id)
    if not ui_groups:
        ui_groups = _extract_ui_groups_generic(normalized_items)

    # 6. 提取采样参数（缺失时不覆盖槽位温度）
    sampling = StylePresetSampling(
        apply_sampling=False,
        temperature=_parse_optional_float(data.get("temperature"), lo=0.0, hi=2.0),
        top_p=_parse_optional_float(
            data.get("top_p") if data.get("top_p") is not None else data.get("topP"),
            lo=0.01,
            hi=1.0,
        ),
        frequency_penalty=_parse_optional_float(
            data.get("frequency_penalty")
            if data.get("frequency_penalty") is not None
            else data.get("frequencyPenalty"),
            lo=-2.0,
            hi=2.0,
        ),
        presence_penalty=_parse_optional_float(
            data.get("presence_penalty")
            if data.get("presence_penalty") is not None
            else data.get("presencePenalty"),
            lo=-2.0,
            hi=2.0,
        ),
    )

    # 7. 提取并安全编译正则清洗脚本
    regex_rules, skipped_regex_notes = _parse_regex_scripts(raw_ext.get("regex_scripts"))

    # 8. 确定预设名称与 ID
    raw_preset_name = (
        preset_name_override
        or str(data.get("name") or "").strip()
        or (filename.rsplit(".", 1)[0].strip() if filename else "")
        or "未命名文风预设"
    )
    clean_preset_name = _strip_control_and_symbol_prefix(raw_preset_name) or "未命名文风预设"

    active_non_marker = [p for p in normalized_items if p.enabled and not p.marker and not p.is_separator]
    import_report: dict[str, Any] = {
        "source_filename": filename,
        "total_entries": len([p for p in normalized_items if not p.marker and not p.is_separator]),
        "enabled_entries": len(active_non_marker),
        "radio_groups_count": sum(1 for g in ui_groups if g.kind == "radio"),
        "auto_disabled": auto_disabled_notes,
        "prefill_converted": prefill_converted_notes,
        "regex_compatible_count": sum(1 for r in regex_rules if r.compatible),
        "regex_skipped": skipped_regex_notes,
    }

    return StylePresetRecord(
        id=preset_id or "",
        name=clean_preset_name,
        description=f"从 SillyTavern 预设导入（共 {import_report['total_entries']} 个条目，{import_report['radio_groups_count']} 个单选档位组）",
        source_format="sillytavern_oai",
        prompts=normalized_items,
        ui_groups=ui_groups,
        lite_identifiers=lite_ids,
        sampling=sampling,
        regex_rules=regex_rules,
        policy=StylePresetPolicy(),
        import_report=import_report,
    )


def apply_card_overrides_to_preset(
    preset: StylePresetRecord,
    overrides: CardStylePresetOverrides | None,
) -> StylePresetRecord:
    """将单卡局部开关、文本与策略覆写应用到预设副本上（不修改原预设对象）。"""
    if overrides is None:
        return preset

    enabled_set = set(overrides.enabled_identifiers or ())
    disabled_set = set(overrides.disabled_identifiers or ())
    content_map = overrides.content_overrides or {}
    policy_ov = overrides.policy_overrides or {}

    if not enabled_set and not disabled_set and not content_map and not policy_ov:
        return preset

    # 单选组互斥联动：若单卡显式启用了某单选组中的一项，自动关闭同组其他未被显式启用的项
    auto_mutex_disabled: set[str] = set()
    for grp in preset.ui_groups:
        if grp.kind != "radio":
            continue
        grp_ids = [opt.identifier for opt in grp.items]
        picked_in_override = [gid for gid in grp_ids if gid in enabled_set]
        if picked_in_override:
            for gid in grp_ids:
                if gid not in enabled_set:
                    auto_mutex_disabled.add(gid)

    next_prompts: list[StylePresetPromptItem] = []
    for item in preset.prompts:
        ident = item.identifier
        next_enabled = item.enabled
        if ident in disabled_set or ident in auto_mutex_disabled:
            next_enabled = False
        if ident in enabled_set:
            next_enabled = True
        next_content = content_map[ident] if ident in content_map else item.content
        if next_enabled != item.enabled or next_content != item.content:
            next_prompts.append(
                item.model_copy(update={"enabled": next_enabled, "content": next_content})
            )
        else:
            next_prompts.append(item)

    next_policy = preset.policy
    if policy_ov:
        merged_policy = {**preset.policy.model_dump(), **policy_ov}
        try:
            next_policy = StylePresetPolicy.model_validate(merged_policy)
        except Exception:
            next_policy = preset.policy

    return preset.model_copy(update={"prompts": next_prompts, "policy": next_policy})


def render_preset_macro_text(
    text: str,
    roles: RoleContract | None,
    date_str: str | None = None,
) -> str:
    """按当前卡片的角色契约安全渲染酒馆预设中的宏占位符并清理不支持的残留变量宏。"""
    if not text:
        return ""
    cleaned = _ST_COMMENT_MACRO_RE.sub("", text)
    cleaned = _ST_TRIM_MACRO_RE.sub("", cleaned)

    if roles is not None:
        user_ref = (
            roles.player.name
            if roles.narrative.player_reference == "name"
            else "你"
        )
        char_ref = roles.focus.name if roles.focus is not None else "在场角色"
    else:
        user_ref = "你"
        char_ref = "角色"

    today = date_str or datetime.datetime.now().strftime("%Y-%m-%d")
    now_hm = datetime.datetime.now().strftime("%H:%M")

    cleaned = _ST_USER_MACRO_RE.sub(user_ref, cleaned)
    cleaned = _ST_CHAR_MACRO_RE.sub(char_ref, cleaned)
    cleaned = _ST_DATE_MACRO_RE.sub(today, cleaned)
    cleaned = _ST_TIME_MACRO_RE.sub(now_hm, cleaned)
    cleaned = _ST_RESIDUAL_MACRO_RE.sub("", cleaned)
    return cleaned.strip()


def compile_effective_preset_blocks(
    preset: StylePresetRecord | None,
    roles: RoleContract | None,
    *,
    model_thinking_active: bool = False,
    date_str: str | None = None,
) -> CompiledStylePreset | None:
    """将生效的 StylePresetRecord 编译为前区冻结文本、后区尾部近因文本与前区指纹。"""
    if preset is None:
        return None

    policy = preset.policy
    pre_char_parts: list[str] = []
    post_char_parts: list[str] = []
    post_history_entries: list[tuple[int, int, int, str]] = []
    strict_depth_entries: list[tuple[int, int, int, str]] = []

    for idx, item in enumerate(preset.prompts):
        if not item.enabled or item.marker or item.is_separator:
            continue
        rendered = render_preset_macro_text(item.content, roles, date_str=date_str)
        if not rendered:
            continue

        # 确定目标落位（显式 slot_override 优先于解析阶段 section_hint）
        if item.slot_override != "auto":
            target = item.slot_override
        else:
            target = item.section_hint

        if target == "pre_char":
            pre_char_parts.append(rendered)
        elif target == "post_char":
            post_char_parts.append(rendered)
        elif target == "in_chat_depth":
            depth = max(0, int(item.injection_depth or 0))
            order_val = int(item.injection_order if item.injection_order is not None else 100)
            if depth >= 1 and policy.depth_injection_policy == "strict_depth":
                strict_depth_entries.append((depth, order_val, idx, rendered))
            else:
                # 缓存安全收敛至当轮尾部（depth 越大的在前，同 depth 按 order 升序）
                post_history_entries.append((-depth, order_val, idx, rendered))
        else:
            # post_history
            if policy.post_history_placement == "system_end":
                post_char_parts.append(rendered)
            else:
                order_val = int(item.injection_order if item.injection_order is not None else 100)
                post_history_entries.append((0, order_val, idx, rendered))

    post_history_entries.sort(key=lambda tup: (tup[0], tup[1], tup[2]))
    post_history_parts = [entry[3] for entry in post_history_entries]

    if policy.enforce_chinese_reasoning and model_thinking_active:
        post_history_parts.append(CHINESE_REASONING_DIRECTIVE)

    if post_history_parts:
        post_history_parts.append(POST_HISTORY_CONTRACT_GUARD)

    strict_depth_entries.sort(key=lambda tup: (tup[0], tup[1], tup[2]))
    strict_depth_list = [(d, txt) for d, _, _, txt in strict_depth_entries]

    pre_char_text = "\n\n".join(pre_char_parts).strip()
    post_char_text = "\n\n".join(post_char_parts).strip()
    post_history_text = "\n\n".join(post_history_parts).strip()

    fp_source = f"{preset.id}\n---PRE---\n{pre_char_text}\n---POST---\n{post_char_text}"
    pre_chat_fingerprint = hashlib.sha256(fp_source.encode("utf-8")).hexdigest()[:16]

    return CompiledStylePreset(
        preset_id=preset.id,
        preset_name=preset.name,
        pre_char_text=pre_char_text,
        post_char_text=post_char_text,
        post_history_text=post_history_text,
        strict_depth_injections=strict_depth_list,
        pre_chat_fingerprint=pre_chat_fingerprint,
    )


def _should_skip_item_for_player_assist(
    item: StylePresetPromptItem,
    group_title: str,
) -> bool:
    """判定某条目是否仅针对 NPC 视角或主对话字数（会与玩家视角代笔/扩写正交互斥）。"""
    clean_group = (group_title or "").strip()
    if clean_group and _PLAYER_ASSIST_SKIP_GROUP_RE.match(clean_group):
        return True
    clean_name = (item.name or "").strip()
    if clean_name and _PLAYER_ASSIST_SKIP_NAME_RE.search(clean_name):
        return True
    if item.content and _PLAYER_ASSIST_SKIP_CONTENT_RE.search(item.content):
        return True
    return False


def compile_player_assist_preset_blocks(
    preset: StylePresetRecord | None,
    roles: RoleContract | None,
    *,
    model_thinking_active: bool = False,
    date_str: str | None = None,
) -> CompiledPlayerAssistPreset | None:
    """面向玩家帮写/扩写（PlayerPredictor）编译与 MainAgent 同源的文风预设片段。

    设计要点：
    1. 复用当前卡片完全相同的生效预设（含单卡局部文风/对白/格式等档位覆写）；
    2. 精准跳过仅作用于 NPC 视角的禁写玩家规则与主对话字数目标，防止与帮写师职责和自定义篇幅档位冲突；
    3. 完整保留文风审美、对白质感、口语自然度、句式去油复查、场景连续性及思考复核等全部规范，
       并附加 PLAYER_ASSIST_PRESET_GUARD 完成玩家第一视角收口。
    """
    if preset is None:
        return None

    group_title_by_id: dict[str, str] = {}
    for grp in preset.ui_groups:
        for opt in grp.items:
            if opt.identifier not in group_title_by_id:
                group_title_by_id[opt.identifier] = grp.title

    policy = preset.policy
    system_parts: list[str] = []
    tail_entries: list[tuple[int, int, int, str]] = []

    for idx, item in enumerate(preset.prompts):
        if not item.enabled or item.marker or item.is_separator:
            continue
        if _should_skip_item_for_player_assist(item, group_title_by_id.get(item.identifier, "")):
            continue
        rendered = render_preset_macro_text(item.content, roles, date_str=date_str)
        if not rendered:
            continue

        target = item.slot_override if item.slot_override != "auto" else item.section_hint
        if target in ("pre_char", "post_char"):
            system_parts.append(rendered)
        elif target == "in_chat_depth":
            depth = max(0, int(item.injection_depth or 0))
            order_val = int(item.injection_order if item.injection_order is not None else 100)
            tail_entries.append((-depth, order_val, idx, rendered))
        else:
            if policy.post_history_placement == "system_end":
                system_parts.append(rendered)
            else:
                order_val = int(item.injection_order if item.injection_order is not None else 100)
                tail_entries.append((0, order_val, idx, rendered))

    tail_entries.sort(key=lambda tup: (tup[0], tup[1], tup[2]))
    tail_parts = [entry[3] for entry in tail_entries]

    if policy.enforce_chinese_reasoning and model_thinking_active:
        tail_parts.append(CHINESE_REASONING_DIRECTIVE)

    if not system_parts and not tail_parts:
        return None

    tail_parts.append(PLAYER_ASSIST_PRESET_GUARD)
    return CompiledPlayerAssistPreset(
        preset_id=preset.id,
        preset_name=preset.name,
        system_style_text="\n\n".join(system_parts).strip(),
        tail_style_text="\n\n".join(tail_parts).strip(),
    )


def clean_assistant_output_with_preset(
    text: str,
    preset: StylePresetRecord | None,
    *,
    for_history_prompt_only: bool = False,
) -> str:
    """按预设策略对可见正文执行外壳解包与安全正则净化（不破坏非空纯文本）。"""
    if not text or preset is None:
        return text
    if len(text) > MAX_REGEX_APPLY_TEXT_LEN:
        return text

    result = text
    if not for_history_prompt_only and preset.policy.auto_unwrap_output_blocks:
        # 1. 清理可能泄漏的思考标记
        cleaned = _OUTPUT_LEAKED_THINK_RE.sub("", result)
        # 2. 若包含 <正文>...</正文>，直接提取正文主体（自动丢弃外侧 <预演>/<摘要>/<状态>/<选项>）
        body_match = _OUTPUT_BODY_BLOCK_RE.search(cleaned)
        if body_match and body_match.group(1).strip():
            cleaned = body_match.group(1).strip()
        else:
            # 否则仅在剔除辅助区块后仍有实质正文时才剥离辅助区块
            stripped_aux = _OUTPUT_AUX_BLOCKS_RE.sub("", cleaned).strip()
            if stripped_aux:
                cleaned = stripped_aux
        if cleaned.strip():
            result = cleaned

    # 3. 按规则作用域顺序执行兼容且启用的正则
    for rule in preset.regex_rules:
        if not rule.enabled or not rule.compatible or not rule.pattern:
            continue
        if for_history_prompt_only:
            if not rule.prompt_only:
                continue
        else:
            # 落库与展示净化跳过纯 prompt_only 规则
            if rule.prompt_only and not rule.markdown_only:
                continue
        try:
            compiled = re.compile(rule.pattern, _compile_flags(rule.flags))
            candidate = compiled.sub(rule.replace, result)
            if candidate.strip() or not result.strip():
                result = candidate
        except re.error:
            continue

    if not for_history_prompt_only:
        result = _MULTI_EMPTY_LINES_RE.sub("\n\n", result).strip()
    return result
