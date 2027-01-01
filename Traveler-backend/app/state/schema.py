"""角色卡结构化状态 Schema、运行态文件读写与三视角过滤/格式化工具。

职责：
1. 使用 Pydantic v2 严格校验 `State/schema.json`、`State/current.json` 与增量补丁结构；
2. 强制所有状态字段 key 为扁平合法标识符（禁止点号、斜杠与嵌套路径）；
3. 提供磁盘读写辅助（缺失 `current.json` 时按 `schema.fields[*].default` 自动构造基线）；
4. 提供三视角过滤（玩家普通视角 / 导演调试视角）与面向 MainAgent / BackAgent 的紧凑提示词格式化。
"""

from __future__ import annotations

import json
import logging
import math
import re
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from app.narrative import RoleContract, RoleId
from app.sandbox.vfs import _atomic_write_text_sync

logger = logging.getLogger(__name__)

# 状态目录与标准相对路径常量
STATE_DIR_NAME = "State"
STATE_SCHEMA_FILENAME = "schema.json"
STATE_CURRENT_FILENAME = "current.json"
STATE_SCHEMA_REL_PATH = f"{STATE_DIR_NAME}/{STATE_SCHEMA_FILENAME}"
STATE_CURRENT_REL_PATH = f"{STATE_DIR_NAME}/{STATE_CURRENT_FILENAME}"

# 文本、标签与原因字段的全局硬上限
MAX_TEXT_VALUE_LENGTH = 500
MAX_TAGS_PER_FIELD = 50
MAX_PATCH_REASON_LENGTH = 80

# 严格扁平标识符正则（禁止点号、斜杠、空格与嵌套路径）
_FLAT_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]{0,63}$")

StateFieldType = Literal["gauge", "number", "text", "tags"]
StatePatchOp = Literal["delta", "set", "add", "remove"]


def is_finite_number(value: Any) -> bool:
    """判断值是否为有限数值（显式排除 bool、NaN 与 Inf）。"""
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def normalize_number(value: int | float, *, prefer_int: bool = False) -> int | float:
    """规范化数值表现形式：整数结果保持 int，浮点结果保留最多 4 位小数。"""
    if isinstance(value, int) and not isinstance(value, bool):
        return int(value)
    fval = float(value)
    if prefer_int and fval.is_integer():
        return int(round(fval))
    rounded = round(fval, 4)
    if rounded.is_integer():
        return int(round(rounded))
    return rounded


def clamp_number(
    value: int | float,
    min_val: int | float | None,
    max_val: int | float | None,
) -> int | float:
    """按可选上下界对数值执行区间钳位。"""
    result: int | float = value
    if min_val is not None and result < min_val:
        result = min_val
    if max_val is not None and result > max_val:
        result = max_val
    return result


def normalize_tags_list(raw_tags: list[str], *, max_items: int = MAX_TAGS_PER_FIELD) -> list[str]:
    """清理标签首尾空白、过滤空串、保序去重并限制最大数量。"""
    result: list[str] = []
    seen: set[str] = set()
    for item in raw_tags:
        cleaned = item.strip()
        if not cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        result.append(cleaned)
        if len(result) >= max_items:
            break
    return result


def _coerce_field_value(field: StateField, raw_value: Any) -> Any:
    """按字段定义将外部读取的运行态值安全归一化；类型不匹配时回退至字段默认值。"""
    if field.type in ("gauge", "number"):
        if is_finite_number(raw_value):
            clamped = clamp_number(raw_value, field.min, field.max)
            prefer_int = isinstance(field.default, int) and not isinstance(field.default, bool)
            return normalize_number(clamped, prefer_int=prefer_int)
        default_clamped = clamp_number(field.default, field.min, field.max)
        prefer_int = isinstance(field.default, int) and not isinstance(field.default, bool)
        return normalize_number(default_clamped, prefer_int=prefer_int)

    if field.type == "text":
        if isinstance(raw_value, str):
            return raw_value.strip()[:MAX_TEXT_VALUE_LENGTH]
        return str(field.default).strip()[:MAX_TEXT_VALUE_LENGTH]

    # tags 类型
    if isinstance(raw_value, list) and all(isinstance(x, str) for x in raw_value):
        return normalize_tags_list(raw_value)
    return normalize_tags_list(list(field.default))


