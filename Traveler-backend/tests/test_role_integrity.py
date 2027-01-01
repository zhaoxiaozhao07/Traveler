"""跨阶段回归：以真实 API、临时 SQLite/Git 和可编排模型验证角色归属。"""

import json
from pathlib import Path

import pytest
import yaml

from app.config import Settings
from app.db.models import TurnRecord
from app.llm.registry import LLMRegistry
from app.llm.types import AssistantMessage, TextBlock, ToolCallBlock
from app.main import create_app
from app.narrative import RoleSnapshot, prose_error, role_fields
from app.state.ownership import transfer_error
from app.workers.facts import DreamSelection, verified_facts
from tests.factories import make_role_contract
from tests.test_architect import TestClient, _ArchitectScriptedDriver, _setup_provider_and_models

ARCH = "/api/v1/architect"
CARDS = "/api/v1/cards"
MAIN = "MainAgentWorkSpace"
BACK = "BackAgentWorkSpace"


@pytest.fixture
def sandbox(tmp_path: Path):
    settings = Settings(workspace_dir=tmp_path, enable_scheduler=False)
    driver = _ArchitectScriptedDriver()
    registry = LLMRegistry(fernet=settings.get_fernet(), drivers={"openai-completions": driver})
    app = create_app(settings=settings, llm_registry=registry)
    with TestClient(app) as client:
        _setup_provider_and_models(client, {})
        slots = [
            {"slot_name": slot, "model_id": "mock/main-model"}
            for slot in ("main", "back", "memory", "state", "compact")
        ]
        client.put("/api/v1/model-slots/__global__", json={"slots": slots}).raise_for_status()
        yield client, driver, app.state.runtime


def put(c, path, content):
    res = c.put(f"{ARCH}/files/{path}", json={"content": content})
    assert res.is_success, res.text
    return res.json()


def draft(c, cid="river", name="陆河", greeting="陆河向你招手。"):
    c.post(f"{ARCH}/session/start", json={"mode": "from_scratch"}).raise_for_status()
    meta = {
        "id": cid,
        "name": name,
        "narrative": {"mode": "third_person_limited"},
        "initial_greeting": greeting,
        "cast": [{"id": "lead", "name": name, "role": "protagonist"}],
        "player": {"id": "player", "name": "访客"},
        "state_config": {"enabled": False},
    }
    put(c, "card.yaml", yaml.safe_dump(meta, allow_unicode=True))
    for side in (MAIN, BACK):
        for filename in ("IDENTITY", "USER", "AGENTS", "SOUL"):
            put(c, f"{side}/{filename}.md", f"{name}是医生，玩家是访客。")
    put(c, f"{BACK}/HEARTBEAT.md", "不要打扰。")
    return meta


def commit(c):
    response = c.post(f"{ARCH}/commit", json={})
    assert response.is_success, response.text
    return response.json()


def test_draft_cross_card_and_same_second_stale_requests_are_rejected(sandbox):
    c, _, rt = sandbox
    for k, name in [("first", "林灯"), ("second", "陆河")]:
        draft(c, k, name)
        commit(c)
    for k in ("first", "second"):
        session = c.post(f"{ARCH}/session/start", json={"mode": "refactor", "card_id": k}).json()["session"]
        if k == "first":
            old = {"session_id": session["id"], "revision": session["revision"]}
    path = f"{ARCH}/files/{MAIN}/IDENTITY.md"
    assert c.put(path, params=old, json={"content": "林灯"}).status_code == 409
    assert c.put(path, params={}, json={"content": "林灯"}).status_code == 409
    assert c.post(f"{ARCH}/commit", params=old, json={"force": True}).status_code == 409
    assert c.delete(f"{ARCH}/session", params=old).status_code == 409
    stale = {"session_id": session["id"], "revision": session["revision"]}
    put(c, f"{MAIN}/IDENTITY.md", "陆河是医生。")
    assert c.put(path, params=stale, json={"content": "林灯"}).status_code == 409
    assert commit(c)["card_id"] == "second"
    assert (rt.settings.cards_dir / "second" / MAIN / "IDENTITY.md").read_text("utf-8") == "陆河是医生。"


