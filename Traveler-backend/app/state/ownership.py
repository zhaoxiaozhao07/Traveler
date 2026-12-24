"""物品归属的保守校验：提出交接和对方实际收下是两个事件。"""

from __future__ import annotations

import re

from app.narrative import RoleContract, RoleSnapshot, unquoted
from app.state.schema import StateCurrent, StateSchema

_OFFER = re.compile(
    r"递给|递到|交给|交你|交由|托付|托给|推到|推至|推向|放到.{0,8}手边|请.{0,8}(?:收|带|保管)"
)
_RECEIVE = re.compile(
    r"接过|接下|接住|拿起|拿走|拈起|收下|收起|收好|收进|收回|取走|取回|揣进|拾起|捡起|捡回|装进|交到.{1,10}手[里中]"
)
_NEGATION = re.compile(
    r"没|不|未|无意|拒|若|是否|想要|可以|准备|试图|打算|请|要不要|正要|欲|伸手去|等.{0,4}$"
)
_ASSERT_TRANSFER = re.compile(
    r"(?:递|交)(?:出去了?|出去|了|给了)|带走|已(?:经)?.{0,8}(?:交|递|拿|带|归|收|送)|不在.{0,6}手[上里中]|约定.{0,12}(?:返|归|送)还?"
)


def _inventory_keys(schema: StateSchema) -> set[str]:
    return {
        f.key
        for f in schema.fields
        if f.type == "tags"
        and f.visible_to_main
        and not f.hidden
        and (
            f.key in {"items", "inventory", "possessions"} or f.label in {"物品", "随身物品", "行囊", "背包"}
        )
    }


def holders(schema: StateSchema, current: StateCurrent, roles: RoleContract) -> dict[str, str]:
    """只处理确定的 `姓名：物品（说明）` 或绑定人物的物品栏，普通标签不猜测。"""
    owners: dict[str, set[str]] = {}
    field_map = schema.field_map()
    for key in _inventory_keys(schema):
        for tag in current.values.get(key, []):
            parts = re.split(r"[：:]", tag, maxsplit=1)
            owner = roles.resolve(parts[0], include_hidden=True) if len(parts) == 2 else field_map[key].owner_id
            item = re.split(r"[（(]", parts[-1], maxsplit=1)[0].strip()
            if owner and 2 <= len(item) <= 48 and not re.search(r"[<>\n]", item):
                owners.setdefault(item, set()).add(owner)
    return {item: next(iter(ids)) for item, ids in owners.items() if len(ids) == 1}


def _mentioned(item: str, text: str) -> bool:
    return item in text or (
        len(item) > 2 and bool(re.fullmatch(r"[\u4e00-\u9fff]{2}", item[-2:])) and item[-2:] in text
    )


def _received(item: str, text: str) -> bool:
    # 台词里的打算、事后推断或否定句不能作为成交凭据。
    for sentence in re.split(r"[。！？；\n]", unquoted(text)):
        if not _mentioned(item, sentence):
            continue
        for match in _RECEIVE.finditer(sentence):
            before = sentence[: match.start()].rsplit("，", 1)[-1][-12:]
            if not _NEGATION.search(before):
                return True
    return False


def pending_offers(
    held: dict[str, str],
    previous: RoleSnapshot | None,
    previous_user: str,
    user: str,
) -> dict[str, str]:
    pending = previous.pending_offers if previous else {}
    # 兼容尚无交接记录的历史快照；旧持有人未变时，不能从提议反推已转手。
    source = user
    if previous and "pending_offers" not in previous.model_fields_set:
        source += "\n" + previous_user
    proposals = [part for part in re.split(r"[，,。！？；\n]", source) if _OFFER.search(part)]
    return {
        item: owner
        for item, owner in held.items()
        if (pending.get(item) == owner or any(_mentioned(item, part) for part in proposals))
        and not _received(item, user)
    }


def still_pending(pending: dict[str, str], assistant: str) -> dict[str, str]:
    return {item: owner for item, owner in pending.items() if not _received(item, assistant)}


def pending_note(pending: dict[str, str], roles: RoleContract) -> str:
    if not pending:
        return ""
    all_names = roles.all_names
    labels = "；".join(
        f"{item}仍属{all_names[owner]}" for item, owner in pending.items() if owner in all_names
    )
    return f"交接尚未确认：{labels}。请求、推到手边不等于接收或承诺。没有明确拿取动作时，物品留在原处，不能推定被带走。"


_COUNT = r"(?:[一二两三四五六七八九十]|[1-9][0-9]?)"
_SEPARATE_HOLDERS = re.compile(
    rf"(?P<items>{_COUNT})(?:件|份|枚|把|根|截|块|支|张|颗|封|瓶|只|本|个)"
    r"[^。！？\n]{0,48}?(?:。(?:如今|现在|目前|而今|眼下))?(?:分在|分落在|分散在|分属|分别由|分给)"
    rf"(?:[\w、]{{1,24}}[、和与及][\w]{{1,8}}?)?(?P<owners>{_COUNT})(?:个)?人(?:手[里中上]|持有|保管)",
)


def _count(text: str) -> int:
    return int(text) if text.isdigit() else "〇一二三四五六七八九十".index(text.replace("两", "二"))


def transfer_error(pending: dict[str, str], text: str) -> str | None:
    # 只校验同句或显式承接上句的分持数量，不对共同持有、继续拆分或假设作推断。
    for match in _SEPARATE_HOLDERS.finditer(text):
        if re.search(r"共同|共享|假如|倘若|如果|又分|拆成|切成|分成|分为|各有", match[0]):
            continue
        if _count(match["owners"]) > _count(match["items"]):
            return "物品件数少于声称的独立持有人数。请逐件列明持有人，不把空手者算作持有人"
    for item in still_pending(pending, text):
        for sentence in re.split(r"[。！？；\n]", text):
            if not _mentioned(item, sentence) or _NEGATION.search(sentence):
                continue
            if _ASSERT_TRANSFER.search(sentence):
                return f"{item}只有交付提议，缺少接收动作，不能写成已经交付、约定归还或被带走"
    return None


def invalid_inventory_update(
    schema: StateSchema,
    current: StateCurrent,
    roles: RoleContract,
    pending: dict[str, str],
) -> set[str]:
    if not pending:
        return set()
    actual = holders(schema, current, roles)
    if any(actual.get(item) != owner for item, owner in pending.items()):
        # remove/add 是同一次交接，不能只拒绝其中一半。
        return _inventory_keys(schema)
    return set()