class StateGroup(BaseModel):
    """状态面板 UI 分组容器定义（仅用于展示分组，不影响底层扁平 key）。"""

    id: str
    label: str

    @field_validator("id")
    @classmethod
    def _validate_group_id(cls, value: str) -> str:
        """校验分组 ID 为非空扁平合法标识符。"""
        cleaned = (value or "").strip()
        if not cleaned or not _FLAT_KEY_RE.match(cleaned):
            raise ValueError(f"分组 id 必须为不含点号或斜杠的合法扁平标识符，收到: {value!r}")
        return cleaned

    @field_validator("label")
    @classmethod
    def _validate_group_label(cls, value: str) -> str:
        """校验分组展示名称非空。"""
        cleaned = (value or "").strip()
        if not cleaned:
            raise ValueError("分组 label 不能为空")
        return cleaned


class StateField(BaseModel):
    """单个结构化状态字段定义（含类型、上下限、单轮变动上限与三视角可见性）。"""

    key: str
    label: str
    type: StateFieldType
    group: str | None = None
    owner_id: RoleId | None = None
    default: Any
    min: int | float | None = None
    max: int | float | None = None
    max_delta_per_turn: int | float | None = None
    pinned: bool = False
    hidden: bool = False
    visible_to_main: bool = True
    update_rule: str = ""

    @model_validator(mode="before")
    @classmethod
    def _compat_update_rule_aliases(cls, data: Any) -> Any:
        """兼容模型或手工配置将 update_rule 误写为 description / rule 的常见别名。"""
        if not isinstance(data, dict):
            return data
        raw_rule = data.get("update_rule")
        if isinstance(raw_rule, str) and raw_rule.strip():
            return data
        for alias in ("description", "rule"):
            alt = data.get(alias)
            if isinstance(alt, str) and alt.strip():
                patched = dict(data)
                patched["update_rule"] = alt.strip()
                return patched
        return data

    @field_validator("key")
    @classmethod
    def _validate_key(cls, value: str) -> str:
        """严格校验字段 key 为扁平合法标识符，禁止点号、斜杠与嵌套路径。"""
        if not isinstance(value, str):
            raise ValueError("状态字段 key 必须是字符串")
        cleaned = value.strip()
        if not cleaned or "." in cleaned or "/" in cleaned or "\\" in cleaned:
            raise ValueError(f"状态字段 key 禁止包含点号或斜杠，收到: {value!r}")
        if not _FLAT_KEY_RE.match(cleaned):
            raise ValueError(
                f"状态字段 key 必须以字母或下划线开头，仅含字母/数字/下划线/短横线且长度不超过 64，收到: {value!r}"
            )
        return cleaned

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str) -> str:
        """校验字段展示名称非空。"""
        cleaned = (value or "").strip()
        if not cleaned:
            raise ValueError("状态字段 label 不能为空")
        return cleaned

    @field_validator("group")
    @classmethod
    def _normalize_group(cls, value: str | None) -> str | None:
        """将空白分组名归一化为 None。"""
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @field_validator("update_rule")
    @classmethod
    def _normalize_update_rule(cls, value: str) -> str:
        """清理更新规则首尾空白。"""
        return (value or "").strip()

    @model_validator(mode="after")
    def _validate_type_and_bounds(self) -> StateField:
        """联合校验 default 类型、数值区间 min <= max 以及 max_delta_per_turn > 0。"""
        if self.min is not None and not is_finite_number(self.min):
            raise ValueError(f"字段 {self.key} 的 min 必须为有限数值")
        if self.max is not None and not is_finite_number(self.max):
            raise ValueError(f"字段 {self.key} 的 max 必须为有限数值")
        if self.min is not None and self.max is not None and self.min > self.max:
            raise ValueError(
                f"字段 {self.key} 的 min ({self.min}) 不能大于 max ({self.max})"
            )
        if self.max_delta_per_turn is not None:
            if not is_finite_number(self.max_delta_per_turn) or self.max_delta_per_turn <= 0:
                raise ValueError(
                    f"字段 {self.key} 的 max_delta_per_turn 必须为大于 0 的有限数值"
                )

        if self.type in ("gauge", "number"):
            if not is_finite_number(self.default):
                raise ValueError(
                    f"数值字段 {self.key} (type={self.type}) 的 default 必须为有限数字（不能为布尔值）"
                )
        elif self.type == "text":
            if not isinstance(self.default, str):
                raise ValueError(f"文本字段 {self.key} 的 default 必须为字符串")
        elif self.type == "tags":
            if not isinstance(self.default, list) or not all(
                isinstance(item, str) for item in self.default
            ):
                raise ValueError(f"标签字段 {self.key} 的 default 必须为字符串列表")
            self.default = normalize_tags_list(self.default)

        return self