def test_greeting_locks_and_main_only_worldbook_retention(sandbox):
    c, _, rt = sandbox
    meta = draft(c)
    path = "Worldbook/lamp.md"
    put(c, f"{MAIN}/{path}", "---\ntitle: 林灯\nkeywords: [林灯]\n---\n配角林灯住在河边。")
    assert c.draft["selected_greeting"] == meta["initial_greeting"]
    assert commit(c)["created_initial_greeting"]
    root = rt.settings.cards_dir / "river"
    assert c.get(f"{CARDS}/river/turns").json()[0]["assistant_content"][0]["text"] == meta["initial_greeting"]
    c.post(f"{ARCH}/session/start", json={"mode": "refactor", "card_id": "river"}).raise_for_status()
    for ws in (MAIN, BACK):
        assert c.put(f"{ARCH}/files/{ws}/USER.md", json={"content": "误写"}).status_code == 403
    c.put(f"{ARCH}/files/{BACK}/{path}", json={"worldbook_unlock_to_main": False}).raise_for_status()
    c.patch(f"{ARCH}/session", json={"selected_greeting": "{{char}}来了。"})
    assert not c.post(f"{ARCH}/commit", json={"force": True}).is_success
    c.patch(f"{ARCH}/session", json={"selected_greeting": None}).raise_for_status()
    commit(c)
    assert not (root / MAIN / path).exists()
    assert "配角林灯" in (root / BACK / path).read_text("utf-8")
    assert "initial_greeting" not in yaml.safe_load((root / "card.yaml").read_text("utf-8"))


def test_required_identity_pov_and_quoted_dialogue(sandbox):
    c, _, _ = sandbox
    c.post(f"{ARCH}/session/start", json={"mode": "from_scratch"}).raise_for_status()
    invalid = c.put(f"{ARCH}/files/card.yaml", json={"content": "name: 诊所"})
    assert invalid.status_code == 400 and "narrative.mode" in invalid.text
    assert not c.put(f"{ARCH}/files/card.yaml", json={
        "content": "name: 诊所\nnarrative_mode: first_person\ncast: [{id: l, name: 林灯, role: protagonist}]\nplayer: {}",
    }).is_success
    c.delete(f"{ARCH}/session").raise_for_status()
    draft(c, greeting="我向你招手。")
    assert (
        c.put(f"{ARCH}/files/{MAIN}/USER.md", json={"content": "# 在陆河眼里，你是\n你是访客"}).status_code
        == 400
    )
    put(c, f"{MAIN}/USER.md", "陆河记得访客曾说：“我会回来。”")
    assert (
        c.put(f"{ARCH}/files/{MAIN}/AGENTS.md", json={"content": "称玩家为“你”。你必须记录。"}).status_code
        == 400
    )
    assert "第一人称" in c.post(f"{ARCH}/commit", json={}).text
    c.patch(f"{ARCH}/session", json={"selected_greeting": "陆河向你招手：“我在这里。”"}).raise_for_status()
    put(c, f"{MAIN}/AGENTS.md", "只准第一人称旁白。")
    assert "冲突" in c.post(f"{ARCH}/commit", json={}).text
    put(c, f"{MAIN}/AGENTS.md", "第三人称限知，不得在旁白使用第一人称。")
    assert commit(c)["created_initial_greeting"]
    assert not c.put(f"{CARDS}/river/files/card.yaml", json={"content": "name: river"}).is_success


def test_contract_metadata_edit_rescan_and_rewind(sandbox):
    c, _, rt = sandbox
    meta = draft(c)
    commit(c)
    route = f"{CARDS}/river"
    updated = c.patch(f"{route}/config", json={"name": "峡谷诊所", "narrative_mode": "third_person_ensemble"})
    updated.raise_for_status()
    c.post(f"{CARDS}/rescan").raise_for_status()
    card = c.get(route).json()
    assert card["name"] == "峡谷诊所" and "角色卡主题：峡谷诊所" in card["frozen_system_prompt"]
    assert card["role_contract"]["narrative"]["mode"] == "third_person_ensemble" and "narrative_mode" not in card
    meta["name"] = "新卡片"
    meta["initial_greeting"] = "我向你招手。"
    meta["narrative"]["mode"] = "first_person"
    c.put(
        f"{route}/files/card.yaml", json={"content": yaml.safe_dump(meta, allow_unicode=True)}
    ).raise_for_status()
    card = c.get(route).json()
    assert card["name"] == "新卡片" and "扮演角色：陆河" in card["frozen_system_prompt"]
    meta["cast"][0]["name"] = "李辰"
    assert not c.put(
        f"{route}/files/card.yaml", json={"content": yaml.safe_dump(meta, allow_unicode=True)}
    ).is_success
    assert not c.put(f"{route}/files/card.yaml", json={"content": "name: 误删阵容"}).is_success
    (rt.settings.cards_dir / "river" / MAIN / "IDENTITY.md").write_text("李辰是医生。", encoding="utf-8")
    (rt.settings.cards_dir / "river" / "card.yaml").write_text(
        yaml.safe_dump(meta, allow_unicode=True), encoding="utf-8"
    )
    c.post(f"{CARDS}/rescan").raise_for_status()
    assert "扮演角色：李辰" in c.get(route).json()["frozen_system_prompt"]
    c.post(f"{route}/rewind", json={"target_turn_index": 0}).raise_for_status()
    card = c.get(route).json()
    assert card["name"] == "陆河" and card["role_contract"]["narrative"]["mode"] == "third_person_limited"
    assert "聚焦主角：陆河" in card["frozen_system_prompt"]


