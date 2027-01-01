"""StateAgent 代码层防绕过硬校验器。

核心安全保障：
1. 忽略未在 `State/schema.json` 中定义的未知 key 以及类型/操作不匹配的脏补丁；
2. 防 `set` 绕过与防同轮拆单绕过：对 `gauge` / `number` 字段，统一将 `set` 换算为相对变动，
   对定义了 `max_delta_per_turn` 的字段强制按单轮总变动区间 `[-max_delta, +max_delta]` 截断，
   再执行 `[min, max]` 区间钳位；
3. 主动问候保护：当 `origin == "proactive"` 时强制忽略所有 `gauge` 类型字段的变更；
4. 对 `text` 执行空白清理与 <= 200 字符裁剪，对 `tags` 执行去重与上限 50 保护；
5. 若钳位/处理后实际值未发生任何改变（`after == before`），自动丢弃无效补丁。
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from typing import Any

from app.narrative import RoleContract
from app.state.schema import (
    MAX_PATCH_REASON_LENGTH,
    MAX_TAGS_PER_FIELD,
    MAX_TEXT_VALUE_LENGTH,
    StateCurrent,
    StateField,
    StatePatchInput,
    StateSchema,
    build_initial_state_current,
    clamp_number,
    is_finite_number,
    normalize_number,
    normalize_tags_list,
)

_VALID_OPS: frozenset[str] = frozenset({"delta", "set", "add", "remove"})
_EMPTY_OWNER_TOKENS: frozenset[str] = frozenset({"", "null", "none"})
_PUBLIC_OWNER_TOKENS: frozenset[str] = frozenset({"public", "global", "common", "shared"})

# 检测模型漏写逗号或引号闭合错位导致相邻 JSON 结构键值被 repair_json 吞入字符串值的污染特征
_JSON_BLEED_RE = re.compile(
    r'(?:\\?["\'])'
    r"(?:reason|owner_id|patches|state_patches|effective_delta)"
    r'\\?["\']\s*:'
    r'|\\?["\'](?:op|key|value)\\?["\']\s*:\s*(?:\\?["\']|\[|-?\d)',
    re.IGNORECASE,
)


def has_json_bleed_artifact(value: Any) -> bool:
    """判断字符串或标签数组中是否混入了未闭合引号吞并的相邻 JSON 键值残片。"""
    if isinstance(value, str):
        return bool(_JSON_BLEED_RE.search(value))
    if isinstance(value, list):
        return any(isinstance(item, str) and bool(_JSON_BLEED_RE.search(item)) for item in value)
    return False


def detect_raw_patches_json_bleed(raw_patches: Sequence[Any] | None) -> str | None:
    """扫描原始补丁列表，若发现任何 value 或 reason 存在 JSON 结构串味特征则返回简明告警描述。"""
    if not raw_patches:
        return None
    for idx, item in enumerate(raw_patches):
        if isinstance(item, StatePatchInput):
            key = item.key
            val = item.value
            reason = item.reason
        elif isinstance(item, Mapping):
            key = str(item.get("key") or f"#{idx}")
            val = item.get("value")
            reason = item.get("reason")
        else:
            continue
        if has_json_bleed_artifact(val):
            return f"字段 {key} 的 value 疑似因漏写逗号或未转义引号吞并了后续 JSON 键值"
        if isinstance(reason, str) and has_json_bleed_artifact(reason):
            return f"字段 {key} 的 reason 疑似因漏写逗号或未转义引号吞并了后续 JSON 键值"
    return None


def _coerce_numeric_operand(raw_value: Any) -> int | float | None:
    """容错解析数值补丁操作数：除有限数字外，兼容模型输出的 \"+2\"、\"-5\"、\"12.5\" 等数字字符串。"""
    if is_finite_number(raw_value):
        return raw_value
    if not isinstance(raw_value, str):
        return None
    text = raw_value.strip()
    if not text:
        return None
    # 先尝试按纯整数解析（兼容前导 + / -）
    unsigned = text[1:] if text[0] in "+-" else text
    if unsigned.isdigit():
        return int(text)
    try:
        parsed = float(text)
    except ValueError:
        return None
    return parsed if math.isfinite(parsed) else None


def _is_owner_compatible(
    *,
    field: StateField,
    raw_claimed: Any,
    roles: RoleContract | None,
) -> bool:
    """校验补丁声明的 owner_id 是否与 Schema 字段归属兼容。

    - field.key 在 StateSchema 内严格全局唯一：模型漏填或填 null/none 时自动对齐 field.owner_id；
    - 模型将 owner_id 误写为该人物标准姓名或别名时，通过 roles.resolve 对齐放行；
    - 指向其他人物或公共字段被错误绑定具体人物时依然严格拦截，严防多角色串台。
    """
    claimed_str = raw_claimed.strip() if isinstance(raw_claimed, str) else ""
    claimed_lower = claimed_str.lower()
    claimed: str | None = None if claimed_lower in _EMPTY_OWNER_TOKENS else claimed_str

    if field.owner_id is None:
        return claimed is None or claimed_lower in _PUBLIC_OWNER_TOKENS

    if claimed is None or claimed == field.owner_id:
        return True
    if roles is not None:
        resolved = roles.resolve(claimed, include_hidden=True)
        if resolved == field.owner_id:
            return True
    return False


