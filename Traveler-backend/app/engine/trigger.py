"""BackAgent 强确定性触发器（严格不做模糊情绪识别）。"""

from __future__ import annotations

import logging
import random
import re
from dataclasses import dataclass
from typing import Any

from app.db.models import StateWatchRule, TriggerConfig

logger = logging.getLogger(__name__)

# 单条触发器正则表达式最大长度限制，防止超长表达式拖慢事件循环
MAX_TRIGGER_REGEX_LENGTH = 256
# 触发器正则扫描用户输入的最大字符窗口
MAX_TRIGGER_TEXT_SCAN_CHARS = 8192
# 显式大括号量词允许的最大重复上限
_MAX_EXPLICIT_REPEAT_BOUND = 100

_QUANTIFIER_BOUND_RE = re.compile(r"^\{(\d+)(?:,(\d*))?\}")


def _read_quantifier_at(pattern: str, index: int) -> tuple[bool, int, bool]:
    """检查 pattern[index:] 是否起始于量词，返回 (是否量词, 消费字符数, 是否可能重复多次)。"""
    n = len(pattern)
    if index >= n:
        return False, 0, False
    ch = pattern[index]
    if ch in ("*", "+"):
        consumed = 1
        if index + 1 < n and pattern[index + 1] in ("?", "+"):
            consumed += 1
        return True, consumed, True
    if ch == "?":
        consumed = 1
        if index + 1 < n and pattern[index + 1] in ("?", "+"):
            consumed += 1
        return True, consumed, False
    if ch == "{":
        match = _QUANTIFIER_BOUND_RE.match(pattern[index:])
        if match:
            low = int(match.group(1))
            high_raw = match.group(2)
            consumed = match.end()
            if index + consumed < n and pattern[index + consumed] in ("?", "+"):
                consumed += 1
            if high_raw is None:
                is_multi = low > 1
            elif high_raw == "":
                is_multi = True
            else:
                is_multi = int(high_raw) > 1
            return True, consumed, is_multi
    return False, 0, False


def _has_overlapping_alternation(group_body: str) -> bool:
    """粗粒度检测括号分组内是否存在相同或明显前缀重叠的顶层分支（如 a|aa 或 a|a）。"""
    branches: list[str] = []
    buf: list[str] = []
    depth = 0
    in_class = False
    i = 0
    n = len(group_body)
    # 剥离非捕获组等开头修饰符 (?: / (?i: 等
    if group_body.startswith("?"):
        colon_idx = group_body.find(":")
        if colon_idx != -1:
            i = colon_idx + 1
    while i < n:
        ch = group_body[i]
        if ch == "\\" and i + 1 < n:
            buf.append(group_body[i : i + 2])
            i += 2
            continue
        if in_class:
            buf.append(ch)
            if ch == "]":
                in_class = False
            i += 1
            continue
        if ch == "[":
            in_class = True
            buf.append(ch)
        elif ch == "(":
            depth += 1
            buf.append(ch)
        elif ch == ")":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "|" and depth == 0:
            branches.append("".join(buf))
            buf.clear()
        else:
            buf.append(ch)
        i += 1
    branches.append("".join(buf))
    if len(branches) < 2:
        return False

    cleaned = [b.strip() for b in branches]
    # 存在空分支或完全相同分支且外层重复，极易引发灾难性回溯
    if any(b == "" for b in cleaned):
        return True
    if len(set(cleaned)) < len(cleaned):
        return True
    for idx, left in enumerate(cleaned):
        for jdx, right in enumerate(cleaned):
            if idx == jdx:
                continue
            if right.startswith(left) or left.startswith(right):
                return True
    return False