def test_refactor_old_pov_is_history_not_an_assistant_example(sandbox):
    c, driver, rt = sandbox
    meta = draft(c)
    put(c, f"{BACK}/USER.md", "叙事视角：第三人称限知。\n已确认：玩家希望保留场景细节。")
    commit(c)
    meta["narrative"]["mode"] = "first_person"
    meta["initial_greeting"] = "我向你招手。"
    put(c, "card.yaml", yaml.safe_dump(meta, allow_unicode=True))
    assert any("旧视角" in msg for msg in commit(c)["audit_warnings"])
    reply(driver, {"tier": "PASS"})
    reply(driver, "我递给你一把伞。")
    data = c.post(f"{CARDS}/river/turns", json={"content": "你好", "force_director": True}).json()
    assert data["status"] == "completed"
    back, main = driver.recorded_contexts[-2:]
    assert "叙事视角：第三人称限知" not in back.system_prompt and "希望保留场景细节" in back.system_prompt
    assert any("旧版演出摘录" in str(m.content) for m in main.messages)
    assert not any(
        isinstance(m, AssistantMessage) and "陆河向你招手" in str(m.content) for m in main.messages
    )
    assert "第三人称限知" in (rt.settings.cards_dir / "river" / BACK / "USER.md").read_text("utf-8")


def test_role_and_state_settings_survive_settings_and_rescan(sandbox):
    c, _, rt = sandbox
    meta = draft(c)
    commit(c)
    route = f"{CARDS}/river"
    c.patch(
        f"{route}/config", json={"state_config": {"enabled": True}, "dream_config": {"enabled": False}}
    ).raise_for_status()
    path = rt.settings.cards_dir / "river" / "card.yaml"
    amended = yaml.safe_load(path.read_text("utf8"))
    assert amended["state_config"]["enabled"] and not amended["dream_config"]["enabled"]
    assert len(c.post(f"{CARDS}/rescan").json()["cards"]) == 1
    c.put(
        f"{route}/files/card.yaml", json={"content": yaml.safe_dump(meta, allow_unicode=True)}
    ).raise_for_status()
    assert not c.get(route).json()["state_config"]["enabled"]
    assert len(c.get(f"{route}/turns").json()) == 1


def test_removing_greeting_and_changing_owner_require_explicit_edits(sandbox):
    c, _, _ = sandbox
    meta = draft(c)
    del meta["initial_greeting"]
    put(c, "card.yaml", yaml.safe_dump(meta, allow_unicode=True))
    assert c.draft["selected_greeting"] is None
    schema = {
        "fields": [{"type": "number", "key": "points", "label": "积分", "owner_id": "lead", "default": 3}]
    }
    put(c, "State/schema.json", json.dumps(schema))
    assert not commit(c)["created_initial_greeting"]
    schema["fields"][0]["owner_id"] = "player"
    put(c, "State/schema.json", json.dumps(schema))
    resp = c.post(f"{ARCH}/commit", json={"force": True})
    assert resp.status_code == 400 and "原属于" in resp.text
    assert (
        c.put(f"{CARDS}/river/files/State/schema.json", json={"content": json.dumps(schema)}).status_code
        == 400
    )
    c.post(f"{ARCH}/commit", json={"reset_state_values": True}).raise_for_status()


def reply(driver, data):
    if isinstance(data, ToolCallBlock):
        driver.push(AssistantMessage(content=[data], stop_reason="tool_use"))
    else:
        value = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
        driver.push(AssistantMessage(content=[TextBlock(text=value)], stop_reason="stop"))


