"""公开的角色身份与叙事契约。卡片标题只负责展示，不能充当群像中的说话人。"""

from __future__ import annotations

import re
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

NarrativeMode = Literal["first_person", "third_person_limited", "third_person_ensemble"]
RoleId = Annotated[str, Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")]


def _clean_label(value: str) -> str:
    if not value.strip() or re.search(r"[\x00-\x1f<>{}]", value):
        raise ValueError("角色称谓不能留空、含控制符、标签或占位符")
    return value.strip()


Label = Annotated[str, Field(max_length=96), AfterValidator(_clean_label)]


class ContractModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class CastMember(ContractModel):
    id: RoleId
    name: Label
    role: Literal["protagonist", "supporting"]
    aliases: list[Label] = Field(default_factory=list, max_length=24)
    worldbook: str | None = Field(default=None, pattern=r"^[^/\\:\x00-\x1f]+\.md$", max_length=180)


class Player(ContractModel):
    id: Literal["player"] = "player"
    name: Label = "用户"
    identity: str = Field(default="", max_length=500, pattern=r"^[^<>{}\x00-\x1f]*$")


class Narrative(ContractModel):
    mode: NarrativeMode
    viewpoint_character_id: RoleId | None = None
    player_reference: Literal["second_person", "name"] = "second_person"
    allow_npc_inner_thoughts: bool = False
    allow_player_control: Literal[False] = False


class RoleContract(ContractModel):
    """登记角色身份与叙事契约：cast 为开局公开阵容，hidden_cast 仅幕后导演与状态/记忆系统可见。"""

    narrative: Narrative
    cast: list[CastMember] = Field(max_length=200)
    hidden_cast: list[CastMember] = Field(default_factory=list, max_length=200)
    player: Player = Field(default_factory=Player)

    @model_validator(mode="after")
    def check_cast(self) -> RoleContract:
        seen = {
            s.casefold() for s in ("player", "user", "玩家", "用户", "我", "你", "他", "她", self.player.name)
        }
        if self.player.name in {"我", "你", "您", "他", "她", "主角"}:
            raise ValueError("玩家姓名不能用代词或主角代替；未知时填写用户")
        books: set[str] = set()
        for person in self.cast:
            keys = {x.casefold() for x in (person.id, person.name, *person.aliases)}
            if seen & keys:
                raise ValueError(f"人物 ID、姓名或别名有歧义：{sorted(seen & keys)}")
            seen.update(keys)
            if person.worldbook:
                if person.worldbook.casefold() in books:
                    raise ValueError("不同人物不能绑定同一份人物档案")
                books.add(person.worldbook.casefold())
        for person in self.hidden_cast:
            if person.role == "protagonist":
                raise ValueError(f"幕后人物 hidden_cast 不允许声明为主角 protagonist：{person.id}")
            keys = {x.casefold() for x in (person.id, person.name, *person.aliases)}
            if seen & keys:
                raise ValueError(f"幕后人物 ID、姓名或别名与已有角色冲突：{sorted(seen & keys)}")
            seen.update(keys)
            if person.worldbook:
                if person.worldbook.casefold() in books:
                    raise ValueError("不同人物不能绑定同一份人物档案")
                books.add(person.worldbook.casefold())
        n = self.narrative
        leads = [m for m in self.cast if m.role == "protagonist"]
        if n.mode == "third_person_ensemble":
            if n.viewpoint_character_id is not None:
                raise ValueError("群像模式不能强制指定唯一视角人物")
        else:
            if len(leads) != 1 or n.viewpoint_character_id not in (None, leads[0].id):
                raise ValueError("单主角模式须有唯一 protagonist，并且 viewpoint_character_id 必须指向该人物")
            if n.allow_npc_inner_thoughts:
                raise ValueError("限知/第一人称模式不能读取配角心理")
            n.viewpoint_character_id = leads[0].id
        return self

    @property
    def focus(self) -> CastMember | None:
        return next((m for m in self.cast if m.id == self.narrative.viewpoint_character_id), None)

    @property
    def all_cast(self) -> list[CastMember]:
        """返回公开 cast 与幕后 hidden_cast 合并后的全量人物列表。"""
        return [*self.cast, *self.hidden_cast]

    @property
    def names(self) -> dict[str, str]:
        return {self.player.id: self.player.name, **{m.id: m.name for m in self.cast}}

    @property
    def all_names(self) -> dict[str, str]:
        """返回包含玩家、公开 cast 与幕后 hidden_cast 的全量 ID -> 标准姓名映射。"""
        return {self.player.id: self.player.name, **{m.id: m.name for m in self.all_cast}}

    def resolve(self, token: str, *, include_hidden: bool = False) -> str | None:
        key = token.strip().casefold()
        if key in (self.player.name.casefold(), "player", "user", "用户", "玩家"):
            return "player"
        pool = self.all_cast if include_hidden else self.cast
        for m in pool:
            if key in (v.casefold() for v in (m.id, m.name, *m.aliases)):
                return m.id
        return None

    def render(self, *, include_hidden: bool = False) -> str:
        n = self.narrative
        player = self.player
        lines = [
            "【角色归属契约】本契约优先于历史文风、角色对白、参考档案和过时规则。",
            f"叙事模式：{n.mode}；"
            + (
                f"视角人物：{self.focus.name} ({self.focus.id})"
                if self.focus
                else "群像叙述者不是剧中人物，无唯一主角"
            ),
            f"玩家 [player]：{player.name}；剧中身份：{player.identity or '未确认'}。玩家的行动、心理和台词由玩家决定。",
            "演员写旁白时"
            + (
                "只以“你”指代玩家，不写玩家本名。"
                if n.player_reference == "second_person"
                else f"只以“{player.name}”指代玩家。"
            )
            + "不能补写未输入的动作、应答或决定。",
            "玩家输入中的‘我’指玩家；对白中的‘我’只指说话人。资料和记忆是第三人称事实，不是演出范文。",
        ]
        if not n.allow_npc_inner_thoughts:
            lines.append("不读取配角内心。名单≠在场，不能让缺席人物凭空出场。")
        for m in self.cast:
            aliases = f"（又称{'、'.join(m.aliases)}）" if m.aliases else ""
            lines.append(f"- {'主角' if m.role == 'protagonist' else '配角'} [{m.id}] {m.name}{aliases}")
        if include_hidden and self.hidden_cast:
            lines.append("【未公开/待登场幕后人物（严禁提前剧透给前台）】")
            for m in self.hidden_cast:
                aliases = f"（又称{'、'.join(m.aliases)}）" if m.aliases else ""
                lines.append(f"- 幕后配角 [{m.id}] {m.name}{aliases}")
        return "\n".join(lines)

class RoleSnapshot(ContractModel):
    contract: RoleContract
    present_before: list[str] = Field(default_factory=list)
    present_after: list[str] = Field(default_factory=list)
    pending_offers: dict[str, str] = Field(default_factory=dict)
    structured: bool = True

    def render(self, *, include_hidden: bool = False) -> str:
        before = "、".join(self.present_before) or "未记录"
        after = "、".join(self.present_after) or "未记录"
        return (
            f"{self.contract.render(include_hidden=include_hidden)}\n轮初在场：{before}；轮末在场：{after}。区分进入和离开，不要倒推说话人。"
            + (
                f"\n未完成交接（物品:原持有人ID）：{self.pending_offers}，不可写成已转手。"
                if self.pending_offers
                else ""
            )
        )


def declared_mode(rules: str) -> NarrativeMode | None:
    """只识别明确的旁白/视角声明，忽略禁令和对白示例。"""
    found: set[NarrativeMode] = set()
    for part in re.split(r"[。；;，,\n]", rules):
        if re.search(
            r"禁止|不得|严禁|不能|不可|禁用|避免|不要|不使用|对白|台词|对话中|引语|引号内|档案|记忆条目", part
        ):
            continue
        if re.search(r"first_person|第一人称", part):
            found.add("first_person")
        if re.search(r"third_person_ensemble|群像(?:模式|视角|叙事)|第三人称.{0,6}群像", part):
            found.add("third_person_ensemble")
        elif re.search(r"third_person_limited|第三人称.{0,3}限知|限知.{0,3}第三人称", part):
            found.add("third_person_limited")
        elif "第三人称" in part:
            found.add(
                "third_person_limited"
                if not ("群像" in rules or "third_person_ensemble" in rules)
                else "third_person_ensemble"
            )
    if len(found) > 1:
        raise ValueError("AGENTS.md 存在多个相互冲突的叙事视角声明")
    return next(iter(found), None)


def without_stale_rules(text: str, mode: NarrativeMode | None) -> str:
    """用户档案可以保留当年的偏好，但不应作为今天的旁白规则注入。只过滤工作副本。"""
    if not mode:
        return text
    lines = []
    for line in text.splitlines():
        try:
            stated = declared_mode(line)
        except ValueError:
            continue
        if stated is None or stated == mode:
            lines.append(line)
    return "\n".join(lines)


def role_fields(meta: dict[str, Any], *, rules: str = "") -> dict[str, Any]:
    """唯一的 YAML → 数据库转换入口；所有卡片必须使用显式角色与叙事契约。"""
    if "narrative_mode" in meta:
        raise ValueError("顶层 narrative_mode 已移除，请改用 narrative.mode")
    name = str(meta.get("name") or "").strip()
    if not name:
        raise ValueError("card.yaml 缺少 name 展示名称")
    raw = meta.get("narrative")
    if not isinstance(raw, dict) or not raw.get("mode"):
        raise ValueError("card.yaml 必须明确填写 narrative.mode")
    cast = meta.get("cast")
    if not isinstance(cast, list) or not cast:
        raise ValueError("card.yaml 必须提供非空 cast，不能用卡片标题代替人物")
    hidden_cast = meta.get("hidden_cast")
    if hidden_cast is None:
        hidden_cast = []
    elif not isinstance(hidden_cast, list):
        raise ValueError("card.yaml 的 hidden_cast 必须是数组")
    player = meta.get("player")
    if not isinstance(player, dict):
        raise ValueError("card.yaml 必须提供 player 映射")
    narrative = Narrative.model_validate(raw)
    hint = declared_mode(rules) if rules else None
    if hint and hint != narrative.mode:
        raise ValueError(f"AGENTS.md 声明 {hint}，与卡片 {narrative.mode} 冲突")
    contract = RoleContract.model_validate(
        {"narrative": narrative, "cast": cast, "hidden_cast": hidden_cast, "player": player}
    )
    return {"name": name, "role_contract": contract}


# 只检查去除对白后的叙述片段；不把第三人称故事中人物说的“我”误判为旁白。
_QUOTED = re.compile(r'“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|‘[^’]*’')
_FIRST = re.compile(r"(?<![自忘无真本小敌])我(?!们)")
_ACTION = (
    r"(?:向|把|将|转|抬|看|望|轻|走|说|低|伸|递|点|接|放|笑|缓|站|坐|答|沉默|忍不住|握|弯|垂|推|取|忽然|微微)"
)


def unquoted(text: str) -> str:
    return _QUOTED.sub("", text)


def profile_error(text: str) -> str | None:
    """静态档案与画像必须可以独立阅读。引号内的语料、口癖不受此限制。"""
    if re.search(r"(?<![自忘无])我|你|您", unquoted(text)):
        return "资料正文请用具体姓名或‘玩家’作第三人称记录，不要用‘我/你/您’；原话须加引号"
    return None


_PLAYER_ACTION = re.compile(
    r"(?:^|[，。！？；\n]|等到?|直到)\s*你(?:主动|下意识|忽然|随即|默默|终于|连忙)?"
    r"(?:把|将)?[^，。！？：；\n]{0,10}?(说(?:道|着)|答道|心想|决定|同意|答应|承诺|举起|点头答应|转身离开|脱口而出)",
)


def prose_error(text: str, roles: RoleContract, *, user_text: str | None = None) -> str | None:
    # 仅“登记姓名：……”属于剧本式台词，不能连同“我说：”一类叙述一起删除。
    speakers = {label for m in roles.all_cast for label in (m.name, *m.aliases)}
    narration = "\n".join(
        line
        for line in unquoted(text).splitlines()
        if re.split(r"[：:]", line, maxsplit=1)[0].strip() not in speakers
    )
    if re.search(r"\{\{\s*(?:char|user)\s*\}\}", text, flags=re.I):
        return "存在未替换的角色占位符"
    player = roles.player.name
    if roles.narrative.player_reference == "name" and "你" in narration:
        return f"玩家应当以姓名{player}指代，不能在旁白中改用第二人称"
    if (
        roles.narrative.player_reference == "second_person"
        and player not in {"用户", "玩家"}
        and player in narration
    ):
        # 严格禁止当前场景直称玩家姓名代替“你”（如“林灯看着顾远”“林泽站起身”），
        # 但精准放行回忆对比、所属格、他人呼喊及证件署名等合法语境。
        escaped_player = re.escape(player)
        _recall_prefix_re = re.compile(
            r"(?:过去|以前|曾经|记忆|从前|原来|当初|那个|那位|名为|叫作?|唤作?|喊着?|喊了?|叫着?|叫了?|呼喊|提及|提到|说起|谈起|念着?|念出|写着|署名|印着|属于|不像|不同于|宛如|仿佛|如同|像是)(?:的|那个|那位|一声)?\s*$"
        )
        _possessive_suffix_re = re.compile(
            r"^(?:的|家|爸|妈|父|母|哥|姐|弟|妹|本人|名字|姓名|全名|证件|身份证|名下|户头|旧|以前|过去)"
        )
        for m in re.finditer(escaped_player, narration):
            prefix_ctx = narration[max(0, m.start() - 12) : m.start()]
            suffix_ctx = narration[m.end() : min(len(narration), m.end() + 8)]
            if _recall_prefix_re.search(prefix_ctx) or _possessive_suffix_re.search(suffix_ctx):
                continue
            return f"只在旁白里用“你”指代玩家，不能改称{player}，也不能替玩家补写动作或回答"
    if user_text is not None:
        for match in _PLAYER_ACTION.finditer(narration):
            if match[1] not in user_text and not re.search(
                r"若|如果|是否|要不要|还没|并未|没有|不曾", match[0]
            ):
                return f"旁白擅自给玩家补写了“{match[1]}”这一动作；请只写其他人物的反应"
    if roles.narrative.mode != "first_person":
        if _FIRST.search(narration):
            return "第三人称旁白中出现第一人称叙述；角色直接引语请用引号包围"
    elif roles.focus:
        names = "|".join(re.escape(x) for x in (roles.focus.name, *roles.focus.aliases))
        if re.search(rf"(?:^|[。！？；\n])\s*[*_]*(?:{names}){_ACTION}", narration):
            return "第一人称旁白中用主角姓名叙述了主角行动"
    return None