class StateSchema(BaseModel):
    """角色卡 `State/schema.json` 完整结构定义。"""

    version: int = Field(default=1, ge=1)
    groups: list[StateGroup] = Field(default_factory=list)
    fields: list[StateField] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _compat_schema_version_alias(cls, data: Any) -> Any:
        """兼容顶层使用 schema_version 替代 version 的 Schema JSON。"""
        if isinstance(data, dict) and "version" not in data and "schema_version" in data:
            patched = dict(data)
            patched["version"] = patched["schema_version"]
            return patched
        return data

    @model_validator(mode="after")
    def _validate_uniqueness(self) -> StateSchema:
        """确保字段 key 与分组 id 在同一 Schema 内严格唯一。"""
        seen_keys: set[str] = set()
        for field in self.fields:
            if field.key in seen_keys:
                raise ValueError(f"StateSchema 存在重复字段 key: {field.key!r}")
            seen_keys.add(field.key)

        seen_groups: set[str] = set()
        for grp in self.groups:
            if grp.id in seen_groups:
                raise ValueError(f"StateSchema 存在重复分组 id: {grp.id!r}")
            seen_groups.add(grp.id)
        return self

    def field_map(self) -> dict[str, StateField]:
        """返回按 key 索引的字段定义映射。"""
        return {f.key: f for f in self.fields}


class StateCurrent(BaseModel):
    """角色卡 `State/current.json` 当前运行态快照模型。"""

    values: dict[str, Any] = Field(default_factory=dict)
    last_turn_index: int = Field(default=0, ge=0)
    last_patches: list[dict[str, Any]] = Field(default_factory=list)


class StatePatchInput(BaseModel):
    """StateAgent 输出的单条原始状态补丁输入结构。"""

    key: str
    owner_id: str | None = None
    op: StatePatchOp
    value: Any
    reason: str = ""


def get_present_characters(schema: StateSchema, current: StateCurrent) -> list[str]:
    """取唯一约定的 present_characters 在场名单，不以关键词猜测其他标签字段。"""
    field = schema.field_map().get("present_characters")
    if field is None or field.type != "tags" or not field.visible_to_main or field.hidden:
        return []
    value = current.values.get(field.key, field.default)
    return list(value) if isinstance(value, list) else []


def validate_role_bindings(schema: StateSchema, roles: RoleContract, current: StateCurrent | None = None) -> None:
    groups = {g.id: g.label for g in schema.groups}
    labels: dict[str, set[str | None]] = {}
    public_names = roles.names
    all_names = roles.all_names
    hidden_ids = {m.id for m in roles.hidden_cast}
    for f in schema.fields:
        owner = f.owner_id
        if owner:
            if owner not in all_names:
                raise ValueError(f"{f.key} 的 owner_id 不在角色契约中：{owner}")
            if owner in hidden_ids and not f.hidden and f.visible_to_main:
                raise ValueError(
                    f"{f.key} 绑定了幕后人物 {owner}，不能同时设为对玩家与前台演员公开可见（请设 hidden=true 或 visible_to_main=false）"
                )
        group_owner = roles.resolve(groups.get(f.group, ""), include_hidden=True) if f.group else None
        if group_owner and owner != group_owner:
            raise ValueError(f"{f.key} 的 owner_id 必须与分组人物一致（{group_owner}）")
        owners = labels.setdefault(f.label, set())
        if len(roles.all_cast) > 1 and owners and (owner is None or None in owners or owner in owners):
            raise ValueError(f"同名字段 {f.label} 必须使用不同的 owner_id 明确归属")
        owners.add(owner)
    present = schema.field_map().get("present_characters")
    if present is None:
        if len(roles.cast) > 1:
            raise ValueError("多角色卡必须定义 present_characters 在场名单")
        return
    if present.type != "tags" or not present.visible_to_main or present.hidden or present.owner_id:
        raise ValueError("present_characters 必须是演员与玩家可见的公共 tags")
    # 开局默认在场名单严禁包含未公开幕后人物 hidden_cast
    if not isinstance(present.default, list) or any(
        not isinstance(x, str) or roles.resolve(x, include_hidden=False) is None
        for x in present.default
    ):
        raise ValueError("present_characters 初始默认值只能包含公开 cast 和 player 已登记的人物姓名或 ID，不能提前放入 hidden_cast")
    if current is not None:
        cur_present = current.values.get(present.key, [])
        if not isinstance(cur_present, list) or any(
            not isinstance(x, str) or roles.resolve(x, include_hidden=True) is None
            for x in cur_present
        ):
            raise ValueError("在场名单只能包含 cast、hidden_cast 和 player 已登记的人物姓名或 ID")
    _ = public_names