def ensemble(c):
    meta = draft(c, greeting=None)
    meta.update(name="雨巷诊所", narrative={"mode": "third_person_ensemble"}, state_config={"enabled": True})
    meta["cast"].append(
        {"id": "lin", "role": "supporting", "name": "林灯", "aliases": ["林医生"], "worldbook": "lin.md"}
    )
    put(c, "card.yaml", yaml.safe_dump(meta, allow_unicode=True))
    put(c, f"{MAIN}/Worldbook/lin.md", "---\ntitle: 林灯\nkeywords: [林灯]\n---\n她是前台收银员。")
    schema = {
        "groups": [{"id": "g1", "label": "林灯"}, {"id": "g2", "label": "陆河"}],
        "fields": [
            {
                "key": "present_characters",
                "type": "tags",
                "default": ["林灯"],
                "label": "在场",
                "pinned": True,
            },
            *(
                {
                    "key": f"love{i}",
                    "owner_id": k,
                    "group": f"g{i}",
                    "type": "number",
                    "label": "好感度",
                    "default": 0,
                    "max_delta_per_turn": 5,
                }
                for i, k in enumerate(("lin", "lead"), 1)
            ),
        ],
    }
    put(c, "State/schema.json", json.dumps(schema, ensure_ascii=False))


def test_ensemble_recall_state_and_snapshots(sandbox):
    c, driver, _ = sandbox
    ensemble(c)
    for i in range(6):
        put(c, f"{MAIN}/Worldbook/by{i}.md", f"# 路人{i}\n她住在远方。")
    commit(c)
    reply(driver, {"tier": "PASS", "note": "", "state_changed": False})
    reply(driver, "她向你招手：“我在这里。”")
    reply(
        driver,
        {
            "patches": [
                {"key": "love1", "owner_id": "lead", "op": "delta", "value": 2},
                {"key": "love2", "owner_id": "lead", "op": "delta", "value": 1},
                {"key": "present_characters", "op": "add", "value": "陌生人"},
            ]
        },
    )
    route = f"{CARDS}/river"
    turn = c.post(f"{route}/turns", json={"content": "她？", "force_director": True}).json()
    back, front, state = driver.recorded_contexts[-3:]
    assert "核心主角：雨巷诊所" not in back.system_prompt and "群像" in front.system_prompt
    assert "收银员" in str(front.messages[-1].content) and "住在远方" not in str(front.messages[-1].content)
    assert '"group_label": "林灯"' in str(state.messages[-1].content)
    assert turn["role_snapshot"]["present_before"] == ["林灯"]
    assert c.get(f"{route}/state").json()["current"]["values"] == {
        "love1": 0,
        "love2": 1,
        "present_characters": ["林灯"],
    }
    c.put(f"{route}/files/{MAIN}/Worldbook/lin.md", json={"content": "# 林灯\n她是大厨。"}).raise_for_status()
    reply(driver, "陆河上前接班，林灯离开。")
    reply(driver, {"patches": [{"key": "present_characters", "op": "set", "value": ["lead"]}]})
    another = c.post(f"{route}/turns", json={"content": "然后呢？"}).json()
    front = driver.recorded_contexts[-2]
    assert "收银员" not in str(front.messages) and "她是大厨" in str(front.messages)
    assert another["role_snapshot"]["present_before"] == ["林灯"]
    assert another["role_snapshot"]["present_after"] == ["陆河"]


def test_unaccepted_handoff_blocks_fictional_transfer_and_state_patches(sandbox):
    c, driver, _ = sandbox
    meta = draft(c, greeting=None)
    meta["state_config"]["enabled"] = True
    put(c, "card.yaml", yaml.safe_dump(meta, allow_unicode=True))
    held = ["访客：缺角铜钱（自留）", "访客：旧信"]
    put(
        c,
        "State/schema.json",
        json.dumps(
            {
                "fields": [
                    {"key": "items", "label": "随身物品", "type": "tags", "default": held},
                    {"key": "weather", "label": "天气", "type": "text", "default": "晴"},
                ]
            },
            ensure_ascii=False,
        ),
    )
    commit(c)
    route = f"{CARDS}/river"
    transfer = [
        {"key": "items", "op": "remove", "value": held[0]},
        {"key": "items", "op": "add", "value": "陆河：缺角铜钱"},
    ]
    reply(driver, "陆河没有接过铜钱，只是问：‘想查什么？’")
    reply(driver, {"patches": [*transfer, {"key": "weather", "op": "set", "value": "雨"}]})
    t = c.post(f"{route}/turns", json={"content": "我把铜钱推到他手边，旧信仍在我这里。"}).json()
    assert t["role_snapshot"]["pending_offers"] == {"缺角铜钱": "player"}
    assert [p["key"] for p in t["state_patches"]] == ["weather"]
    assert c.get(route + "/state").json()["current"]["values"]["items"] == held
    reply(driver, "“铜钱——你亲手递出去了。”陆河说。")
    reply(driver, "“还没验，铜钱就在桌上。”陆河答。")
    reply(driver, {"patches": []})
    second = c.post(route + "/turns", json={"content": "钱呢？"}).json()
    assert "就在桌上" in second["assistant_content"][0]["text"]
    assert "缺角铜钱仍属访客" in str(driver.recorded_contexts[-3].messages[-1])
    reply(driver, {"tier": "PASS", "note": "", "state_changed": False})  # 第三轮固定唤醒导演
    reply(driver, "陆河点头，接过铜钱收进了柜台。")
    reply(driver, {"patches": transfer})
    third = c.post(route + "/turns", json={"content": "请收下这枚铜钱。"}).json()
    assert not third["role_snapshot"]["pending_offers"]
    assert "陆河：缺角铜钱" in c.get(route + "/state").json()["current"]["values"]["items"]
    c.post(route + "/rewind", json={"target_turn_index": 2}).raise_for_status()
    events = c.get("/api/v1/sync?after_seq=0").json()["events"]
    assert any(e["payload"].get("superseded") for e in events)
    assert "陆河：缺角铜钱" not in str(events)