def is_safe_trigger_regex(pattern: str) -> tuple[bool, str]:
    """对触发器正则执行长度与基础嵌套量词 ReDoS 静态安全检测。"""
    if len(pattern) > MAX_TRIGGER_REGEX_LENGTH:
        return False, f"正则表达式长度 {len(pattern)} 超过上限 {MAX_TRIGGER_REGEX_LENGTH}"

    # 校验显式大括号重复上界，防止超大展开
    for match in re.finditer(r"\{(\d+)(?:,(\d*))?\}", pattern):
        low = int(match.group(1))
        high_raw = match.group(2)
        if low > _MAX_EXPLICIT_REPEAT_BOUND:
            return False, f"正则表达式重复次数下界 {low} 超过安全上限 {_MAX_EXPLICIT_REPEAT_BOUND}"
        if high_raw and int(high_raw) > _MAX_EXPLICIT_REPEAT_BOUND:
            return False, f"正则表达式重复次数上界 {high_raw} 超过安全上限 {_MAX_EXPLICIT_REPEAT_BOUND}"

    # 单遍栈扫描：检测嵌套量词（如 (a+)+、(a*)*、([a-z]+){2,}）与重复重叠交替分支（如 (a|aa)+）
    # 栈元素：[起始索引, 内部是否包含多次重复量词]
    group_stack: list[list[Any]] = []
    in_class = False
    i = 0
    n = len(pattern)
    unbounded_wildcard_runs = 0

    while i < n:
        ch = pattern[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if in_class:
            if ch == "]":
                in_class = False
            i += 1
            continue
        if ch == "[":
            in_class = True
            i += 1
            continue
        if ch == "(":
            group_stack.append([i + 1, False])
            i += 1
            continue
        if ch == ")":
            if group_stack:
                start_idx, inner_has_repeat = group_stack.pop()
                body = pattern[start_idx:i]
                is_q, consumed, is_multi = _read_quantifier_at(pattern, i + 1)
                if is_q and is_multi:
                    if inner_has_repeat:
                        return False, "检测到嵌套量词（存在 ReDoS 灾难性回溯风险）"
                    if _has_overlapping_alternation(body):
                        return False, "检测到带外层重复的重叠交替分组（存在 ReDoS 风险）"
                    if group_stack:
                        group_stack[-1][1] = True
                elif inner_has_repeat and group_stack:
                    group_stack[-1][1] = True
                i += 1 + (consumed if is_q else 0)
                continue
            i += 1
            continue

        # 检测连续多个无界通配符片段（如 .*.*.* / .+.+.+）
        if ch == "." and i + 1 < n and pattern[i + 1] in ("*", "+"):
            unbounded_wildcard_runs += 1
            if unbounded_wildcard_runs >= 4:
                return False, "检测到过多无界通配符串联（存在多项式回溯风险）"

        is_q, consumed, is_multi = _read_quantifier_at(pattern, i)
        if is_q:
            if is_multi and group_stack:
                group_stack[-1][1] = True
            i += consumed
            continue

        i += 1

    return True, "ok"


@dataclass(frozen=True)
class TriggerDecision:
    """触发判定结果与下一轮计数器状态。"""

    should_trigger: bool
    reason: str
    next_turns_since_back: int
    next_back_threshold: int
    watcher_hint: str = ""
    in_cooldown: bool = False


def sample_next_threshold(
    config: TriggerConfig,
    *,
    rng: random.Random | None = None,
) -> int:
    """根据触发模式计算下一次唤醒 BackAgent 所需的间隔轮次。"""
    low = max(1, config.min_turns)
    high = max(low, config.max_turns)
    if config.mode == "random":
        generator = rng if rng is not None else random
        return generator.randint(low, high)
    return low


def _is_numeric_scalar(value: Any) -> bool:
    """判断值是否为可用于大小比较的数值标量（排除 bool）。"""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _match_watch_predicate(op: str, actual: Any, expected: Any) -> bool:
    """评估单条状态规则谓词在某快照值上是否成立。"""
    if op == "eq":
        return actual == expected
    if op == "neq":
        return actual != expected
    if op == "lte":
        return _is_numeric_scalar(actual) and _is_numeric_scalar(expected) and float(actual) <= float(expected)
    if op == "gte":
        return _is_numeric_scalar(actual) and _is_numeric_scalar(expected) and float(actual) >= float(expected)
    if op == "contains":
        if isinstance(actual, list):
            return expected in actual
        if isinstance(actual, str) and isinstance(expected, str):
            return expected in actual
        return False
    return False


def _evaluate_state_watchers(
    *,
    config: TriggerConfig,
    last_state_patches: list[dict[str, Any]] | None,
    current_state_values: dict[str, Any] | None,
) -> tuple[str, str] | None:
    """基于上一轮已落盘状态补丁执行边沿触发判定，返回 (reason, watcher_hint) 或 None。"""
    if not last_state_patches:
        return None
    if not config.watch_rules and not config.state_watch_fields:
        return None

    patch_by_key: dict[str, dict[str, Any]] = {}
    for patch in last_state_patches:
        if not isinstance(patch, dict):
            continue
        key = str(patch.get("key") or "").strip()
        if not key:
            continue
        # 若同轮同一字段有多条补丁，保留最早的 before 与最新的 after
        if key not in patch_by_key:
            patch_by_key[key] = dict(patch)
        else:
            merged = dict(patch_by_key[key])
            merged["after"] = patch.get("after")
            if patch.get("reason"):
                merged["reason"] = patch.get("reason")
            patch_by_key[key] = merged

    if not patch_by_key:
        return None

    # 1. 优先评估显式 watch_rules（支持边沿阈值穿越与自定义提示）
    for rule in config.watch_rules:
        if not isinstance(rule, StateWatchRule):
            continue
        patch = patch_by_key.get(rule.field)
        if patch is None:
            continue
        before = patch.get("before")
        after = patch.get("after")
        if after is None and current_state_values and rule.field in current_state_values:
            after = current_state_values[rule.field]
        if before == after:
            continue

        matched = False
        if rule.op == "changed":
            matched = True
        else:
            after_ok = _match_watch_predicate(rule.op, after, rule.value)
            before_ok = _match_watch_predicate(rule.op, before, rule.value)
            # 边沿触发：仅在“刚刚跨入满足条件的状态”时唤醒，避免连续多轮死循环触发
            matched = after_ok and not before_ok

        if matched:
            label = str(patch.get("label") or rule.field)
            auto_desc = f"上轮状态跃迁触发规则：{label}({rule.field}) 从 {before!r} 变为 {after!r}"
            hint = f"{rule.hint}（{auto_desc}）" if rule.hint.strip() else auto_desc
            return f"state_rule:{rule.field}:{rule.op}", hint

    # 2. 评估 state_watch_fields（任意受监控字段发生实质变更即唤醒）
    watched_set = {f.strip() for f in config.state_watch_fields if isinstance(f, str) and f.strip()}
    if watched_set:
        hit_keys: list[str] = []
        descriptions: list[str] = []
        for field_key in config.state_watch_fields:
            k = field_key.strip() if isinstance(field_key, str) else ""
            if not k or k not in patch_by_key:
                continue
            patch = patch_by_key[k]
            before = patch.get("before")
            after = patch.get("after")
            if before == after:
                continue
            hit_keys.append(k)
            label = str(patch.get("label") or k)
            descriptions.append(f"{label}({k}): {before!r} -> {after!r}")
        if hit_keys:
            hint = "上轮关键状态发生实质变化：" + "；".join(descriptions[:4])
            return f"state_watch:{hit_keys[0]}", hint

    return None


def evaluate_back_trigger(
    *,
    user_text: str,
    config: TriggerConfig,
    turns_since_back: int,
    next_back_threshold: int,
    force_director: bool = False,
    turns_since_event: int | None = None,
    last_state_patches: list[dict[str, Any]] | None = None,
    current_state_values: dict[str, Any] | None = None,
    rng: random.Random | None = None,
) -> TriggerDecision:
    """多维确定性导演触发判定器（支持状态跃迁触发与事件冷却门禁）。

    触发优先级：
    1. 前端手动推进开关（force_director=True，无视冷却）
    2. 状态驱动触发（watch_rules / state_watch_fields 捕获上轮真实状态跃迁，穿透冷却并附带 watcher_hint）
    3. 冷却期外：强边界关键词或安全正则表达式命中用户输入
    4. 冷却期外：保底轮次计数器达标（turns_since_back + 1 >= next_back_threshold）
    """
    triggered = False
    reason = "none"
    watcher_hint = ""
    in_cooldown = (
        turns_since_event is not None
        and config.min_event_cooldown > 0
        and turns_since_event < config.min_event_cooldown
    )

    if force_director:
        triggered = True
        reason = "force_director"

    if not triggered:
        watcher_hit = _evaluate_state_watchers(
            config=config,
            last_state_patches=last_state_patches,
            current_state_values=current_state_values,
        )
        if watcher_hit is not None:
            triggered = True
            reason, watcher_hint = watcher_hit

    if not triggered and not in_cooldown and user_text:
        for kw in config.keywords:
            if kw and kw in user_text:
                triggered = True
                reason = f"keyword:{kw}"
                break

    if not triggered and not in_cooldown and user_text:
        scan_text = user_text[:MAX_TRIGGER_TEXT_SCAN_CHARS]
        for pattern in config.regexes:
            if not pattern:
                continue
            safe, safe_reason = is_safe_trigger_regex(pattern)
            if not safe:
                logger.warning("忽略存在安全风险的触发器正则表达式 %r: %s", pattern[:80], safe_reason)
                continue
            try:
                if re.search(pattern, scan_text):
                    triggered = True
                    reason = f"regex:{pattern}"
                    break
            except re.error as exc:
                logger.warning("忽略非法的触发器正则表达式 %r: %s", pattern, exc)

    effective_threshold = max(1, next_back_threshold)
    if not triggered and not in_cooldown and (turns_since_back + 1 >= effective_threshold):
        triggered = True
        reason = "turn_threshold"

    if triggered:
        return TriggerDecision(
            should_trigger=True,
            reason=reason,
            next_turns_since_back=0,
            next_back_threshold=sample_next_threshold(config, rng=rng),
            watcher_hint=watcher_hint,
            in_cooldown=in_cooldown,
        )

    next_counter = (
        min(turns_since_back + 1, effective_threshold)
        if in_cooldown
        else (turns_since_back + 1)
    )
    return TriggerDecision(
        should_trigger=False,
        reason="cooldown" if in_cooldown else "none",
        next_turns_since_back=next_counter,
        next_back_threshold=effective_threshold,
        watcher_hint="",
        in_cooldown=in_cooldown,
    )
