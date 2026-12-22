"""专项 E2E 与单元测试：{{user}} 玩家姓名配置、酒馆角色卡画廊、首聊多开局切换与 <user> 占位符净化。"""

from __future__ import annotations

import base64
import json
import struct
import zlib
from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient

from app.architect.st_parser import clean_greeting_text, parse_st_upload
from app.architect.tools import DraftValidationError, validate_draft_content
from app.config import Settings
from app.db.models import TurnRecord
from app.llm.registry import LLMRegistry
from app.main import create_app


def _make_png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _build_minimal_st_png(card_payload: dict) -> bytes:
    """构造带有效 PNG 像素与 ccv3 tEXt 元数据的最小合法酒馆角色卡 PNG。"""
    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = _make_png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
    raw_scanline = b"\x00\xff\x80\x40"
    idat = _make_png_chunk(b"IDAT", zlib.compress(raw_scanline))
    b64 = base64.b64encode(json.dumps(card_payload, ensure_ascii=False).encode("utf-8"))
    text_chunk = _make_png_chunk(b"tEXt", b"ccv3\x00" + b64)
    iend = _make_png_chunk(b"IEND", b"")
    return sig + ihdr + text_chunk + idat + iend


def _sample_st_card_payload() -> dict:
    return {
        "spec": "chara_card_v3",
        "spec_version": "3.0",
        "data": {
            "name": "测试群像卡",
            "creator": "测试作者",
            "character_version": "1.2",
            "tags": ["都市", "多开局"],
            "scenario": "海滨城市的初秋。",
            "creator_notes": "支持多开局与玩家自定义姓名。",
            "first_mes": "<custom>清晨，<user>推开厨房的门，林韵正把热汤端上桌。</custom>",
            "alternate_greetings": [
                "下午，<user>走进教学楼连廊，听见角落传来翻纸的声音。",
                "傍晚，{{user}}沿着沧江步道慢慢往前走。",
            ],
            "character_book": {
                "name": "测试世界书",
                "entries": [
                    {
                        "id": 0,
                        "enabled": True,
                        "constant": False,
                        "keys": ["林韵", "母亲"],
                        "comment": "林韵",
                        "content": "# 林韵\n她是<user>的母亲。",
                    }
                ],
            },
            "extensions": {
                "regex_scripts": [
                    {
                        "scriptName": "外层装饰",
                        "findRegex": "/<custom>[\\s\\S]*?<\\/custom>/gsi",
                        "replaceString": "<div>美化</div>",
                        "disabled": False,
                        "placement": [2],
                    }
                ]
            },
        },
    }