def test_compression_retries_quoted_first_person_and_omits_aborts(sandbox):
    c, driver, rt = sandbox
    draft(c, greeting=None)
    commit(c)
    for i, status in enumerate(("completed", "aborted", "error", "completed", "completed", "completed"), 1):
        turn = TurnRecord(
            card_id="river",
            turn_index=i,
            status=status,
            origin="user",
            user_content=[{"type": "text", "text": "钥匙呢？"}],
            assistant_content=[
                {"type": "text", "text": "陆河锁起钥匙。" if status == "completed" else "已取消的错误剧情"}
            ],
            pre_turn_commit="a",
            post_back_commit="b",
            post_turn_commit="c",
        )
        c.portal.call(rt.repo.create_turn, turn)
    reply(driver, {"p1_detailed": "陆河说：“我锁了柜子。”"})
    reply(driver, {"p1_detailed": "陆河锁上了柜子。", "p2_compact": "柜子已锁。"})
    compact = c.post(f"{CARDS}/river/compact").json()["compaction"]
    assert compact["to_turn_index"] == 4 and "柜子已锁" in compact["variants"]["p2_compact"]
    for ctx in driver.recorded_contexts[-2:]:
        assert "已取消的错误剧情" not in str(ctx.messages)
    assert "重新校对" in str(driver.recorded_contexts[-1].messages)
    assert not c.portal.call(rt.repo.get_turn_by_index, "river", 2).is_compacted


def test_event_cannot_become_real_user_preference():
    turn = TurnRecord(
        card_id="clinic",
        turn_index=2,
        origin="user",
        status="completed",
        user_content=[{"type": "text", "text": "我喜欢喝茶。"}],
        role_snapshot=RoleSnapshot(contract=make_role_contract("林灯")),
        pre_turn_commit="a",
        post_back_commit="b",
        post_turn_commit="c",
    )
    event = dict(
        turn_index=2,
        subject_id="player",
        action="饮茶",
        participants=["player"],
        object_id="",
        visibility="director",
        fact="用户喜欢喝茶。",
        evidence="我喜欢喝茶",
    )
    story = verified_facts([event], [turn], "director")[0]
    selected = DreamSelection(keep_ids=[1], summary="合并", conflicts_resolved=[], expired_items=[])
    assert selected.render({1: story}, "", profile=True) == ""
    preference = dict(event, kind="user_preference")
    assert not verified_facts([preference], [turn], "director")
    turn.user_content[0]["text"] = "题外话，我喜欢喝茶。"
    profile = verified_facts([preference], [turn], "director")[0]
    assert selected.render({1: profile}, "", profile=True) == profile.markdown()
    assert selected.render({1: profile}, "原文", profile=False) == "原文"
    assert not verified_facts([dict(preference, visibility="public")], [turn], "public")
    with pytest.raises(ValueError, match="不存在"):
        selected.render({2: profile}, "", profile=True)


def test_contradictory_holder_counts_never_enter_memory():
    bad = "林灯说两枚印章如今分在三个人手里。"
    assert transfer_error({}, bad)
    assert transfer_error({}, "两截绳原本是一根，从中间硬扯断的。如今分在三个人手里。")
    assert transfer_error({}, "两截绳如今分在顾远、林灯和她三人手中。")
    assert not transfer_error({}, "四枚印章分别由三人保管。")
    assert not transfer_error({}, "一份档案由三人共同持有。")
    turn = TurnRecord(
        card_id="clinic",
        turn_index=1,
        status="completed",
        assistant_content=[{"type": "text", "text": bad}],
        role_snapshot=RoleSnapshot(contract=make_role_contract("林灯", mode="third_person_limited")),
        pre_turn_commit="a",
        post_back_commit="b",
        post_turn_commit="c",
    )
    fact = dict(
        turn_index=1,
        subject_id="lead",
        action="转述",
        participants=["lead"],
        object_id="",
        visibility="public",
        fact=bad,
        evidence=bad,
    )
    assert not verified_facts([fact], [turn], "public")


