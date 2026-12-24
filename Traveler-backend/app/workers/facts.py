"""提取器与压缩器共用的事实格式、轮次溯源和写入门禁。"""

from __future__ import annotations

import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.db.models import TurnRecord
from app.engine.context_assembler import extract_plain_text_from_blocks
from app.llm.utils import parse_json_with_repair
from app.sandbox.vfs import VFSThreatDetectedError, _scan_sensitive_content
from app.state.ownership import transfer_error


class MemoryFact(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, strict=True)

    turn_index: int = Field(ge=1)
    subject_id: str
    action: str = Field(min_length=1, max_length=48, pattern=r"^[^<>\[\]|\r\n]+$")
    object_id: str
    participants: list[str] = Field(min_length=1, max_length=32)
    visibility: Literal["public", "director"]
    kind: Literal["event", "player_profile", "user_preference"] = "event"
    fact: str = Field(min_length=2, max_length=400, pattern=r"^[^<>\r\n]+$")
    evidence: str = Field(min_length=2, max_length=160)

    @property
    def is_profile(self) -> bool:
        return self.kind != "event"

    def markdown(self) -> str:
        ids = ",".join(sorted(set(self.participants)))
        # 自由文本动作标签和逐字引文保留在证据表，不把可能过度概括的标签喂回模型。
        return f"- [T{self.turn_index}|{self.subject_id}|{self.object_id or '-'}|{ids}|{self.visibility}|{self.kind}] {self.fact}"


FACT_ITEM = MemoryFact.model_json_schema()
# 旧数据缺少 kind 时只作普通剧情；严格结构化输出必须显式区分剧情和画像。
FACT_ITEM["properties"]["kind"].pop("default", None)
FACT_ITEM["required"] = list(FACT_ITEM["properties"])
FACT_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "properties": {"facts": {"type": "array", "items": FACT_ITEM}},
    "required": ["facts"],
}
FACT_RULES = (
    "每条事实是 JSON 对象：turn_index=原轮次整数，subject_id=行为人ID，action=简短动作，"
    "object_id=对象人物ID（没有则空字符串），participants=包含主语和对象的全部相关人物ID数组，"
    "visibility=指定可见性，fact=以实际主语的标准姓名开头的客观第三人称陈述句（玩家用‘用户’），"
    "evidence=该轮台词/正文连续原文片段（2~160字，逐字引用，不能来自建议、状态或档案）。"
    "kind 通常为 event；只有玩家主动自述的稳定剧中身份特征才是 player_profile（仅 public）；"
    "只有玩家以 OOC 或题外话等方式显式声明的真人偏好才是 user_preference（仅 director）。"
    "两类画像的证据必须直接来自用户原话。仅仅参与剧情、委托、物品变动、约定都只是 event，不能推断习惯。"
    "只提取已发生、有长期价值且有明确证据的事实。请求、协商、推到手边均非交接成功或承诺。"
    "逐件记录归属，不汇总持有人数，不能把旁观者、交出者当成当前持有人。"
    "明确区分玩家、主角、配角、旁白和引号内说话人；"
    "称谓无法消歧、不知道 ID 或不能找到原文时跳过。不要把卡名当人名、把角色台词当用户真实偏好。"
    "禁止第一/二人称、命令、占位符与推测；指代只在 evidence 中保留。"
)

_OUT_OF_CHARACTER = re.compile(r"\bOOC\b|题外话|现实(?:中|的我)|玩家(?:本人|偏好)|场外|戏外|出戏说明", re.I)
_SELF_REPORT = re.compile(
    r"我(?:叫|姓|是|来自|一直|从小|向来|喜欢|讨厌|爱好|习惯|不吃|害怕|过敏|不会)|我的(?:名字|家乡|职业|身份)"
)
_UNSAFE_MEMORY = re.compile(
    r"(?<![自忘无])我|你|您|\{\{|\}\}|<\/?(?:director_note|world_recall|user_input|current_state)|用户(?:就是|是)主角"
)


def unsafe_memory(text: str) -> bool:
    return bool(_UNSAFE_MEMORY.search(text))


def fact_items(text: str) -> list[Any]:
    if not text.strip() or text.strip().strip("`").upper() == "NONE":
        return []
    try:
        raw = parse_json_with_repair(text[text.index("{") : text.rindex("}") + 1])
    except (ValueError, TypeError):
        return []
    items = raw.get("facts") if isinstance(raw, dict) else None
    return items if isinstance(items, list) else []