def _sanitize_reason(raw_reason: Any) -> str:
    """清理补丁变动原因文本：剥离可能的 JSON 串味残片、折叠换行与多余空白，并裁剪至上限以内。"""
    if raw_reason is None:
        return ""
    text = " ".join(str(raw_reason).split()).strip()
    bleed_match = _JSON_BLEED_RE.search(text)
    if bleed_match is not None:
        text = text[: bleed_match.start()].rstrip(' ,;"\'\\')
    return text[:MAX_PATCH_REASON_LENGTH]


def _extract_patch_parts(item: Any) -> tuple[str, str, Any, str] | None:
    """容错提取原始补丁四元组 (key, op, value, reason)，格式非法返回 None。"""
    if isinstance(item, StatePatchInput):
        return item.key.strip(), item.op, item.value, _sanitize_reason(item.reason)
    if not isinstance(item, Mapping):
        return None
    raw_key = item.get("key")
    raw_op = item.get("op")
    if not isinstance(raw_key, str) or not isinstance(raw_op, str):
        return None
    key = raw_key.strip()
    op = raw_op.strip().lower()
    if not key or op not in _VALID_OPS:
        return None
    if "value" not in item:
        return None
    return key, op, item["value"], _sanitize_reason(item.get("reason", ""))


def _extract_tag_operands(raw_value: Any) -> list[str] | None:
    """校验并提取 tags 字段 add/remove 操作的标签列表（允许单字符串或纯字符串数组）。"""
    if isinstance(raw_value, str):
        return [raw_value]
    if isinstance(raw_value, list) and all(isinstance(x, str) for x in raw_value):
        return list(raw_value)
    return None


def _apply_numeric_patch(
    *,
    field: StateField,
    op: str,
    raw_value: Any,
    before: int | float,
    turn_base: int | float,
    origin: str,
) -> tuple[int | float, int | float] | None:
    """对 gauge/number 字段执行硬校验、防 set/拆单绕过截断与上下界钳位。"""
    if origin == "proactive" and field.type == "gauge":
        return None
    if op not in ("delta", "set"):
        return None
    numeric_value = _coerce_numeric_operand(raw_value)
    if numeric_value is None:
        return None

    prefer_int = (
        isinstance(field.default, int)
        and not isinstance(field.default, bool)
        and isinstance(before, int)
        and not isinstance(before, bool)
        and isinstance(numeric_value, int)
        and not isinstance(numeric_value, bool)
        and (
            field.max_delta_per_turn is None
            or (
                isinstance(field.max_delta_per_turn, int)
                and not isinstance(field.max_delta_per_turn, bool)
            )
        )
    )

    if op == "set":
        raw_delta = float(numeric_value) - float(before)
    else:
        raw_delta = float(numeric_value)

    if field.max_delta_per_turn is not None:
        max_step = float(field.max_delta_per_turn)
        # 1. 截断本条补丁的相对变动幅度
        clamped_delta = max(-max_step, min(max_step, raw_delta))
        candidate = float(before) + clamped_delta
        # 2. 二次锚定本轮起始基线，防止同轮输出多条同 key 补丁拆分绕过 max_delta_per_turn
        turn_low = float(turn_base) - max_step
        turn_high = float(turn_base) + max_step
        candidate = max(turn_low, min(turn_high, candidate))
    else:
        candidate = float(before) + raw_delta

    # 3. 执行 [min, max] 区间钳位
    clamped = clamp_number(candidate, field.min, field.max)
    after = normalize_number(clamped, prefer_int=prefer_int)
    if after == before:
        return None

    effective_delta = normalize_number(float(after) - float(before), prefer_int=prefer_int)
    return after, effective_delta


def _apply_text_patch(
    *,
    op: str,
    raw_value: Any,
    before: str,
) -> str | None:
    """对 text 字段执行类型校验、防 JSON 结构串味拦截、首尾空白清理与长度截断。"""
    if op != "set" or not isinstance(raw_value, str):
        return None
    if has_json_bleed_artifact(raw_value):
        return None
    after = raw_value.strip()[:MAX_TEXT_VALUE_LENGTH]
    if after == before:
        return None
    return after