def validate_owner_migration(old: StateSchema | None, new: StateSchema) -> None:
    """同名数字或背包不可无声转给另一个人；首度为旧字段补归属除外。"""
    if old is None:
        return
    previous = old.field_map()
    for field in new.fields:
        original = previous.get(field.key)
        if original and original.owner_id and original.owner_id != field.owner_id:
            raise ValueError(f'{field.key} 原属于 {original.owner_id}；请使用新 key 或在改造中显式重置状态')


def find_blind_protagonist_fields(schema: StateSchema, roles: RoleContract) -> list[StateField]:
    """检测单主角视角下归属视角主角本人却被误设为对 MainAgent 不可见（visible_to_main=False）的状态字段。"""
    focus = roles.focus
    if focus is None:
        return []
    return [
        field
        for field in schema.fields
        if field.owner_id == focus.id and not field.visible_to_main
    ]


def build_initial_state_current(schema: StateSchema) -> StateCurrent:
    """按 `schema.fields[*].default` 构造干净的初始运行态基线快照。"""
    values: dict[str, Any] = {}
    for field in schema.fields:
        values[field.key] = _coerce_field_value(field, field.default)
    return StateCurrent(values=values, last_turn_index=0, last_patches=[])


def load_card_state_schema(card_dir: Path) -> StateSchema | None:
    """从角色卡目录加载并校验 `State/schema.json`；缺失或损坏时记录警告并返回 None。"""
    schema_path = Path(card_dir) / STATE_DIR_NAME / STATE_SCHEMA_FILENAME
    if not schema_path.is_file():
        return None
    try:
        raw_text = schema_path.read_bytes().decode("utf-8-sig")
        raw_data = json.loads(raw_text)
        return StateSchema.model_validate(raw_data)
    except Exception as exc:
        logger.warning("加载或校验角色卡状态模板 %s 失败，将按无状态模板降级: %s", schema_path, exc)
        return None


def load_card_state_current(card_dir: Path, schema: StateSchema) -> StateCurrent:
    """加载 `State/current.json` 并按 schema 对齐补齐缺失字段；缺失或损坏时自动生成初始基线。"""
    baseline = build_initial_state_current(schema)
    current_path = Path(card_dir) / STATE_DIR_NAME / STATE_CURRENT_FILENAME
    if not current_path.is_file():
        return baseline

    try:
        raw_text = current_path.read_bytes().decode("utf-8-sig")
        raw_data = json.loads(raw_text)
        parsed = StateCurrent.model_validate(raw_data)
    except Exception as exc:
        logger.warning("加载角色卡运行态 %s 失败，将回退至 Schema 初始基线: %s", current_path, exc)
        return baseline

    aligned_values: dict[str, Any] = {}
    for field in schema.fields:
        if field.key in parsed.values:
            aligned_values[field.key] = _coerce_field_value(field, parsed.values[field.key])
        else:
            aligned_values[field.key] = baseline.values[field.key]

    valid_keys = set(aligned_values.keys())
    cleaned_patches = [
        dict(patch)
        for patch in parsed.last_patches
        if isinstance(patch, dict) and str(patch.get("key", "")) in valid_keys
    ]
    return StateCurrent(
        values=aligned_values,
        last_turn_index=parsed.last_turn_index,
        last_patches=cleaned_patches,
    )


def save_card_state_schema(card_dir: Path, schema: StateSchema) -> Path:
    """以原子替换方式将状态模板写入 `State/schema.json`（保留显式有效字段）。"""
    target = Path(card_dir) / STATE_DIR_NAME / STATE_SCHEMA_FILENAME
    serialized = json.dumps(schema.model_dump(exclude_none=True), ensure_ascii=False, indent=2) + "\n"
    _atomic_write_text_sync(target, serialized)
    return target


