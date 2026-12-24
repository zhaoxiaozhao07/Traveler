"""FastAPI 守护进程全链路 REST API + WebSocket 端到端集成测试。"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
import yaml
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.config import Settings
from app.db.models import MediaAssetRecord, ScheduledJobRecord
from app.llm.providers.base import BaseDriver
from app.llm.registry import LLMRegistry, encrypt_api_key
from app.llm.types import (
    AssistantMessage,
    LLMContext,
    ModelConfig,
    ProviderConfig,
    StreamDoneEvent,
    StreamEvent,
    StreamOptions,
    StreamStartEvent,
    TextBlock,
    TextDeltaEvent,
    TextEndEvent,
    TextStartEvent,
    Usage,
)
from app.main import create_app
from tests.factories import ensure_role_identity, role_yaml


class _ScriptedFakeDriver(BaseDriver):
    """按调用场景返回可控结构化 JSON 或自然流式文本的测试驱动。"""

    api_type = "openai-completions"

    def __init__(self) -> None:
        self.call_count = 0

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        _ = client
        self.call_count += 1
        sys_prompt = context.system_prompt

        if "幕后全局导演" in sys_prompt:
            reply_text = json.dumps(
                {
                    "tier": "VIBE",
                    "note": "窗外飘着细雨，语气放轻，保留温柔的停顿。",
                    "state_changed": False,
                },
                ensure_ascii=False,
            )
        elif "离线记忆整理" in sys_prompt or "memory_md" in sys_prompt:
            reply_text = json.dumps(
                {
                    "memory_md": "# 核心长期记忆\n- 与用户在银钟塔下共度细雨午后。",
                    "user_md": "# 用户画像\n- 喜欢安静的雨天和探索旧建筑。",
                    "summary": "合并当日银钟塔对话记忆。",
                },
                ensure_ascii=False,
            )
        elif "压缩" in sys_prompt or "摘要" in sys_prompt:
            reply_text = "用户与角色在细雨中造访银钟塔，建立了更深的信任关系。"
        else:
            reply_text = f"（第 {self.call_count} 次回复）细雨落在银钟塔的石阶上，我轻轻为你撑开伞。"

        usage = Usage(input=80, output=30, total_tokens=110, cost=0.001)
        msg = AssistantMessage(
            content=[TextBlock(text=reply_text)],
            provider_id=provider.id,
            api_type=provider.api_type,
            model_name=model.model_name,
            usage=usage,
            stop_reason="stop",
        )
        yield StreamStartEvent()
        yield TextStartEvent(content_index=0)
        mid = max(1, len(reply_text) // 2)
        yield TextDeltaEvent(content_index=0, delta=reply_text[:mid])
        yield TextDeltaEvent(content_index=0, delta=reply_text[mid:])
        yield TextEndEvent(content_index=0)
        yield StreamDoneEvent(stop_reason="stop", message=msg, usage=usage)


def test_full_daemon_rest_and_websocket_e2e(tmp_path: Path) -> None:
    """端到端覆盖鉴权、Provider/Model/Slot CRUD、Rescan、VFS、对话、重生成、回退、压缩、做梦、Sync 与媒体。"""
    workspace = tmp_path / "MainWorkSpace"
    settings = Settings(
        workspace_dir=workspace,
        auth_token="secret-rp-token",
        enable_scheduler=False,
    )
    settings.ensure_workspace_layout()

    # 预置一个全局共享 Skill 与一张角色卡
    skill_dir = settings.global_skills_dir / "weather-check"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: weather-check\ndescription: 查询雨天氛围\n---\n\n# 天气技能\n按需使用。\n",
        encoding="utf-8",
    )

    card_dir = settings.cards_dir / "Card_001"
    (card_dir / "MainAgentWorkSpace" / "Worldbook").mkdir(parents=True)
    (card_dir / "MainAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
    (card_dir / "BackAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
    (card_dir / "card.yaml").write_text(role_yaml("艾琳", card_id="Card_001"), encoding="utf-8")
    ensure_role_identity(card_dir, "艾琳")
    (card_dir / "MainAgentWorkSpace" / "SOUL.md").write_text("温柔且敏锐的银钟塔守望者。", encoding="utf-8")
    (card_dir / "MainAgentWorkSpace" / "Worldbook" / "tower.md").write_text(
        "# 银钟塔\n雨夜里银钟塔会发出悠远的共鸣。",
        encoding="utf-8",
    )
    (card_dir / "MainAgentWorkSpace" / "Memories" / "daily" / "2026-12-17.md").write_text(
        "- 今天和用户在银钟塔下躲雨。\n",
        encoding="utf-8",
    )

    fake_driver = _ScriptedFakeDriver()
    registry = LLMRegistry(
        fernet=settings.get_fernet(),
        drivers={"openai-completions": fake_driver},
    )
    app = create_app(settings=settings, llm_registry=registry)
    headers = {"Authorization": "Bearer secret-rp-token"}

    with TestClient(app) as client:
        # 1. /health 免鉴权；受保护路由缺令牌返回 401
        assert client.get("/health").status_code == 200
        assert client.get("/api/v1/cards").status_code == 401
        assert client.get("/api/v1/cards", headers=headers).status_code == 200

        # 2. Provider / Model / ModelSlots 热更新 CRUD（密钥自动加密脱敏）
        p_resp = client.post(
            "/api/v1/providers",
            headers=headers,
            json={
                "id": "demo",
                "display_name": "Demo OpenAI",
                "api_type": "openai-completions",
                "base_url": "https://api.example.com/v1",
                "api_key": "sk-super-secret-plain-key",
            },
        )
        assert p_resp.status_code == 201
        p_data = p_resp.json()
        assert p_data["api_key_mode"] == "encrypted"
        assert "sk-super-secret-plain-key" not in json.dumps(p_data)

        m_resp = client.post(
            "/api/v1/models",
            headers=headers,
            json={
                "provider_id": "demo",
                "model_name": "gpt-rp",
                "context_window": 128000,
                "max_output_tokens": 4096,
            },
        )
        assert m_resp.status_code == 201
        assert m_resp.json()["id"] == "demo/gpt-rp"

        # 校验带斜杠的 model_id PATCH 路由正常工作
        mp_resp = client.patch(
            "/api/v1/models/demo/gpt-rp",
            headers=headers,
            json={"max_output_tokens": 8192},
        )
        assert mp_resp.status_code == 200
        assert mp_resp.json()["max_output_tokens"] == 8192

        slots_resp = client.put(
            "/api/v1/model-slots/__global__",
            headers=headers,
            json={
                "slots": [
                    {"slot_name": "main", "model_id": "demo/gpt-rp", "temperature": 0.8},
                    {"slot_name": "back", "model_id": "demo/gpt-rp", "temperature": 0.4},
                    {"slot_name": "memory", "model_id": "demo/gpt-rp", "temperature": 0.3},
                    {"slot_name": "compact", "model_id": "demo/gpt-rp", "temperature": 0.3},
                ]
            },
        )
        assert slots_resp.status_code == 200
        assert len(slots_resp.json()) == 4

        # 3. 角色卡 Rescan、配置修改与 VFS 文件操作（含越权拦截）
        rescan = client.post("/api/v1/cards/rescan", headers=headers)
        assert rescan.status_code == 200
        assert rescan.json()["count"] == 1

        cfg_patch = client.patch(
            "/api/v1/cards/Card_001/config",
            headers=headers,
            json={"compact_ratio": 0.85, "retain_director_notes": True, "use_pinned_system_prompts": False},
        )
        assert cfg_patch.status_code == 200
        assert cfg_patch.json()["compact_ratio"] == 0.85
        assert cfg_patch.json()["use_pinned_system_prompts"] is False

        cfg_patch_restore = client.patch(
            "/api/v1/cards/Card_001/config",
            headers=headers,
            json={"use_pinned_system_prompts": True},
        )
        assert cfg_patch_restore.status_code == 200
        assert cfg_patch_restore.json()["use_pinned_system_prompts"] is True

        assert client.get("/api/v1/cards/Card_001/files/.git/config", headers=headers).status_code == 403
        put_file = client.put(
            "/api/v1/cards/Card_001/files/MainAgentWorkSpace/USER.md",
            headers=headers,
            json={"content": "用户喜欢听钟声。"},
        )
        assert put_file.status_code == 200
        get_file = client.get(
            "/api/v1/cards/Card_001/files/MainAgentWorkSpace/USER.md",
            headers=headers,
        )
        assert get_file.status_code == 200
        assert get_file.json()["content"] == "用户喜欢听钟声。"

        # 4. WebSocket 实时事件 + 对话 2 轮 + 重生成 + 回退 + 离线 Sync 补拉
        with client.websocket_connect("/ws?token=secret-rp-token") as ws:
            ws.send_json({"type": "ping"})
            pong = ws.receive_json()
            assert pong["event_type"] == "pong"
            ws.send_json({"type": "presence", "card_id": "Card_001"})

            t1 = client.post(
                "/api/v1/cards/Card_001/turns",
                headers=headers,
                json={"content": "带我去银钟塔避雨吧", "force_director": True},
            )
            assert t1.status_code == 200
            t1_data = t1.json()
            assert t1_data["turn_index"] == 1
            assert t1_data["director_tier"] == "VIBE"
            assert t1_data["status"] == "completed"

            # 收取本轮 WS 推送直至见到 turn_completed 持久化同步事件
            received_types: list[str] = []
            ws_sync_epoch: str | None = None
            for _ in range(20):
                ev = ws.receive_json()
                received_types.append(ev["event_type"])
                if ev.get("kind") == "sync" and ev.get("event_type") == "turn_completed":
                    ws_sync_epoch = ev.get("epoch")
                    break
            assert "text_delta" in received_types
            assert "turn_completed" in received_types
            assert isinstance(ws_sync_epoch, str) and len(ws_sync_epoch) > 0

        t2 = client.post(
            "/api/v1/cards/Card_001/turns",
            headers=headers,
            json={"content": "听着雨声真舒服"},
        )
        assert t2.status_code == 200
        assert t2.json()["turn_index"] == 2

        # 重生成第 2 轮（main_only）
        regen = client.post(
            "/api/v1/cards/Card_001/turns/regenerate",
            headers=headers,
            json={"mode": "main_only"},
        )
        assert regen.status_code == 200
        assert regen.json()["turn_index"] == 2

        # 强制压缩与手动做梦
        compact_resp = client.post("/api/v1/cards/Card_001/compact?force=true", headers=headers)
        assert compact_resp.status_code == 200
        assert compact_resp.json()["compacted"] is True

        dream_resp = client.post("/api/v1/cards/Card_001/dream", headers=headers)
        assert dream_resp.status_code == 200
        assert dream_resp.json()["status"] == "completed"

        # 回退至第 1 轮
        rewind_resp = client.post(
            "/api/v1/cards/Card_001/rewind",
            headers=headers,
            json={"target_turn_index": 1},
        )
        assert rewind_resp.status_code == 200
        turns_after = client.get("/api/v1/cards/Card_001/turns", headers=headers).json()
        assert [t["turn_index"] for t in turns_after] == [1]

        # 5. Skills / MCP / Sync / Media 上传下载
        skills = client.get("/api/v1/skills", headers=headers).json()
        assert any(s["name"] == "weather-check" for s in skills)

        assert client.get("/api/v1/mcp/servers", headers=headers).status_code == 200
        assert client.post("/api/v1/mcp/reload", headers=headers).status_code == 200

        sync_resp = client.get("/api/v1/sync?after_seq=0&limit=200", headers=headers).json()
        sync_types = [e["event_type"] for e in sync_resp["events"]]
        assert "turn_completed" in sync_types
        assert "rewound" in sync_types
        assert sync_resp["head_seq"] >= len(sync_resp["events"])
        assert sync_resp["epoch"] == ws_sync_epoch

        card_detail = client.get("/api/v1/cards/Card_001", headers=headers).json()
        assert "ui_unread_proactive_count" in card_detail
        assert "last_dream_at" in card_detail
        assert card_detail["effective_compact_ratio"] == 0.85

        upload_resp = client.post(
            "/api/v1/media/upload",
            headers=headers,
            data={"card_id": "Card_001"},
            files={"file": ("sample.png", b"\x89PNG\r\n\x1a\nDEMO", "image/png")},
        )
        assert upload_resp.status_code == 201
        media_id = upload_resp.json()["id"]
        download_resp = client.get(f"/api/v1/media/{media_id}", headers=headers)
        assert download_resp.status_code == 200
        assert download_resp.content == b"\x89PNG\r\n\x1a\nDEMO"


def test_rest_security_contracts_delete_conflict_read_and_pagination(tmp_path: Path) -> None:
    """全面覆盖 P0/P1 安全加固、删除冲突 409/force、红点分离、嵌套合并、媒体上传校验、WS 1008 与分页。"""
    workspace = tmp_path / "MainWorkSpace"
    settings = Settings(
        workspace_dir=workspace,
        auth_token="sec-token-123",
        enable_scheduler=False,
    )
    settings.ensure_workspace_layout()

    for cid, name, extra_yaml in (
        (
            "Card_Alpha",
            "阿尔法",
            "dream_config:\n  enabled: true\n  cron_expr: '20 3 * * *'\n",
        ),
        ("Card_Beta", "贝塔", ""),
    ):
        cdir = settings.cards_dir / cid
        (cdir / "MainAgentWorkSpace" / "Worldbook").mkdir(parents=True)
        (cdir / "card.yaml").write_text(
            role_yaml(name, card_id=cid, extra=yaml.safe_load(extra_yaml) if extra_yaml else None),
            encoding="utf-8",
        )
        ensure_role_identity(cdir, name)
        (cdir / "MainAgentWorkSpace" / "SOUL.md").write_text("初始灵魂设定。", encoding="utf-8")

    fake_driver = _ScriptedFakeDriver()
    registry = LLMRegistry(
        fernet=settings.get_fernet(),
        drivers={"openai-completions": fake_driver},
    )
    app = create_app(settings=settings, llm_registry=registry)
    headers = {"Authorization": "Bearer sec-token-123"}

    with TestClient(app) as client:
        assert client.post("/api/v1/cards/rescan", headers=headers).status_code == 200

        # 1. GET /api/v1/skills 路径穿越与不存在卡片防护
        assert client.get("/api/v1/skills?card_id=../escape", headers=headers).status_code == 400
        assert client.get("/api/v1/skills?card_id=NoSuchCard", headers=headers).status_code == 404
        assert client.get("/api/v1/skills?card_id=Card_Alpha", headers=headers).status_code == 200

        # 2. Provider 安全校验：禁止 plain:、拦截非法 enc: 与毒 extra_headers，支持合法 enc:/env:
        assert (
            client.post(
                "/api/v1/providers",
                headers=headers,
                json={
                    "id": "p_plain",
                    "display_name": "PlainBad",
                    "api_type": "openai-completions",
                    "base_url": "https://api.example.com/v1",
                    "api_key": "plain:secret-should-fail",
                },
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/v1/providers",
                headers=headers,
                json={
                    "id": "p_bad_enc",
                    "display_name": "EncBad",
                    "api_type": "openai-completions",
                    "base_url": "https://api.example.com/v1",
                    "api_key": "enc:not-a-valid-fernet-token",
                },
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/v1/providers",
                headers=headers,
                json={
                    "id": "p_bad_headers",
                    "display_name": "HeadersBad",
                    "api_type": "openai-completions",
                    "base_url": "https://api.example.com/v1",
                    "api_key": "sk-good-raw",
                    "extra_headers": {"X-Count": 12345},
                },
            ).status_code
            == 422
        )

        valid_enc = f"enc:{encrypt_api_key('sk-pre-encrypted', settings.get_fernet())}"
        assert (
            client.post(
                "/api/v1/providers",
                headers=headers,
                json={
                    "id": "p_active",
                    "display_name": "ActiveVendor",
                    "api_type": "openai-completions",
                    "base_url": "https://api.example.com/v1",
                    "api_key": valid_enc,
                    "extra_headers": {"X-Custom": "ok", "X-Remove": None},
                },
            ).status_code
            == 201
        )
        assert (
            client.post(
                "/api/v1/providers",
                headers=headers,
                json={
                    "id": "p_disabled",
                    "display_name": "DisabledVendor",
                    "api_type": "openai-completions",
                    "base_url": "https://disabled.example.com/v1",
                    "api_key": "env:DEMO_API_KEY",
                    "enabled": False,
                },
            ).status_code
            == 201
        )
        # PATCH 禁止传入 plain:
        assert (
            client.patch(
                "/api/v1/providers/p_active",
                headers=headers,
                json={"api_key": "plain:oops"},
            ).status_code
            == 400
        )

        # 3. Model 与 Slot 校验：scope 存在性、禁用供应商拒绝、单事务替换
        assert (
            client.post(
                "/api/v1/models",
                headers=headers,
                json={"provider_id": "p_active", "model_name": "m-act", "context_window": 32000},
            ).status_code
            == 201
        )
        assert (
            client.post(
                "/api/v1/models",
                headers=headers,
                json={"provider_id": "p_disabled", "model_name": "m-dis", "context_window": 32000},
            ).status_code
            == 201
        )
        assert (
            client.put(
                "/api/v1/model-slots/NonExistCard",
                headers=headers,
                json={"slots": [{"slot_name": "main", "model_id": "p_active/m-act"}]},
            ).status_code
            == 404
        )
        assert (
            client.put(
                "/api/v1/model-slots/__global__",
                headers=headers,
                json={"slots": [{"slot_name": "main", "model_id": "p_disabled/m-dis"}]},
            ).status_code
            == 400
        )
        assert (
            client.put(
                "/api/v1/model-slots/__global__",
                headers=headers,
                json={
                    "slots": [
                        {"slot_name": "main", "model_id": "p_active/m-act"},
                        {"slot_name": "back", "model_id": "p_active/m-act"},
                    ]
                },
            ).status_code
            == 200
        )

        # 4. DELETE model/provider：被引用时返回 409 与 conflicting_slots，force=true 强制清理
        del_m_conflict = client.delete("/api/v1/models/p_active/m-act", headers=headers)
        assert del_m_conflict.status_code == 409
        m_detail = del_m_conflict.json()["detail"]
        assert len(m_detail["conflicting_slots"]) == 2

        del_p_conflict = client.delete("/api/v1/providers/p_active", headers=headers)
        assert del_p_conflict.status_code == 409
        assert len(del_p_conflict.json()["detail"]["conflicting_slots"]) == 2

        # 再建一个临时模型测试 force=true 强制删除模型，随后测试 force=true 强制删除供应商
        assert (
            client.post(
                "/api/v1/models",
                headers=headers,
                json={"provider_id": "p_active", "model_name": "m-temp", "context_window": 16000},
            ).status_code
            == 201
        )
        assert (
            client.put(
                "/api/v1/model-slots/Card_Alpha",
                headers=headers,
                json={"slots": [{"slot_name": "memory", "model_id": "p_active/m-temp"}]},
            ).status_code
            == 200
        )
        del_m_force = client.delete("/api/v1/models/p_active/m-temp?force=true", headers=headers)
        assert del_m_force.status_code == 200
        assert del_m_force.json()["deleted"] is True
        assert client.get("/api/v1/model-slots/Card_Alpha", headers=headers).json() == []

        # 5. 红点与熔断分离：POST /api/v1/cards/{id}/read
        rt = app.state.runtime
        assert client.portal is not None
        client.portal.call(rt.repo.increment_unread_proactive, "Card_Alpha")
        client.portal.call(rt.repo.increment_unread_proactive, "Card_Alpha")

        before_read = client.get("/api/v1/cards/Card_Alpha", headers=headers).json()
        assert before_read["unread_proactive_count"] == 2
        assert before_read["ui_unread_proactive_count"] == 2

        read_resp = client.post("/api/v1/cards/Card_Alpha/read", headers=headers)
        assert read_resp.status_code == 200
        read_data = read_resp.json()
        assert read_data["ui_unread_proactive_count"] == 0
        assert read_data["unread_proactive_count"] == 2
        assert read_data["changed"] is True

        # 校验同步事件广播了 card_updated(reason="read")
        sync_after_read = client.get("/api/v1/sync?after_seq=0&limit=50", headers=headers).json()
        read_events = [
            e
            for e in sync_after_read["events"]
            if e["event_type"] == "card_updated" and e["payload"].get("reason") == "read"
        ]
        assert len(read_events) == 1
        assert read_events[0]["payload"]["ui_unread_proactive_count"] == 0

        # 再次调用 /read 幂等且不重复发事件
        read_again = client.post("/api/v1/cards/Card_Alpha/read", headers=headers)
        assert read_again.status_code == 200
        assert read_again.json()["changed"] is False

        # 6. PATCH /cards/{id}/config：嵌套局部合并、正则严格校验、next_back_threshold 重算、compact_ratio=null 继承与心跳重排
        # 仅修改 dream_config.enabled=false，应保留原有的 cron_expr ('20 3 * * *')
        p_dream = client.patch(
            "/api/v1/cards/Card_Alpha/config",
            headers=headers,
            json={"dream_config": {"enabled": False}},
        )
        assert p_dream.status_code == 200
        assert p_dream.json()["dream_config"] == {"enabled": False, "cron_expr": "20 3 * * *"}

        # 非法正则、超长正则、ReDoS 正则均拦截返回 422
        assert (
            client.patch(
                "/api/v1/cards/Card_Alpha/config",
                headers=headers,
                json={"trigger_config": {"regexes": ["[unclosed"]}},
            ).status_code
            == 422
        )
        assert (
            client.patch(
                "/api/v1/cards/Card_Alpha/config",
                headers=headers,
                json={"trigger_config": {"regexes": ["a" * 257]}},
            ).status_code
            == 422
        )
        assert (
            client.patch(
                "/api/v1/cards/Card_Alpha/config",
                headers=headers,
                json={"trigger_config": {"regexes": ["(a+)+$"]}},
            ).status_code
            == 422
        )

        # 合法更新 trigger_config 局部字段 -> 同步重算 next_back_threshold
        p_trig = client.patch(
            "/api/v1/cards/Card_Alpha/config",
            headers=headers,
            json={"trigger_config": {"mode": "fixed", "min_turns": 7, "max_turns": 7, "regexes": ["雨夜"]}},
        )
        assert p_trig.status_code == 200
        assert p_trig.json()["next_back_threshold"] == 7

        # heartbeat_config 局部更新：用户从未发起过对话时，即使 enabled=True 也不应激活主动消息排期
        p_hb_unused = client.patch(
            "/api/v1/cards/Card_Alpha/config",
            headers=headers,
            json={"heartbeat_config": {"enabled": True, "min_idle_min": 120, "max_idle_min": 120}},
        )
        assert p_hb_unused.status_code == 200
        assert p_hb_unused.json()["heartbeat_config"]["enabled"] is True
        assert (
            client.get(
                "/api/v1/jobs?card_id=Card_Alpha&job_type=heartbeat&status=pending",
                headers=headers,
            ).json()
            == []
        )

        # 用户首次发起对话（记录用户活跃）后，再验证 reset_existing=True 按新空闲区间重建 pending heartbeat 任务
        client.portal.call(rt.repo.record_user_activity, "Card_Alpha")
        p_hb1 = client.patch(
            "/api/v1/cards/Card_Alpha/config",
            headers=headers,
            json={"heartbeat_config": {"enabled": True, "min_idle_min": 120, "max_idle_min": 120}},
        )
        assert p_hb1.status_code == 200
        hb_jobs_1 = client.get(
            "/api/v1/jobs?card_id=Card_Alpha&job_type=heartbeat&status=pending",
            headers=headers,
        ).json()
        assert len(hb_jobs_1) == 1
        first_hb_id = hb_jobs_1[0]["id"]
        first_run_at = hb_jobs_1[0]["run_at"]

        p_hb2 = client.patch(
            "/api/v1/cards/Card_Alpha/config",
            headers=headers,
            json={"heartbeat_config": {"min_idle_min": 1, "max_idle_min": 1}},
        )
        assert p_hb2.status_code == 200
        assert p_hb2.json()["heartbeat_config"]["enabled"] is True
        hb_jobs_2 = client.get(
            "/api/v1/jobs?card_id=Card_Alpha&job_type=heartbeat&status=pending",
            headers=headers,
        ).json()
        assert len(hb_jobs_2) == 1
        assert hb_jobs_2[0]["id"] != first_hb_id
        assert hb_jobs_2[0]["run_at"] < first_run_at

        # 模型注册默认思考档位为 high，且支持手动输入自定义思考档位
        m_default_resp = client.post(
            "/api/v1/models",
            headers=headers,
            json={"provider_id": "p_active", "model_name": "m-default-high", "context_window": 1000000, "max_output_tokens": 128000},
        )
        assert m_default_resp.status_code == 201
        assert m_default_resp.json()["default_thinking_level"] == "high"
        m_custom_resp = client.patch(
            "/api/v1/models/p_active/m-default-high",
            headers=headers,
            json={"default_thinking_level": "ultra-custom"},
        )
        assert m_custom_resp.status_code == 200
        assert m_custom_resp.json()["default_thinking_level"] == "ultra-custom"

        # compact_ratio 单卡自定义 -> 再显式传 null 恢复继承全局默认（0.82）
        assert (
            client.patch(
                "/api/v1/settings/runtime",
                headers=headers,
                json={"default_compact_ratio": 0.82},
            ).status_code
            == 200
        )
        p_ratio_custom = client.patch(
            "/api/v1/cards/Card_Alpha/config",
            headers=headers,
            json={"compact_ratio": 0.75},
        )
        assert p_ratio_custom.status_code == 200
        assert p_ratio_custom.json()["compact_ratio"] == 0.75
        assert p_ratio_custom.json()["effective_compact_ratio"] == 0.75

        p_ratio_reset = client.patch(
            "/api/v1/cards/Card_Alpha/config",
            headers=headers,
            json={"compact_ratio": None},
        )
        assert p_ratio_reset.status_code == 200
        assert p_ratio_reset.json()["compact_ratio"] is None
        assert p_ratio_reset.json()["effective_compact_ratio"] == 0.82

        # 7. VFS 目录/文件错位映射为 400 + PUT 文件立即刷新 frozen_system_prompt
        assert (
            client.get(
                "/api/v1/cards/Card_Alpha/files?path=MainAgentWorkSpace/SOUL.md",
                headers=headers,
            ).status_code
            == 400
        )
        assert (
            client.get(
                "/api/v1/cards/Card_Alpha/files/MainAgentWorkSpace",
                headers=headers,
            ).status_code
            == 400
        )
        before_ver = client.get("/api/v1/cards/Card_Alpha", headers=headers).json()["frozen_prompt_version"]
        put_soul = client.put(
            "/api/v1/cards/Card_Alpha/files/MainAgentWorkSpace/SOUL.md",
            headers=headers,
            json={"content": "全新编辑的银钟塔守望者灵魂。"},
        )
        assert put_soul.status_code == 200
        after_soul = client.get("/api/v1/cards/Card_Alpha", headers=headers).json()
        assert after_soul["prefix_dirty"] is False
        assert after_soul["frozen_prompt_version"] > before_ver
        assert "全新编辑的银钟塔守望者灵魂" in (after_soul["frozen_system_prompt"] or "")

        # 8. 媒体上传安全校验（MIME/魔数/体积 413/turn_id 归属）与 GET /media 分页及 source 过滤
        t_beta = client.post(
            "/api/v1/cards/Card_Beta/turns",
            headers=headers,
            json={"content": "你好贝塔"},
        )
        assert t_beta.status_code == 200
        beta_turn_id = t_beta.json()["id"]

        # 非图片 MIME 与伪造魔数均返回 400
        assert (
            client.post(
                "/api/v1/media/upload",
                headers=headers,
                data={"card_id": "Card_Alpha"},
                files={"file": ("note.txt", b"hello plain text", "text/plain")},
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/v1/media/upload",
                headers=headers,
                data={"card_id": "Card_Alpha"},
                files={"file": ("fake.png", b"NOT_A_REAL_PNG_HEADER", "image/png")},
            ).status_code
            == 400
        )
        # 超过 20MB 返回 413
        oversized = b"\x89PNG\r\n\x1a\n" + (b"\x00" * (20 * 1024 * 1024 + 16))
        assert (
            client.post(
                "/api/v1/media/upload",
                headers=headers,
                data={"card_id": "Card_Alpha"},
                files={"file": ("huge.png", oversized, "image/png")},
            ).status_code
            == 413
        )
        # turn_id 不存在返回 404，跨卡 turn_id 返回 400
        assert (
            client.post(
                "/api/v1/media/upload",
                headers=headers,
                data={"card_id": "Card_Alpha", "turn_id": "missing-turn-id"},
                files={"file": ("ok.png", b"\x89PNG\r\n\x1a\nOK", "image/png")},
            ).status_code
            == 404
        )
        assert (
            client.post(
                "/api/v1/media/upload",
                headers=headers,
                data={"card_id": "Card_Alpha", "turn_id": beta_turn_id},
                files={"file": ("ok.png", b"\x89PNG\r\n\x1a\nOK", "image/png")},
            ).status_code
            == 400
        )
        # 合法上传两张图片并写入一条 generated 媒体，测试 source 与分页
        assert (
            client.post(
                "/api/v1/media/upload",
                headers=headers,
                data={"card_id": "Card_Beta", "turn_id": beta_turn_id},
                files={"file": ("u1.jpg", b"\xff\xd8\xff\xe0JFIF", "image/jpeg")},
            ).status_code
            == 201
        )
        assert (
            client.post(
                "/api/v1/media/upload",
                headers=headers,
                data={"card_id": "Card_Beta"},
                files={"file": ("u2.webp", b"RIFF\x10\x00\x00\x00WEBPVP8 ", "image/webp")},
            ).status_code
            == 201
        )
        client.portal.call(
            rt.repo.create_media_asset,
            MediaAssetRecord(
                id="gen-media-1",
                card_id="Card_Beta",
                mime_type="image/png",
                rel_path="Card_Beta/202612/gen-media-1.png",
                prompt_used="雨夜的灯塔",
                status="ready",
            ),
        )

        page1 = client.get("/api/v1/media?card_id=Card_Beta&limit=2&offset=0", headers=headers).json()
        assert page1["total"] == 3
        assert len(page1["items"]) == 2
        assert page1["has_more"] is True
        page2 = client.get("/api/v1/media?card_id=Card_Beta&limit=2&offset=2", headers=headers).json()
        assert len(page2["items"]) == 1
        assert page2["has_more"] is False

        gen_only = client.get("/api/v1/media?card_id=Card_Beta&source=generated", headers=headers).json()
        assert gen_only["total"] == 1
        assert gen_only["items"][0]["id"] == "gen-media-1"
        up_only = client.get("/api/v1/media?card_id=Card_Beta&source=uploaded", headers=headers).json()
        assert up_only["total"] == 2

        # 9. GET /api/v1/jobs 分页参数生效
        for i in range(3):
            client.portal.call(
                rt.repo.create_job,
                ScheduledJobRecord(card_id="Card_Beta", job_type="compact", run_at=100 + i, status="pending"),
            )
        jobs_p1 = client.get("/api/v1/jobs?card_id=Card_Beta&job_type=compact&limit=2&offset=0", headers=headers).json()
        jobs_p2 = client.get("/api/v1/jobs?card_id=Card_Beta&job_type=compact&limit=2&offset=2", headers=headers).json()
        assert len(jobs_p1) == 2
        assert len(jobs_p2) == 1

        # 10. WS 鉴权失败必须先 accept 再以标准 1008 关闭
        with pytest.raises(WebSocketDisconnect) as exc_info:
            with client.websocket_connect("/ws?token=wrong-token") as ws_bad:
                ws_bad.receive_json()
        assert exc_info.value.code == 1008

        # 11. 强制删除供应商（一并解除剩余全局槽位）
        del_p_force = client.delete("/api/v1/providers/p_active?force=true", headers=headers)
        assert del_p_force.status_code == 200
        assert del_p_force.json()["deleted"] is True
        assert client.get("/api/v1/model-slots/__global__", headers=headers).json() == []

        # 11b. PATCH /api/v1/cards/{card_id}/config 更新 player_brief 仅写 card.yaml 不清空 frozen_system_prompt
        before_brief_card = client.get("/api/v1/cards/Card_Beta", headers=headers).json()
        brief_resp = client.patch(
            "/api/v1/cards/Card_Beta/config",
            headers=headers,
            json={"player_brief": "### 你的来历\n这是仅给玩家与导演看的背景简报。"},
        )
        assert brief_resp.status_code == 200, brief_resp.text
        brief_data = brief_resp.json()
        assert brief_data["player_brief"] == "### 你的来历\n这是仅给玩家与导演看的背景简报。"
        assert brief_data["frozen_prompt_version"] == before_brief_card["frozen_prompt_version"]
        assert client.get("/api/v1/cards/Card_Beta", headers=headers).json()["player_brief"] == brief_data["player_brief"]

        # 12. DELETE /api/v1/cards/{card_id} 彻底清理 DB、磁盘工作区、媒体目录与 FTS5，且保护全局共享 Skills
        shared_skill_file = settings.global_skills_dir / "keep_me" / "SKILL.md"
        shared_skill_file.parent.mkdir(parents=True, exist_ok=True)
        shared_skill_file.write_text("---\nname: keep_me\ndescription: test\n---\n", encoding="utf-8")

        del_card_resp = client.delete("/api/v1/cards/Card_Beta", headers=headers)
        assert del_card_resp.status_code == 200, del_card_resp.text
        del_card_data = del_card_resp.json()
        assert del_card_data["deleted"] is True
        assert del_card_data["db_deleted"] is True
        assert del_card_data["disk_removed"] is True
        assert not (settings.cards_dir / "Card_Beta").exists()
        assert not (settings.media_dir / "Card_Beta").exists()
        assert shared_skill_file.exists()
        assert client.get("/api/v1/cards/Card_Beta", headers=headers).status_code == 404
        assert client.delete("/api/v1/cards/Card_Beta", headers=headers).status_code == 404

        sync_after_delete = client.get("/api/v1/sync?after_seq=0&limit=200", headers=headers).json()
        deleted_events = [
            ev
            for ev in sync_after_delete["events"]
            if ev["event_type"] == "card_updated"
            and ev["payload"].get("reason") == "deleted"
            and ev["payload"].get("card_id") == "Card_Beta"
        ]
        assert len(deleted_events) >= 1

