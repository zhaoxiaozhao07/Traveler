"""生图 MCP 工具 JSON Schema 探测、参考图参数剥离与参数映射纯逻辑辅助模块。"""

from __future__ import annotations

import copy
from typing import Any, Literal

# URL 优先类参考图字段（单图优先于多图）
URL_REF_PARAM_CANDIDATES: tuple[str, ...] = (
    "image_url",
    "init_image_url",
    "ref_image_url",
    "reference_image_url",
    "source_image_url",
    "input_image_url",
    "style_image_url",
    "img_url",
    "image_urls",
    "init_image_urls",
    "ref_image_urls",
    "reference_image_urls",
)

# Base64 专属类参考图字段（单图优先于多图）
BASE64_REF_PARAM_CANDIDATES: tuple[str, ...] = (
    "image_base64",
    "init_image_base64",
    "ref_image_base64",
    "reference_image_base64",
    "base64_image",
    "img_base64",
    "b64_image",
    "image_b64",
    "image_base64s",
    "base64_images",
)

# 通用图像载荷类参考图字段（可接收 URL 或 Data URI）
GENERIC_REF_PARAM_CANDIDATES: tuple[str, ...] = (
    "image",
    "reference_image",
    "ref_image",
    "init_image",
    "input_image",
    "source_image",
    "style_image",
    "images",
    "reference_images",
    "ref_images",
    "init_images",
    "input_images",
)

# 参考图权重 / 重绘幅度候选字段
STRENGTH_PARAM_CANDIDATES: tuple[str, ...] = (
    "image_strength",
    "strength",
    "denoising_strength",
    "ref_strength",
    "reference_strength",
    "style_strength",
)

_URL_REF_SET: frozenset[str] = frozenset(URL_REF_PARAM_CANDIDATES)
_BASE64_REF_SET: frozenset[str] = frozenset(BASE64_REF_PARAM_CANDIDATES)
_GENERIC_REF_SET: frozenset[str] = frozenset(GENERIC_REF_PARAM_CANDIDATES)
_ALL_REF_PARAM_SET: frozenset[str] = _URL_REF_SET | _BASE64_REF_SET | _GENERIC_REF_SET

# 必填 negative_prompt 缺失时的默认兜底反向提示词
DEFAULT_NEGATIVE_PROMPT = (
    "lowres, blurry, deformed, bad anatomy, extra fingers, artifacts, text, watermark"
)

ReferenceEncodingMode = Literal["url", "data_uri", "raw_base64"]


def _iter_schema_branches(prop_spec: Any) -> list[dict[str, Any]]:
    """展开 JSON Schema 属性定义（兼容顶层定义及 Pydantic v2 / FastMCP 生成的 anyOf / oneOf）。"""
    if not isinstance(prop_spec, dict):
        return []
    branches: list[dict[str, Any]] = [prop_spec]
    for union_key in ("anyOf", "oneOf"):
        raw = prop_spec.get(union_key)
        if isinstance(raw, list):
            for item in raw:
                if isinstance(item, dict):
                    branches.append(item)
    return branches


def schema_accepts_str(prop_spec: Any) -> bool:
    """判断 JSON Schema 属性定义是否接受字符串类型（兼容 anyOf / oneOf）。"""
    for branch in _iter_schema_branches(prop_spec):
        typ = branch.get("type")
        if typ == "string":
            return True
        if isinstance(typ, list) and "string" in typ:
            return True
    return False


def schema_accepts_str_array(prop_spec: Any) -> bool:
    """判断 JSON Schema 属性定义是否接受字符串数组类型（兼容 anyOf / oneOf）。"""
    for branch in _iter_schema_branches(prop_spec):
        typ = branch.get("type")
        is_array = typ == "array" or (isinstance(typ, list) and "array" in typ)
        if not is_array:
            continue
        items = branch.get("items")
        if items is None:
            return True
        if isinstance(items, dict):
            item_type = items.get("type")
            if item_type is None or item_type == "string":
                return True
            if isinstance(item_type, list) and "string" in item_type:
                return True
            if schema_accepts_str(items):
                return True
    return False


def schema_accepts_number(prop_spec: Any) -> bool:
    """判断 JSON Schema 属性定义是否接受数字类型（number 或 integer，兼容 anyOf / oneOf）。"""
    for branch in _iter_schema_branches(prop_spec):
        typ = branch.get("type")
        if typ in ("number", "integer"):
            return True
        if isinstance(typ, list) and any(t in ("number", "integer") for t in typ):
            return True
    return False


def _get_properties_map(input_schema: dict[str, Any] | None) -> dict[str, Any]:
    """安全提取 JSON Schema 中的 properties 映射字典。"""
    if not isinstance(input_schema, dict):
        return {}
    props = input_schema.get("properties")
    return props if isinstance(props, dict) else {}


def detect_image_input_params(input_schema: dict[str, Any] | None) -> list[str]:
    """扫描工具输入 Schema，返回所有合法的候选参考图参数名（保持原大小写与定义顺序）。"""
    props = _get_properties_map(input_schema)
    matched: list[str] = []
    for prop_name, prop_spec in props.items():
        if not isinstance(prop_name, str):
            continue
        lower_name = prop_name.strip().lower()
        if lower_name not in _ALL_REF_PARAM_SET:
            continue
        if schema_accepts_str(prop_spec) or schema_accepts_str_array(prop_spec):
            matched.append(prop_name)
    return matched