def save_card_state_current(card_dir: Path, current: StateCurrent) -> Path:
    """以原子替换方式将最新运行态写入 `State/current.json`，防止半截落盘损坏。"""
    target = Path(card_dir) / STATE_DIR_NAME / STATE_CURRENT_FILENAME
    serialized = json.dumps(current.model_dump(), ensure_ascii=False, indent=2) + "\n"
    _atomic_write_text_sync(target, serialized)
    return target


def filter_state_for_view(
    schema: StateSchema,
    current: StateCurrent,
    debug: bool = False,
) -> tuple[StateSchema, StateCurrent]:
    """按展示视角过滤状态模板与当前运行态。

    - debug=False（默认玩家普通视角）：严格剔除 `hidden == True` 的字段定义、数值与 `last_patches`，
      同时隐藏不含任何可见字段的分组，彻底杜绝隐藏暗线剧透；
    - debug=True（导演调试视角）：返回全量字段定义、全量数值与全量补丁记录。
    """
    if debug:
        return schema.model_copy(deep=True), current.model_copy(deep=True)

    visible_fields = [f.model_copy(deep=True) for f in schema.fields if not f.hidden]
    visible_keys = {f.key for f in visible_fields}
    used_group_ids = {f.group for f in visible_fields if f.group}
    visible_groups = [g.model_copy(deep=True) for g in schema.groups if g.id in used_group_ids]

    filtered_schema = StateSchema(
        version=schema.version,
        groups=visible_groups,
        fields=visible_fields,
    )
    filtered_values = {
        k: current.values[k]
        for k in (f.key for f in visible_fields)
        if k in current.values
    }
    filtered_patches = [
        dict(patch)
        for patch in current.last_patches
        if isinstance(patch, dict)
        and not bool(patch.get("hidden", False))
        and str(patch.get("key", "")) in visible_keys
    ]
    filtered_current = StateCurrent(
        values=filtered_values,
        last_turn_index=current.last_turn_index,
        last_patches=filtered_patches,
    )
    return filtered_schema, filtered_current


def _format_single_field_line(
    field: StateField,
    value: Any,
    *,
    show_visibility_tags: bool,
) -> str:
    """将单个状态字段格式化为紧凑可读的单行提示词文本。"""
    if field.type == "gauge":
        if field.min == 0 and field.max is not None:
            val_str = f"{value}/{field.max}"
        elif field.min is not None or field.max is not None:
            low = "-∞" if field.min is None else str(field.min)
            high = "+∞" if field.max is None else str(field.max)
            val_str = f"{value} (范围 {low}~{high})"
        else:
            val_str = str(value)
    elif field.type == "tags":
        tags = value if isinstance(value, list) else []
        val_str = "、".join(str(t) for t in tags) if tags else "无"
    else:
        val_str = str(value) if value is not None and str(value) != "" else "（空）"

    markers: list[str] = []
    if show_visibility_tags:
        if field.hidden:
            markers.append("对玩家隐藏")
        if not field.visible_to_main:
            markers.append("仅导演可见")
    marker_suffix = f" [{' / '.join(markers)}]" if markers else ""
    owner = f" [归属:{field.owner_id}]" if field.owner_id else ""
    return f"- {field.label} ({field.key}){owner}: {val_str}{marker_suffix}"


