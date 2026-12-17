"""FastAPI 守护进程全链路 REST API + WebSocket 端到端集成测试。"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
from fastapi.testclient import TestClient

from app.config import Settings
from app.llm.providers.base import BaseDriver
from app.llm.registry import LLMRegistry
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
    (card_dir / "card.yaml").write_text("id: Card_001\nname: 艾琳\n", encoding="utf-8")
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
            json={"compact_ratio": 0.85, "retain_director_notes": True},
        )
        assert cfg_patch.status_code == 200
        assert cfg_patch.json()["compact_ratio"] == 0.85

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
            for _ in range(20):
                ev = ws.receive_json()
                received_types.append(ev["event_type"])
                if ev.get("kind") == "sync" and ev.get("event_type") == "turn_completed":
                    break
            assert "text_delta" in received_types
            assert "turn_completed" in received_types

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