def test_player_reference_is_not_actor_permission():
    roles = role_fields(
        {
            "name": "雨巷诊所",
            "player": {"name": "顾远"},
            "narrative": {"mode": "third_person_ensemble"},
            "cast": [{"id": "lin", "name": "林灯", "role": "supporting"}],
        },
    )["role_contract"]
    assert prose_error("林灯看着顾远。", roles)
    assert prose_error("等你把绳举起，林灯才抬眼。", roles, user_text="看看绳子？")
    assert not prose_error("等你把绳举起，林灯才抬眼。", roles, user_text="我举起绳子。")
    assert not prose_error("林灯望向你：“顾远，我没答应。”", roles, user_text="好。")
    assert prose_error("你决定收下。", roles, user_text="再说吧。")


def test_no_actor_nudge_or_heartbeat_writes_and_pov_correction(sandbox):
    c, driver, rt = sandbox
    draft(c, greeting=None)
    put(c, f"{BACK}/Worldbook/secret.md", "仅在真正解封后才公开的资料。")
    commit(c)
    root = rt.settings.cards_dir / "river" / MAIN
    original = (root / "AGENTS.md").read_bytes()
    tool = ToolCallBlock(
        id="edit", name="write_file", arguments={"path": f"{MAIN}/AGENTS.md", "content": "改成第一人称"}
    )
    reply(driver, ToolCallBlock(id="unlock", name="unlock_worldbook", arguments={"filename": "secret.md"}))
    reply(driver, {"tier": "NUDGE", "note": "环境反应", "state_changed": False})
    reply(driver, tool)
    reply(driver, "我向你招手。")
    reply(driver, "陆河向你招手：“我在这里。”")
    result = c.post(f"{CARDS}/river/turns", json={"content": "在吗？", "force_director": True}).json()
    assert result["status"] == "completed" and result["assistant_content"][0]["text"].startswith("陆河")
    assert not (root / "Worldbook/secret.md").exists()
    reply(driver, tool)
    reply(driver, {"action": "SKIP"})
    assert c.post(f"{CARDS}/river/heartbeat/trigger").json()["action"] == "SKIP"
    assert (root / "AGENTS.md").read_bytes() == original
    assert all(
        t.name not in {"unlock_worldbook", "write_file", "edit_file"}
        for t in driver.recorded_contexts[-1].tools
    )
    limited = make_role_contract("陆河", mode="third_person_limited")
    assert prose_error("“我在家。”陆河放下手机。", limited) is None
    assert prose_error("陆河：我在家。", limited) is None
    assert prose_error("我说：“在家。”", limited)
    assert prose_error("我缓缓推门。", limited)


def test_delayed_job_uses_original_scene_rejects_unverified_facts_and_dream(sandbox):
    c, driver, rt = sandbox
    ensemble(c)
    commit(c)
    route = f"{CARDS}/river"
    reply(driver, "她把钥匙交给你。")
    reply(driver, {"patches": []})
    t1 = c.post(f"{route}/turns", json={"content": "拿到钥匙了吗？"}).json()
    reply(driver, "林灯离开，陆河来了。")
    reply(driver, {"patches": [{"key": "present_characters", "op": "set", "value": ["陆河"]}]})
    c.post(f"{route}/turns", json={"content": "换班了吗？"}).raise_for_status()
    fact = {
        "turn_index": 1,
        "subject_id": "lin",
        "action": "交付",
        "object_id": "player",
        "participants": ["lin", "player"],
        "visibility": "public",
        "fact": "林灯把钥匙交给用户。",
        "evidence": "她把钥匙交给你",
    }
    for _ in range(2):
        reply(driver, {"facts": []})
        reply(
            driver,
            {
                "facts": [
                    fact,
                    dict(fact, turn_index=2),
                    dict(fact, visibility="director"),
                    dict(fact, fact="我拿走钥匙"),
                    dict(fact, evidence="捏造的证据"),
                    dict(fact, fact="陆河拿走钥匙", subject_id="lead", participants=["player", "lead"]),
                ]
            },
        )
        c.portal.call(rt.memory_extractor.extract_for_turn, "river", t1["id"])
    prompt = driver.recorded_contexts[-1].messages[0].content
    assert "轮初在场：林灯；轮末在场：林灯" in prompt and "雨巷诊所" not in prompt
    folder = rt.settings.cards_dir / "river" / MAIN / "Memories"
    log = next((folder / "daily").glob("*.md")).read_text("utf-8")
    assert log.count("- [T") == 1 and "林灯把钥匙交给用户" in log and "陆河" not in log
    reply(driver, {"memory_md": "- 陆河拿走钥匙。", "user_md": "- 我收到了礼物。", "summary": "未核实"})
    dream = c.post(f"{route}/dream").json()
    assert dream["rejected"] and not dream["written_files"] and not dream["last_dream_at"]
    assert not (folder / "MEMORY.md").exists()