def _format_recent_patch_line(
    field: StateField,
    patch: dict[str, Any],
    *,
    show_visibility_tags: bool,
) -> str | None:
    """将单条最近生效补丁格式化为紧凑的状态跃迁提示行（避免展开冗长的 tags 全量数组）。"""
    op = str(patch.get("op") or "").strip().lower()
    before = patch.get("before")
    after = patch.get("after")
    raw_val = patch.get("value")
    eff_delta = patch.get("effective_delta")
    reason = str(patch.get("reason") or "").strip()

    if field.type in ("gauge", "number"):
        if is_finite_number(eff_delta):
            delta_num = float(eff_delta)
            sign = "+" if delta_num > 0 else ""
            delta_str = f"{sign}{int(delta_num)}" if delta_num.is_integer() else f"{sign}{delta_num:g}"
            transition = f"{before} -> {after} ({delta_str})"
        else:
            transition = f"{before} -> {after}"
    elif field.type == "tags":
        if op in ("add", "remove"):
            items = raw_val if isinstance(raw_val, list) else ([raw_val] if raw_val is not None else [])
            joined = "、".join(str(x).strip() for x in items if str(x).strip())
            if not joined:
                return None
            verb = "新增" if op == "add" else "移除"
            transition = f"{verb}「{joined}」"
        else:
            after_list = after if isinstance(after, list) else []
            joined = "、".join(str(x).strip() for x in after_list[:6] if str(x).strip())
            suffix = f" 等 {len(after_list)} 项" if len(after_list) > 6 else ""
            transition = f"更新为：{joined or '无'}{suffix}"
    else:
        before_str = str(before or "").strip()
        after_str = str(after if after is not None else (raw_val or "")).strip()
        if not after_str and not before_str:
            return None
        if before_str and len(before_str) <= 36 and len(after_str) <= 36:
            transition = f"{before_str} -> {after_str or '（空）'}"
        else:
            transition = f"更新为：{after_str or '（空）'}"

    markers: list[str] = []
    if show_visibility_tags:
        if field.hidden:
            markers.append("对玩家隐藏")
        if not field.visible_to_main:
            markers.append("仅导演可见")
    marker_suffix = f" [{' / '.join(markers)}]" if markers else ""
    owner = f" [归属:{field.owner_id}]" if field.owner_id else ""
    reason_suffix = f"（原因：{reason}）" if reason else ""
    return f"- {field.label} ({field.key}){owner}: {transition}{reason_suffix}{marker_suffix}"


def format_state_for_prompt(
    schema: StateSchema,
    current: StateCurrent,
    *,
    include_hidden: bool = True,
    main_only: bool = False,
    include_recent_patches: bool = True,
) -> str:
    """按三视角权限将当前状态及上轮刚发生的变化格式化为紧凑文本，供 `<current_state>` 标签注入。

    - MainAgent 视角：传 `include_hidden=True, main_only=True`，提取所有 `visible_to_main == True`
      的字段及对应上轮变动轨迹（包含主角心声/内心暗线 `hidden=True, visible_to_main=True`，排除纯幕后指标）；
    - BackAgent 视角：传 `include_hidden=True, main_only=False`，注入全部字段与变动并标注可见性边界；
    - 公开视角：传 `include_hidden=False, main_only=False`，仅保留对玩家可见的字段。
    """
    selected_fields: list[StateField] = []
    for field in schema.fields:
        if main_only and not field.visible_to_main:
            continue
        if not include_hidden and field.hidden:
            continue
        selected_fields.append(field)

    if not selected_fields:
        return ""

    selected_field_map = {f.key: f for f in selected_fields}
    show_vis_tags = include_hidden and not main_only
    group_label_map = {g.id: g.label for g in schema.groups}
    grouped_fields: dict[str | None, list[StateField]] = {}
    group_order: list[str | None] = []

    for g in schema.groups:
        grouped_fields[g.id] = []
        group_order.append(g.id)

    for field in selected_fields:
        gid = field.group if field.group in group_label_map else None
        if gid not in grouped_fields:
            grouped_fields[gid] = []
            group_order.append(gid)
        grouped_fields[gid].append(field)

    lines: list[str] = []
    for gid in group_order:
        items = grouped_fields.get(gid) or []
        if not items:
            continue
        if gid is not None:
            lines.append(f"[{group_label_map[gid]}]")
        elif len([k for k in group_order if grouped_fields.get(k)]) > 1:
            lines.append("[其他状态]")
        for field in items:
            val = current.values.get(field.key, field.default)
            lines.append(
                _format_single_field_line(
                    field,
                    val,
                    show_visibility_tags=show_vis_tags,
                )
            )

    if include_recent_patches and current.last_patches:
        patch_lines: list[str] = []
        for raw_patch in current.last_patches:
            if not isinstance(raw_patch, dict):
                continue
            pkey = str(raw_patch.get("key") or "").strip()
            pfield = selected_field_map.get(pkey)
            if pfield is None:
                continue
            formatted_patch = _format_recent_patch_line(
                pfield,
                raw_patch,
                show_visibility_tags=show_vis_tags,
            )
            if formatted_patch:
                patch_lines.append(formatted_patch)
        if patch_lines:
            turn_hint = f"（第 {current.last_turn_index} 轮）" if current.last_turn_index > 0 else ""
            lines.append(f"\n[上轮刚发生的状态变化{turn_hint}]")
            lines.extend(patch_lines)

    return "\n".join(lines)