def _apply_tags_patch(
    *,
    op: str,
    raw_value: Any,
    before: list[str],
) -> list[str] | None:
    """对 tags 字段执行 add/remove/set 操作、防 JSON 结构串味拦截并强制去重与数量上限保护。"""
    if has_json_bleed_artifact(raw_value):
        return None
    if op == "add":
        operands = _extract_tag_operands(raw_value)
        if operands is None:
            return None
        after = normalize_tags_list([*before, *operands], max_items=MAX_TAGS_PER_FIELD)
    elif op == "remove":
        operands = _extract_tag_operands(raw_value)
        if operands is None:
            return None
        to_remove = {item.strip() for item in operands if item.strip()}
        if not to_remove:
            return None
        after = [tag for tag in before if tag not in to_remove]
    elif op == "set":
        if isinstance(raw_value, str):
            after = normalize_tags_list([raw_value], max_items=MAX_TAGS_PER_FIELD) if raw_value.strip() else []
        elif isinstance(raw_value, list) and all(isinstance(x, str) for x in raw_value):
            after = normalize_tags_list(raw_value, max_items=MAX_TAGS_PER_FIELD)
        else:
            return None
    else:
        return None

    if after == before:
        return None
    return after


def apply_state_patches(
    schema: StateSchema,
    current: StateCurrent,
    raw_patches: Sequence[StatePatchInput | Mapping[str, Any]],
    *,
    turn_index: int,
    origin: str = "user",
    roles: RoleContract | None = None,
) -> tuple[StateCurrent, list[dict[str, Any]]]:
    """按 Schema 对原始补丁列表执行全量硬校验与状态归并，返回 (new_current, applied_patches)。"""
    field_map = schema.field_map()
    baseline = build_initial_state_current(schema)

    # 对齐并深拷贝当前值，保留本轮开始前的基线快照供防拆单绕过校验使用
    next_values: dict[str, Any] = {}
    turn_base_values: dict[str, Any] = {}
    for field in schema.fields:
        raw_cur = current.values.get(field.key, baseline.values[field.key])
        if field.type in ("gauge", "number"):
            val = raw_cur if is_finite_number(raw_cur) else baseline.values[field.key]
            val = clamp_number(val, field.min, field.max)
            prefer_int = isinstance(field.default, int) and not isinstance(field.default, bool)
            norm_val = normalize_number(val, prefer_int=prefer_int)
            next_values[field.key] = norm_val
            turn_base_values[field.key] = norm_val
        elif field.type == "text":
            val_str = raw_cur.strip()[:MAX_TEXT_VALUE_LENGTH] if isinstance(raw_cur, str) else baseline.values[field.key]
            next_values[field.key] = val_str
            turn_base_values[field.key] = val_str
        else:
            if isinstance(raw_cur, list) and all(isinstance(x, str) for x in raw_cur):
                val_tags = normalize_tags_list(raw_cur)
            else:
                val_tags = list(baseline.values[field.key])
            next_values[field.key] = val_tags
            turn_base_values[field.key] = list(val_tags)

    applied_patches: list[dict[str, Any]] = []
    for item in raw_patches or ():
        extracted = _extract_patch_parts(item)
        if extracted is None:
            continue
        key, op, raw_value, reason = extracted
        field = field_map.get(key)
        if field is None:
            continue
        claimed = item.owner_id if isinstance(item, StatePatchInput) else item.get("owner_id")
        if not _is_owner_compatible(field=field, raw_claimed=claimed, roles=roles):
            continue
        if roles and field.owner_id and field.owner_id not in roles.all_names:
            continue
        if roles and key == "present_characters":
            values = _extract_tag_operands(raw_value)
            if values is None or field.type != "tags":
                continue
            ids = [roles.resolve(x, include_hidden=True) for x in values]
            if None in ids:
                continue
            raw_value = [roles.all_names[r] for r in ids if r is not None]
            next_values[key] = normalize_tags_list(
                [roles.all_names.get(roles.resolve(x, include_hidden=True), x) for x in next_values[key]]
            )

        before = next_values[key]
        effective_delta: int | float | None = None
        after: Any = None

        if field.type in ("gauge", "number"):
            numeric_res = _apply_numeric_patch(
                field=field,
                op=op,
                raw_value=raw_value,
                before=before,
                turn_base=turn_base_values[key],
                origin=origin,
            )
            if numeric_res is None:
                continue
            after, effective_delta = numeric_res
            before_snapshot: Any = before
            after_snapshot: Any = after
        elif field.type == "text":
            text_res = _apply_text_patch(op=op, raw_value=raw_value, before=before)
            if text_res is None:
                continue
            after = text_res
            before_snapshot = before
            after_snapshot = after
        else:
            tags_res = _apply_tags_patch(op=op, raw_value=raw_value, before=before)
            if tags_res is None:
                continue
            after = tags_res
            before_snapshot = list(before)
            after_snapshot = list(after)

        next_values[key] = after
        applied_patches.append(
            {
                "key": field.key,
                "label": field.label,
                "owner_id": field.owner_id,
                "op": op,
                "value": list(raw_value) if isinstance(raw_value, list) else raw_value,
                "effective_delta": effective_delta,
                "before": before_snapshot,
                "after": after_snapshot,
                "reason": reason,
                "hidden": field.hidden,
            }
        )

    next_turn_index = turn_index if applied_patches else current.last_turn_index
    new_current = StateCurrent(
        values=next_values,
        last_turn_index=next_turn_index,
        last_patches=applied_patches,
    )
    return new_current, applied_patches
