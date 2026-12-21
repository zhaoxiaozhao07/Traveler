"""测试用最小显式角色契约，严禁依赖生产代码推断旧卡人物。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml

from app.narrative import RoleContract


def make_role_contract(
    name: str = "艾琳",
    *,
    mode: str = "first_person",
    player_name: str = "用户",
    cast: list[dict[str, Any]] | None = None,
) -> RoleContract:
    if cast is None:
        cast = [{"id": "lead", "name": name, "role": "protagonist"}]
    narrative: dict[str, Any] = {"mode": mode, "player_reference": "second_person"}
    if mode == "third_person_ensemble":
        narrative["viewpoint_character_id"] = None
    return RoleContract.model_validate(
        {"narrative": narrative, "cast": cast, "player": {"id": "player", "name": player_name}}
    )


def role_yaml(
    name: str,
    *,
    card_id: str | None = None,
    mode: str = "first_person",
    extra: dict[str, Any] | None = None,
) -> str:
    """显式契约的卡片配置夹具，不再依赖被移除的标题推断规则。"""
    data: dict[str, Any] = {
        "name": name,
        "narrative": {"mode": mode},
        "cast": [{"id": "lead", "name": name, "role": "protagonist"}],
        "player": {"id": "player", "name": "用户"},
    }
    if card_id is not None:
        data = {"id": card_id, **data}
    if extra:
        data.update(extra)
    return yaml.safe_dump(data, allow_unicode=True, sort_keys=False)


def ensure_role_identity(card_dir: Path, name: str) -> None:
    """配套 rescan 所需的公开身份档案，避免测试声明指向不存在的角色。"""
    target = card_dir / "MainAgentWorkSpace" / "IDENTITY.md"
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        target.write_text(f"{name}是此卡主角。", encoding="utf-8")