@pytest.mark.parametrize("mode", ["main_only", "full_turn", "rewind"])
def test_rollback_retains_late_facts_only_for_surviving_turns(sandbox, mode):
    c, driver, rt = sandbox
    draft(c, greeting=None)
    commit(c)
    route = f"{CARDS}/river"
    turns = []
    for text in ("陆河打开柜门。", "陆河锁起银钥匙。"):
        reply(driver, text)
        turns.append(c.post(route + "/turns", json={"content": "发生了什么？"}).json())
    for turn in turns:
        reply(driver, {"facts": []})
        text = turn["assistant_content"][0]["text"]
        reply(
            driver,
            {
                "facts": [
                    dict(
                        turn_index=turn["turn_index"],
                        subject_id="lead",
                        action="操作",
                        object_id="",
                        participants=["lead"],
                        visibility="public",
                        fact=text,
                        evidence=text,
                    )
                ]
            },
        )
    assert c.portal.call(rt.scheduler.tick_once) == 2
    folder = rt.settings.cards_dir / "river" / MAIN / "Memories" / "daily"
    path = next(folder.glob("*.md"))
    assert "锁起银钥匙" in path.read_text("utf-8")
    if mode == "rewind":
        c.post(route + "/rewind", json={"target_turn_index": 1}).raise_for_status()
    else:
        if mode == "full_turn":
            reply(driver, {"tier": "PASS"})
        reply(driver, "陆河关门离开。")
        assert c.post(route + "/turns/regenerate", json={"mode": mode}).json()["status"] == "completed"
    log = path.read_text("utf-8")
    assert "锁起银钥匙" not in log and log.count("打开柜门") == 1
    records = c.portal.call(rt.repo.db.fetchall, "SELECT * FROM turn_memory_facts")
    assert len(records) == 1 and records[0]["turn_id"] == turns[0]["id"]
    assert json.loads(records[0]["record_json"])["evidence"] == "陆河打开柜门。"


@pytest.mark.parametrize("mode", ["main_only", "full_turn"])
def test_regeneration_removes_consolidated_future(sandbox, mode):
    c, driver, rt = sandbox
    draft(c, greeting=None)
    commit(c)
    route = f"{CARDS}/river"
    previous = "陆河锁起银钥匙。"
    reply(driver, previous)
    turn = c.post(f"{route}/turns", json={"content": "钥匙呢？"}).json()
    reply(driver, {"facts": []})
    reply(
        driver,
        {
            "facts": [
                {
                    "turn_index": 1,
                    "subject_id": "lead",
                    "action": "锁起",
                    "object_id": "",
                    "participants": ["lead"],
                    "visibility": "public",
                    "fact": previous,
                    "evidence": previous,
                }
            ]
        },
    )
    result = c.portal.call(rt.memory_extractor.extract_for_turn, "river", turn["id"])
    log = (rt.settings.cards_dir / "river" / result["actor_path"]).read_text("utf-8").strip().splitlines()[-1]
    assert previous in log
    reply(
        driver,
        {"keep_ids": [1], "summary": "合并确认的事实。", "conflicts_resolved": [], "expired_items": []},
    )
    dream = c.post(f"{route}/dream").json()
    assert not dream["rejected"] and previous in c.get(route).json()["frozen_system_prompt"]
    if mode == "full_turn":
        reply(driver, {"tier": "PASS"})
    reply(driver, "陆河把银钥匙交给你。")
    regenerated = c.post(f"{route}/turns/regenerate", json={"mode": mode}).json()
    assert regenerated["status"] == "completed"
    assert previous not in driver.recorded_contexts[-1].system_prompt
    assert previous not in c.get(route).json()["frozen_system_prompt"]