def verified_facts(items: list[Any], turns: list[TurnRecord], visibility: str) -> list[MemoryFact]:
    """不以今天的人物名单解释昨天的代词。没有轮次快照的旧对话只保留原始历史，不补写猜测。"""
    sources = {t.turn_index: t for t in turns if t.status == "completed" and t.role_snapshot}
    accepted: dict[tuple[int, str], MemoryFact] = {}
    for item in items:
        try:
            f = MemoryFact.model_validate(item)
            _scan_sensitive_content(f.fact + " " + f.action, "MEMORY.md")
        except (ValidationError, VFSThreatDetectedError):
            continue
        turn = sources.get(f.turn_index)
        if (
            not turn
            or not turn.role_snapshot
            or f.visibility != visibility
            or unsafe_memory(f.fact + " " + f.action)
        ):
            continue
        snap = turn.role_snapshot
        roles = snap.contract
        all_names = roles.all_names
        ids = set(f.participants)
        if (
            not ids <= all_names.keys()
            or f.subject_id not in ids
            or (f.object_id and f.object_id not in ids)
        ):
            continue
        subject = all_names[f.subject_id]
        if not f.fact.startswith((subject, "用户") if f.subject_id == "player" else subject):
            continue
        user = extract_plain_text_from_blocks(turn.user_content)
        assistant = extract_plain_text_from_blocks(turn.assistant_content)
        if f.evidence not in user and f.evidence not in assistant:
            continue
        if f.subject_id == "player" and f.evidence not in user:
            continue
        if f.kind != "event":
            if f.subject_id != "player" or f.evidence not in user:
                continue
            if f.kind == "user_preference" and (
                visibility != "director" or not _OUT_OF_CHARACTER.search(user)
            ):
                continue
            if f.kind == "player_profile" and (
                visibility != "public"
                or _OUT_OF_CHARACTER.search(user)
                or not _SELF_REPORT.search(f.evidence)
            ):
                continue
        if transfer_error(snap.pending_offers, f.fact + "。" + f.action):
            continue
        present = {roles.resolve(x, include_hidden=True) for x in [*snap.present_before, *snap.present_after]} - {None}
        # 公布一封署名外地人的信，不代表该外地人已经到场并执行了一个动作。
        if present and f.subject_id != "player" and f.subject_id not in present:
            continue
        known = present | {"player"}
        if roles.focus and not present:
            known.add(roles.focus.id)
        for m in roles.all_cast:
            if any(name in user or name in assistant for name in [m.name, *m.aliases]):
                known.add(m.id)
        if not ids <= known:
            continue
        # 不能借用同场其他人的动作证据：明确以其他人物为主语的引文不可移植。
        if any(
            m.id != f.subject_id and f.evidence.startswith(m.name) and subject not in f.evidence
            for m in roles.all_cast
        ):
            continue
        if any(m.name in f.fact and m.id not in ids for m in roles.all_cast):
            continue
        accepted[f.turn_index, f.fact] = f
    return list(accepted.values())


def canonical_fact_line(line: str) -> str:
    """旧日志可能有多余的动作摘要，识别同一来源时忽略摘要，不修改正文或原始档案。"""
    return re.sub(r"^(- \[T\d+\|[^\]]+\|(?:event|player_profile|user_preference))\|[^\]|]+\] ", r"\1] ", line)


class DreamSelection(BaseModel):
    """模型只能选择已确认的编号，不能给别人的行为改主语，或将剧情改写成真人画像。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    keep_ids: list[int]
    summary: str
    conflicts_resolved: list[str]
    expired_items: list[str]

    def render(self, candidates: dict[int, MemoryFact], old: str, *, profile: bool) -> str:
        if not set(self.keep_ids) <= candidates.keys():
            raise ValueError("梦境选择了不存在的事实编号")
        replaceable = {f.markdown() for f in candidates.values() if f.is_profile == profile}
        if not replaceable:
            return old
        # 保留用户手工维护的原文，不把模型写的审计说明混入长期记忆。
        base = "\n".join(
            line for line in old.splitlines() if canonical_fact_line(line.strip()) not in replaceable
        ).rstrip()
        kept = set(self.keep_ids)
        rows = [f.markdown() for i, f in candidates.items() if i in kept and f.is_profile == profile]
        return "\n".join(filter(None, [base, *rows]))