def _seed_multi_greeting_card(workspace: Path, card_id: str = "MultiCard") -> None:
    card_dir = workspace / "CharacterCards" / card_id
    for sub in (
        "MainAgentWorkSpace/Worldbook",
        "BackAgentWorkSpace/Worldbook",
        "State",
    ):
        (card_dir / sub).mkdir(parents=True, exist_ok=True)

    greetings = [
        {
            "label": "开局一·厨房清晨",
            "content": "清晨的排骨汤冒着热气，林韵把碗放到你面前。",
            "state_overrides": {
                "present_characters": ["沈清河", "林韵"],
                "location": "老城区·沈家·厨房",
                "time": "2024-09-16 07:10 星期一",
                "items": ["沈清河：手机", "沈清河：钥匙"],
            },
        },
        {
            "label": "开局二·江边傍晚",
            "content": "夕阳落在江面上，姜晚晴坐在芦苇旁的长椅上画画。",
            "state_overrides": {
                "present_characters": ["沈清河", "姜晚晴"],
                "location": "滨江带·河畔公园·长椅",
                "time": "2024-09-16 17:30 星期一",
                "items": ["沈清河：手机", "沈清河：热豆浆"],
            },
        },
    ]

    card_yaml = {
        "id": card_id,
        "name": "多开局测试卡",
        "narrative": {
            "mode": "third_person_ensemble",
            "player_reference": "second_person",
            "allow_player_control": False,
            "allow_npc_inner_thoughts": False,
        },
        "player": {
            "id": "player",
            "name": "沈清河",
            "identity": "江海大学大二学生",
        },
        "cast": [
            {"id": "lin_yun", "name": "林韵", "role": "supporting", "aliases": ["母亲"], "worldbook": "林韵.md"},
            {"id": "jiang_wanqing", "name": "姜晚晴", "role": "supporting", "aliases": ["晚晴"], "worldbook": "姜晚晴.md"},
        ],
        "state_config": {"enabled": True},
        "selected_greeting_index": 0,
        "initial_greeting": greetings[0]["content"],
        "greetings": greetings,
    }
    (card_dir / "card.yaml").write_text(
        yaml.safe_dump(card_yaml, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )

    schema = {
        "version": 1,
        "groups": [{"id": "scene", "label": "场景"}],
        "fields": [
            {
                "key": "present_characters",
                "label": "在场人物",
                "type": "tags",
                "group": "scene",
                "default": ["沈清河", "林韵"],
                "pinned": True,
                "hidden": False,
                "visible_to_main": True,
                "update_rule": "记录当前在场人物。",
            },
            {
                "key": "location",
                "label": "当前地点",
                "type": "text",
                "group": "scene",
                "default": "老城区·沈家·厨房",
                "pinned": True,
                "hidden": False,
                "visible_to_main": True,
                "update_rule": "记录当前地点。",
            },
            {
                "key": "time",
                "label": "当前时间",
                "type": "text",
                "group": "scene",
                "default": "2024-09-16 07:10 星期一",
                "pinned": True,
                "hidden": False,
                "visible_to_main": True,
                "update_rule": "记录当前时间。",
            },
            {
                "key": "items",
                "label": "随身物品",
                "type": "tags",
                "group": "scene",
                "default": ["沈清河：手机", "沈清河：钥匙"],
                "pinned": False,
                "hidden": False,
                "visible_to_main": True,
                "update_rule": "记录随身物品。",
            },
        ],
    }
    (card_dir / "State" / "schema.json").write_text(
        json.dumps(schema, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (card_dir / "State" / "current.json").write_text(
        json.dumps(
            {
                "values": {
                    "present_characters": ["沈清河", "林韵"],
                    "location": "老城区·沈家·厨房",
                    "time": "2024-09-16 07:10 星期一",
                    "items": ["沈清河：手机", "沈清河：钥匙"],
                },
                "last_turn_index": 0,
                "last_patches": [],
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )

    (card_dir / "MainAgentWorkSpace" / "IDENTITY.md").write_text("# 舞台\n海滨城市。\n", encoding="utf-8")
    (card_dir / "MainAgentWorkSpace" / "SOUL.md").write_text("# 质感\n克制日常。\n", encoding="utf-8")
    (card_dir / "MainAgentWorkSpace" / "AGENTS.md").write_text("# 纪律\n遵守角色契约。\n", encoding="utf-8")
    (card_dir / "MainAgentWorkSpace" / "USER.md").write_text(
        "# 玩家档案\n\n- 姓名：沈清河\n- 年龄：20岁\n",
        encoding="utf-8",
    )
    (card_dir / "MainAgentWorkSpace" / "Worldbook" / "林韵.md").write_text(
        "---\ntitle: 林韵\nkeywords:\n- 林韵\n- 母亲\n---\n\n# 林韵\n母亲。\n",
        encoding="utf-8",
    )
    (card_dir / "MainAgentWorkSpace" / "Worldbook" / "姜晚晴.md").write_text(
        "---\ntitle: 姜晚晴\nkeywords:\n- 姜晚晴\n- 晚晴\n---\n\n# 姜晚晴\n高三美术生。\n",
        encoding="utf-8",
    )
    (card_dir / "BackAgentWorkSpace" / "IDENTITY.md").write_text("# 导演\n幕后调度。\n", encoding="utf-8")
    (card_dir / "BackAgentWorkSpace" / "SOUL.md").write_text("# 结构\n克制留白。\n", encoding="utf-8")
    (card_dir / "BackAgentWorkSpace" / "AGENTS.md").write_text("# 规程\nPASS/VIBE/NUDGE/STATE_SHIFT。\n", encoding="utf-8")
    (card_dir / "BackAgentWorkSpace" / "HEARTBEAT.md").write_text("# 问候\n仅离线问候。\n", encoding="utf-8")
    (card_dir / "BackAgentWorkSpace" / "USER.md").write_text("# 偏好\n尚未确认。\n", encoding="utf-8")


def test_angle_bracket_user_placeholder_cleaning_and_validation(tmp_path: Path) -> None:
    """验证 <user> 与 {{user}} 占位符均能被 st_parser 识别替换，并被 tools.validate_draft_content 拦截。"""
    cleaned, was_cleaned, notes = clean_greeting_text(
        "<custom><user>走进房间，看见{{user}}的笔记。</custom>",
        wrapper_tags=["custom"],
        player_name="沈清河",
    )
    assert was_cleaned is True
    assert cleaned == "沈清河走进房间，看见沈清河的笔记。"
    assert any("沈清河" in n for n in notes)

    # 未传入 player_name 时，应检出 <user> 占位符并给出提醒
    cleaned_no_name, _, notes_no_name = clean_greeting_text(
        "<user>站在走廊尽头。",
        wrapper_tags=[],
    )
    assert "<user>" in cleaned_no_name
    assert any("<user>" in n for n in notes_no_name)

    # validate_draft_content 应拦截残留 <user> 的核心文件与 card.yaml greetings
    with pytest.raises(DraftValidationError):
        validate_draft_content("MainAgentWorkSpace/USER.md", "# 档案\n<user> 是大二学生。")

    bad_yaml = yaml.safe_dump(
        {
            "id": "BadCard",
            "name": "测试",
            "narrative": {"mode": "third_person_ensemble"},
            "player": {"id": "player", "name": "沈清河"},
            "cast": [{"id": "a", "name": "林韵", "role": "supporting"}],
            "greetings": [{"label": "开局1", "content": "<user> 推开门。"}],
        },
        allow_unicode=True,
    )
    with pytest.raises(DraftValidationError):
        validate_draft_content("card.yaml", bad_yaml)

    # parse_st_upload 传入 player_name 时自动替换全部开场白中的 <user>/{{user}}
    png_bytes = _build_minimal_st_png(_sample_st_card_payload())
    parsed = parse_st_upload(
        png_bytes,
        filename="测试群像卡.png",
        temp_dir=tmp_path,
        player_name="沈清河",
    )
    assert len(parsed.greetings) == 3
    for g in parsed.greetings:
        assert "<user>" not in g["cleaned_text"]
        assert "{{user}}" not in g["cleaned_text"]
        assert "沈清河" in g["cleaned_text"]


def test_architect_player_name_and_st_card_gallery_lifecycle(tmp_path: Path) -> None:
    """验证构建师导入自动归档画廊、player_name 持久化与修改、画廊查看/封面/下载/删除全流程。"""
    workspace = tmp_path / "MainWorkSpace"
    settings = Settings(workspace_dir=workspace, auth_token="test-tok", enable_scheduler=False)
    settings.ensure_workspace_layout()
    registry = LLMRegistry(fernet=settings.get_fernet())
    app = create_app(settings=settings, llm_registry=registry)
    headers = {"Authorization": "Bearer test-tok"}
    png_bytes = _build_minimal_st_png(_sample_st_card_payload())

    with TestClient(app) as client:
        # 1. 构建师导入 PNG 并预设 {{user}} 玩家姓名
        start_resp = client.post(
            "/api/v1/architect/session/start",
            headers=headers,
            data={"mode": "import_st", "player_name": "沈清河"},
            files={"file": ("测试群像卡.png", png_bytes, "image/png")},
        )
        assert start_resp.status_code == 200, start_resp.text
        sess = start_resp.json()["session"]
        assert sess["player_name"] == "沈清河"
        assert sess["gallery_item_id"] is not None
        gallery_id = sess["gallery_item_id"]
        assert all("沈清河" in g["cleaned_text"] for g in sess["greetings"])

        # 2. 在构建师会话中修改 {{user}} 玩家姓名并同步 card.yaml
        ref_q = f"?session_id={sess['id']}&revision={sess['revision']}"
        patch_resp = client.patch(
            f"/api/v1/architect/session{ref_q}",
            headers=headers,
            json={"player_name": "沈知行"},
        )
        assert patch_resp.status_code == 200, patch_resp.text
        sess2 = patch_resp.json()["session"]
        assert sess2["player_name"] == "沈知行"

        ref_q2 = f"?session_id={sess2['id']}&revision={sess2['revision']}"
        yaml_detail = client.get(f"/api/v1/architect/files/card.yaml{ref_q2}", headers=headers)
        assert yaml_detail.status_code == 200
        yaml_parsed = yaml.safe_load(yaml_detail.json()["draft_content"])
        assert yaml_parsed["player"]["name"] == "沈知行"

        # 3. 角色卡画廊应已自动归档该原卡，支持列表、详情、封面、字节级无损下载
        list_resp = client.get("/api/v1/gallery/cards", headers=headers)
        assert list_resp.status_code == 200
        list_data = list_resp.json()
        assert list_data["total"] == 1
        item = list_data["items"][0]
        assert item["id"] == gallery_id
        assert item["card_name"] == "测试群像卡"
        assert item["creator"] == "测试作者"
        assert item["greetings_count"] == 3
        assert item["worldbook_count"] == 1
        assert item["has_cover_image"] is True

        detail_resp = client.get(f"/api/v1/gallery/cards/{gallery_id}", headers=headers)
        assert detail_resp.status_code == 200
        assert len(detail_resp.json()["metadata"]["greetings_preview"]) == 3

        cover_resp = client.get(f"/api/v1/gallery/cards/{gallery_id}/cover", headers=headers)
        assert cover_resp.status_code == 200
        assert cover_resp.headers["content-type"].startswith("image/png")
        assert cover_resp.content == png_bytes

        dl_resp = client.get(f"/api/v1/gallery/cards/{gallery_id}/download", headers=headers)
        assert dl_resp.status_code == 200
        assert dl_resp.content == png_bytes
        assert "attachment" in dl_resp.headers.get("content-disposition", "")

        # 4. 重复上传同一文件触发 SHA-256 去重，不重复产生冗余记录
        dup_resp = client.post(
            "/api/v1/gallery/cards/upload",
            headers=headers,
            files={"file": ("测试群像卡.png", png_bytes, "image/png")},
        )
        assert dup_resp.status_code == 201
        assert dup_resp.json()["id"] == gallery_id
        assert client.get("/api/v1/gallery/cards", headers=headers).json()["total"] == 1

        # 5. 删除画廊条目应清理磁盘原文件与数据库记录
        del_resp = client.delete(f"/api/v1/gallery/cards/{gallery_id}", headers=headers)
        assert del_resp.status_code == 200
        assert del_resp.json()["deleted"] is True
        assert del_resp.json()["file_removed"] is True
        assert client.get("/api/v1/gallery/cards", headers=headers).json()["total"] == 0


def test_runtime_player_name_edit_and_first_chat_multi_greeting_switch(tmp_path: Path) -> None:
    """验证运行态修改 {{user}} 玩家姓名全联动，以及首聊前切换多开局、首聊后锁定 409。"""
    workspace = tmp_path / "MainWorkSpace"
    settings = Settings(workspace_dir=workspace, auth_token="card-tok", enable_scheduler=False)
    settings.ensure_workspace_layout()
    _seed_multi_greeting_card(workspace, "MultiCard")
    registry = LLMRegistry(fernet=settings.get_fernet())
    app = create_app(settings=settings, llm_registry=registry)
    headers = {"Authorization": "Bearer card-tok"}

    with TestClient(app) as client:
        # 1. 验证初始多开局元数据与首聊切换可用状态
        card_resp = client.get("/api/v1/cards/MultiCard", headers=headers)
        assert card_resp.status_code == 200
        card_data = card_resp.json()
        assert card_data["player_name"] == "沈清河"
        assert card_data["can_switch_greeting"] is True
        assert card_data["selected_greeting_index"] == 0
        assert len(card_data["greetings"]) == 2

        turns_before = client.get("/api/v1/cards/MultiCard/turns", headers=headers).json()
        assert len(turns_before) == 1
        assert "排骨汤" in turns_before[0]["assistant_content"][0]["text"]

        # 2. 首聊前切换到开局二（江边傍晚），同步更新 Turn #1 与 State/current.json
        sw_resp = client.post(
            "/api/v1/cards/MultiCard/greeting/select",
            headers=headers,
            json={"index": 1},
        )
        assert sw_resp.status_code == 200, sw_resp.text
        sw_data = sw_resp.json()
        assert sw_data["selected_greeting_index"] == 1
        assert "姜晚晴" in sw_data["turn"]["assistant_content"][0]["text"]

        state_resp = client.get("/api/v1/cards/MultiCard/state", headers=headers).json()
        assert state_resp["current"]["values"]["location"] == "滨江带·河畔公园·长椅"
        assert state_resp["current"]["values"]["present_characters"] == ["沈清河", "姜晚晴"]
        assert "沈清河：热豆浆" in state_resp["current"]["values"]["items"]

        # 越界索引返回 422
        oob_resp = client.post(
            "/api/v1/cards/MultiCard/greeting/select",
            headers=headers,
            json={"index": 9},
        )
        assert oob_resp.status_code == 422

        # 3. 运行态修改 {{user}} 玩家姓名为「沈暮云」→ 同步更新 card.yaml、USER.md、State 与前缀
        cfg_resp = client.patch(
            "/api/v1/cards/MultiCard/config",
            headers=headers,
            json={"player_name": "沈暮云"},
        )
        assert cfg_resp.status_code == 200, cfg_resp.text
        updated_card = cfg_resp.json()
        assert updated_card["player_name"] == "沈暮云"
        assert updated_card["role_contract"]["player"]["name"] == "沈暮云"
        assert "沈暮云" in (updated_card["frozen_system_prompt"] or "")

        user_md = (
            workspace / "CharacterCards" / "MultiCard" / "MainAgentWorkSpace" / "USER.md"
        ).read_text(encoding="utf-8")
        assert "- 姓名：沈暮云" in user_md

        state_after_rename = client.get("/api/v1/cards/MultiCard/state", headers=headers).json()
        assert state_after_rename["current"]["values"]["present_characters"] == ["沈暮云", "姜晚晴"]
        assert "沈暮云：热豆浆" in state_after_rename["current"]["values"]["items"]

        # 改名后仍可切回开局一（state_overrides 中的旧玩家名已自动同步为「沈暮云」）
        sw_back = client.post(
            "/api/v1/cards/MultiCard/greeting/select",
            headers=headers,
            json={"index": 0},
        )
        assert sw_back.status_code == 200, sw_back.text
        state_back = client.get("/api/v1/cards/MultiCard/state", headers=headers).json()
        assert state_back["current"]["values"]["present_characters"] == ["沈暮云", "林韵"]

        # 4. 模拟已发起首轮用户对话 → can_switch_greeting 变为 False 且切换接口返回 409
        rt = app.state.runtime
        import asyncio

        asyncio.run(
            rt.repo.create_turn(
                TurnRecord(
                    card_id="MultiCard",
                    turn_index=2,
                    origin="user",
                    user_content=[{"type": "text", "text": "早上好"}],
                    assistant_content=[{"type": "text", "text": "林韵把汤盛好。"}],
                    pre_turn_commit="abc",
                    post_back_commit="abc",
                    post_turn_commit="abc",
                    status="completed",
                )
            )
        )
        card_after_chat = client.get("/api/v1/cards/MultiCard", headers=headers).json()
        assert card_after_chat["can_switch_greeting"] is False

        locked_resp = client.post(
            "/api/v1/cards/MultiCard/greeting/select",
            headers=headers,
            json={"index": 1},
        )
        assert locked_resp.status_code == 409