def detect_strength_param(input_schema: dict[str, Any] | None) -> str | None:
    """扫描工具输入 Schema，返回首个匹配的参考图权重 / 重绘幅度参数名。"""
    props = _get_properties_map(input_schema)
    lower_to_orig: dict[str, str] = {
        k.strip().lower(): k for k in props if isinstance(k, str)
    }
    for candidate in STRENGTH_PARAM_CANDIDATES:
        orig_key = lower_to_orig.get(candidate)
        if orig_key is not None and schema_accepts_number(props.get(orig_key)):
            return orig_key
    return None


def _is_base64_field_name(param_name: str) -> bool:
    """判断参数名是否明确属于 Base64 专属图像入参。"""
    low = param_name.strip().lower()
    return low in _BASE64_REF_SET or "base64" in low or "b64" in low


def _is_array_only_param(prop_spec: Any) -> bool:
    """判断该字段是否以数组形式接收参考图（仅数组或不接受单字符串时返回 True）。"""
    accepts_arr = schema_accepts_str_array(prop_spec)
    accepts_str = schema_accepts_str(prop_spec)
    return accepts_arr and not accepts_str


def pick_reference_param_for_source(
    input_schema: dict[str, Any] | None,
    *,
    is_local_bytes: bool,
    explicit_param: str | None = None,
) -> tuple[str | None, bool, ReferenceEncodingMode]:
    """依据工具输入 Schema 与参考图来源类型，选择最佳注入参数名、是否数组包装与编码格式。

    返回：(target_param, is_array, encoding_mode)
    - target_param 为 None 表示当前工具未检测到可用参考图参数（如纯文生图工具）。
    - encoding_mode 取值："url"（直传链接）、"data_uri"（data:<mime>;base64,...）或 "raw_base64"（纯 Base64）。
    """
    props = _get_properties_map(input_schema)
    lower_to_orig: dict[str, str] = {
        k.strip().lower(): k for k in props if isinstance(k, str)
    }

    cleaned_explicit = (explicit_param or "").strip()
    if cleaned_explicit:
        orig_key = (
            cleaned_explicit
            if cleaned_explicit in props
            else lower_to_orig.get(cleaned_explicit.lower(), cleaned_explicit)
        )
        prop_spec = props.get(orig_key)
        is_arr = _is_array_only_param(prop_spec) if prop_spec is not None else False
        if is_local_bytes:
            encoding: ReferenceEncodingMode = (
                "raw_base64" if _is_base64_field_name(orig_key) else "data_uri"
            )
        else:
            encoding = "raw_base64" if _is_base64_field_name(orig_key) else "url"
        return orig_key, is_arr, encoding

    if is_local_bytes:
        groups: tuple[tuple[tuple[str, ...], ReferenceEncodingMode], ...] = (
            (BASE64_REF_PARAM_CANDIDATES, "raw_base64"),
            (GENERIC_REF_PARAM_CANDIDATES, "data_uri"),
            (URL_REF_PARAM_CANDIDATES, "data_uri"),
        )
    else:
        groups = (
            (URL_REF_PARAM_CANDIDATES, "url"),
            (GENERIC_REF_PARAM_CANDIDATES, "url"),
            (BASE64_REF_PARAM_CANDIDATES, "raw_base64"),
        )

    for candidates, encoding_mode in groups:
        # 同组内先匹配单图字符串字段，其次匹配多图数组字段
        str_match: str | None = None
        arr_match: str | None = None
        for cand in candidates:
            orig_key = lower_to_orig.get(cand)
            if orig_key is None:
                continue
            spec = props.get(orig_key)
            if schema_accepts_str(spec):
                str_match = orig_key
                break
            if arr_match is None and schema_accepts_str_array(spec):
                arr_match = orig_key
        if str_match is not None:
            return str_match, False, encoding_mode
        if arr_match is not None:
            return arr_match, True, encoding_mode

    return None, False, "url"


def strip_managed_reference_image_params(
    input_schema: dict[str, Any] | None,
    *,
    explicit_param: str | None = None,
) -> dict[str, Any]:
    """深拷贝工具 Schema 并剥离由宿主托管自动注入的参考图参数（含 properties 与 required）。"""
    cloned: dict[str, Any] = copy.deepcopy(input_schema) if isinstance(input_schema, dict) else {
        "type": "object",
        "properties": {},
    }
    props = cloned.get("properties")
    if not isinstance(props, dict):
        return cloned

    to_remove: set[str] = set(detect_image_input_params(cloned))
    cleaned_explicit = (explicit_param or "").strip()
    if cleaned_explicit:
        for key in list(props.keys()):
            if isinstance(key, str) and (
                key == cleaned_explicit or key.strip().lower() == cleaned_explicit.lower()
            ):
                to_remove.add(key)
        to_remove.add(cleaned_explicit)

    if not to_remove:
        return cloned

    for key in to_remove:
        props.pop(key, None)

    required = cloned.get("required")
    if isinstance(required, list):
        cloned["required"] = [item for item in required if item not in to_remove]

    return cloned


def ensure_required_negative_prompt(
    input_schema: dict[str, Any] | None,
    arguments: dict[str, Any],
) -> dict[str, Any]:
    """若工具 Schema 将 negative_prompt 声明为必填且调用入参未提供非空值，则自动补齐默认反向提示词。"""
    result = dict(arguments)
    if not isinstance(input_schema, dict):
        return result
    required = input_schema.get("required")
    if not isinstance(required, list):
        return result

    neg_key: str | None = None
    for req_item in required:
        if isinstance(req_item, str) and req_item.strip().lower() == "negative_prompt":
            neg_key = req_item
            break
    if neg_key is None:
        return result

    existing = result.get(neg_key)
    if not isinstance(existing, str) or not existing.strip():
        result[neg_key] = DEFAULT_NEGATIVE_PROMPT
    return result