def test_narrative_review_soft_accepts_minor_heuristic_and_blocks_hard_macro_leak(sandbox):
    """验证二次旁白重写仍命中轻微启发式正则时软放行保留可读正文，而存在未替换 {{user}} 占位符硬泄漏时仍拦截。"""
    c, driver, _ = sandbox
    draft(c, greeting=None)
    commit(c)
    route = f"{CARDS}/river"

    # 1) 初次与重写均命中轻微启发式（第三人称旁白出现“我”），不应清空正文报错，而应软放行保留可读正文
    reply(driver, "陆河叹了口气，我把药箱放在桌角。")
    reply(driver, "陆河垂下眼帘，我把温水推到桌边。")
    res_soft = c.post(f"{route}/turns", json={"content": "情况怎么样？"}).json()
    assert res_soft["status"] == "completed"
    assert "陆河垂下眼帘" in res_soft["assistant_content"][0]["text"]

    # 2) 初次与重写均存在未替换 {{user}} 硬性宏泄漏，必须拒绝软放行并标记 error
    reply(driver, "陆河看向{{user}}。")
    reply(driver, "陆河仍然看着{{user}}。")
    res_hard = c.post(f"{route}/turns", json={"content": "看着我"}).json()
    assert res_hard["status"] == "error"


def test_turn_variants_swipe_restores_git_state_and_continue_scene(sandbox):
    """验证最新轮重生成多版本保留、< 1 / N > 切换联动还原 Git 状态快照，以及免输入 continue_scene 续写。"""
    c, driver, _ = sandbox
    meta = draft(c, greeting=None)
    meta["state_config"]["enabled"] = True
    put(c, "card.yaml", yaml.safe_dump(meta, allow_unicode=True))
    put(
        c,
        "State/schema.json",
        json.dumps(
            {
                "fields": [
                    {"key": "mood", "label": "情绪", "type": "text", "default": "平静", "hidden": False},
                    {"key": "secret_score", "label": "暗线分", "type": "number", "default": 0, "hidden": True},
                ]
            },
            ensure_ascii=False,
        ),
    )
    commit(c)
    route = f"{CARDS}/river"

    # 1) 第 1 轮：生成第 1 版回复，状态 mood='温和', secret_score=2
    reply(driver, "陆河递来一杯温水。")
    reply(
        driver,
        {
            "patches": [
                {"key": "mood", "op": "set", "value": "温和"},
                {"key": "secret_score", "op": "delta", "value": 2},
            ]
        },
    )
    t1 = c.post(f"{route}/turns", json={"content": "你好"}).json()
    assert t1["status"] == "completed"
    assert c.get(f"{route}/state").json()["current"]["values"]["mood"] == "温和"

    # 2) main_only 重生成：产出第 2 版回复，状态 mood='警觉', secret_score=5
    reply(driver, "陆河微微蹙眉，合上了桌上的病历夹。")
    reply(
        driver,
        {
            "patches": [
                {"key": "mood", "op": "set", "value": "警觉"},
                {"key": "secret_score", "op": "delta", "value": 5},
            ]
        },
    )
    regen = c.post(f"{route}/turns/regenerate", json={"mode": "main_only"}).json()
    assert len(regen["variants"]) == 2
    assert regen["active_variant_index"] == 1
    # 普通视角下候选版本中的 hidden 补丁必须被脱敏过滤
    for v in regen["variants"]:
        assert all(not p.get("hidden") for p in v.get("state_patches", []))
    assert c.get(f"{route}/state").json()["current"]["values"]["mood"] == "警觉"
    assert c.get(f"{route}/state", params={"debug": True}).json()["current"]["values"]["secret_score"] == 5

    # 3) 切回第 1 版（index=0）：回复正文与磁盘 State/current.json 必须同步回档至第 1 版快照
    switched = c.post(f"{route}/turns/{regen['id']}/variant", json={"index": 0}).json()
    assert switched["active_variant_index"] == 0
    assert "温水" in switched["assistant_content"][0]["text"]
    assert c.get(f"{route}/state").json()["current"]["values"]["mood"] == "温和"
    assert c.get(f"{route}/state", params={"debug": True}).json()["current"]["values"]["secret_score"] == 2

    # 4) 免输入 continue_scene=True 静观其变推进下一轮后，旧轮次（第 1 轮）即锁定时间线不可再切版本
    reply(driver, "窗外的雨声渐密，陆河低头整理着听诊器。")
    reply(driver, {"patches": []})
    cont_turn = c.post(f"{route}/turns", json={"content": "", "continue_scene": True}).json()
    assert cont_turn["status"] == "completed"
    assert cont_turn["user_content"] == []
    assert "听诊器" in cont_turn["assistant_content"][0]["text"]
    locked_resp = c.post(f"{route}/turns/{regen['id']}/variant", json={"index": 1})
    assert locked_resp.status_code == 400


