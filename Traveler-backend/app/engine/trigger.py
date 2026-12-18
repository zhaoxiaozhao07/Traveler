"""BackAgent 强确定性触发器（严格不做模糊情绪识别）。"""

from __future__ import annotations

import logging
import random
import re
from dataclasses import dataclass
from typing import Any

from app.db.models import TriggerConfig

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


def evaluate_back_trigger(
    *,
    user_text: str,
    config: TriggerConfig,
    turns_since_back: int,
    next_back_threshold: int,
    force_director: bool = False,
    rng: random.Random | None = None,
) -> TriggerDecision:
    """按规格书 6.1 节评估 3 类强确定性触发条件并给出新计数器状态。

    触发优先级：
    1. 前端手动推进开关（force_director=True）
    2. 关键词或正则表达式命中用户输入
    3. 轮次计数器达标（turns_since_back + 1 >= next_back_threshold）
    """
    triggered = False
    reason = "none"

    if force_director:
        triggered = True
        reason = "force_director"

    if not triggered and user_text:
        for kw in config.keywords:
            if kw and kw in user_text:
                triggered = True
                reason = f"keyword:{kw}"
                break

    if not triggered and user_text:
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
    if not triggered and (turns_since_back + 1 >= effective_threshold):
        triggered = True
        reason = "turn_threshold"

    if triggered:
        return TriggerDecision(
            should_trigger=True,
            reason=reason,
            next_turns_since_back=0,
            next_back_threshold=sample_next_threshold(config, rng=rng),
        )

    return TriggerDecision(
        should_trigger=False,
        reason="none",
        next_turns_since_back=turns_since_back + 1,
        next_back_threshold=effective_threshold,
    )
