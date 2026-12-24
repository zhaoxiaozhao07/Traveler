"""全量扩展功能端到端集成测试：对话编辑/搜索/导出、媒体/技能/文件删除、Git历史、状态手动修正、任务管理、用量统计及单卡/全量备份迁移。"""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient

from app.config import Settings
from app.db.models import ScheduledJobRecord, TurnRecord
from app.main import create_app
from tests.factories import ensure_role_identity, role_yaml


def _prepare_card(settings: Settings, card_id: str, name: str) -> Path:
    card_dir = settings.cards_dir / card_id
    (card_dir / "MainAgentWorkSpace" / "Worldbook").mkdir(parents=True, exist_ok=True)
    (card_dir / "MainAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True, exist_ok=True)
    (card_dir / "BackAgentWorkSpace" / "Worldbook").mkdir(parents=True, exist_ok=True)
    (card_dir / "BackAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True, exist_ok=True)
    (card_dir / "State").mkdir(parents=True, exist_ok=True)
    (card_dir / "card.yaml").write_text(role_yaml(name, card_id=card_id), encoding="utf-8")
    ensure_role_identity(card_dir, name)
    (card_dir / "MainAgentWorkSpace" / "SOUL.md").write_text(f"{name} 的人设核心。", encoding="utf-8")
    (card_dir / "MainAgentWorkSpace" / "Worldbook" / "lore.md").write_text(
        "# 银钟塔\n雨夜响起钟声。", encoding="utf-8"
    )
    (card_dir / "BackAgentWorkSpace" / "Worldbook" / "secret.md").write_text(
        "# 机密设定\n不可剧透的幕后设定。", encoding="utf-8"
    )
    schema = {
        "version": 1,
        "groups": [{"id": "core", "label": "核心"}],
        "fields": [
            {
                "key": "affection",
                "label": "好感度",
                "type": "gauge",
                "group": "core",
                "default": 20,
                "min": 0,
                "max": 100,
                "pinned": True,
                "hidden": False,
                "visible_to_main": True,
            },
            {
                "key": "secret_trust",
                "label": "隐藏心防",
                "type": "number",
                "group": "core",
                "default": 50,
                "min": 0,
                "max": 100,
                "pinned": False,
                "hidden": True,
                "visible_to_main": False,
            },
            {
                "key": "mood",
                "label": "心情",
                "type": "text",
                "group": "core",
                "default": "平静",
                "pinned": True,
                "hidden": False,
                "visible_to_main": True,
            },
        ],
    }
    (card_dir / "State" / "schema.json").write_text(
        json.dumps(schema, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return card_dir


def test_expanded_apis_and_cross_instance_full_backup_restore(tmp_path: Path) -> None:
    """全面验证所有新增接口以及跨实例不同主密钥的全量导入导出闭环。"""
    ws_src = tmp_path / "ws_src"
    settings_src = Settings(
        workspace_dir=ws_src,
        auth_token="tok-src",
        secret_key="source-instance-master-secret-key",
        enable_scheduler=False,
    )
    settings_src.ensure_workspace_layout()

    # 预置全局 Skill 与附属脚本
    g_skill = settings_src.global_skills_dir / "rain-helper"
    (g_skill / "references").mkdir(parents=True)
    (g_skill / "SKILL.md").write_text(
        "---\nname: rain-helper\ndescription: 雨天辅助技能\n---\n\n# 雨天辅助\n内容说明。\n",
        encoding="utf-8",
    )
    (g_skill / "references" / "guide.txt").write_text("参考指南文本", encoding="utf-8")

    _prepare_card(settings_src, "Card_Luna", "露娜")
    headers = {"Authorization": "Bearer tok-src"}

    app_src = create_app(settings=settings_src)
    with TestClient(app_src) as client:
        rt = app_src.state.runtime

        # 1. 配置供应商、模型、全局与单卡槽位、置顶提示词、运行策略、MCP
        assert (
            client.post(
                "/api/v1/providers",
                headers=headers,
                json={
                    "id": "p_openai",
                    "display_name": "测试OpenAI",
                    "api_type": "openai-completions",
                    "base_url": "https://api.example.com/v1",
                    "api_key": "sk-cross-machine-secret-999",
                },
            ).status_code
            == 201
        )
        assert (
            client.post(
                "/api/v1/models",
                headers=headers,
                json={
                    "id": "p_openai/gpt-test",
                    "provider_id": "p_openai",
                    "model_name": "gpt-test",
                    "context_window": 128000,
                    "max_output_tokens": 8192,
                    "supports_vision": True,
                    "supports_reasoning": True,
                    "input_price_per_m": 1.5,
                    "output_price_per_m": 6.0,
                },
            ).status_code
            == 201
        )
        assert (
            client.put(
                "/api/v1/model-slots/__global__",
                headers=headers,
                json={
                    "slots": [
                        {"slot_name": "main", "model_id": "p_openai/gpt-test", "temperature": 0.7}
                    ]
                },
            ).status_code
            == 200
        )
        assert (
            client.patch(
                "/api/v1/settings/agent-prompts",
                headers=headers,
                json={"prompts": {"main": "请始终使用细腻中文叙事。"}},
            ).status_code
            == 200
        )
        assert (
            client.patch(
                "/api/v1/settings/runtime",
                headers=headers,
                json={"default_compact_ratio": 0.82},
            ).status_code
            == 200
        )
        assert (
            client.put(
                "/api/v1/mcp/servers/demo-mcp",
                headers=headers,
                json={
                    "transport": "streamable_http",
                    "url": "http://127.0.0.1:9999/mcp",
                    "enabled": False,
                    "expose_to": ["main"],
                },
            ).status_code
            == 200
        )

        # 2. 写入两轮测试对话，并测试直接编辑 AI 回复、搜索、导出、用量统计
        head_sha = client.portal.call(rt.orchestrator.get_git_tracker("Card_Luna").head_commit)
        t1 = client.portal.call(
            rt.repo.create_turn,
            TurnRecord(
                id="turn-1",
                card_id="Card_Luna",
                turn_index=1,
                origin="user",
                user_content=[{"type": "text", "text": "今晚银钟塔会下雨吗？"}],
                assistant_content=[
                    {"type": "thinking", "thinking": "回想钟塔天气设定"},
                    {"type": "text", "text": "旧版本回复：可能会下小雨。"},
                ],
                pre_turn_commit=head_sha,
                post_back_commit=head_sha,
                post_turn_commit=head_sha,
                status="completed",
                model_used_main="p_openai/gpt-test",
                usage={"input": 1000, "output": 200, "cache_read": 500, "total_tokens": 1700, "cost": 0.012},
            ),
        )
        edit_resp = client.patch(
            f"/api/v1/cards/Card_Luna/turns/{t1.id}",
            headers=headers,
            json={"text": "新版本回复：银钟塔的石阶已经开始湿润了。"},
        )
        assert edit_resp.status_code == 200, edit_resp.text
        edited_blocks = edit_resp.json()["assistant_content"]
        assert any(b.get("type") == "thinking" for b in edited_blocks)
        assert any(
            b.get("type") == "text" and "石阶已经开始湿润" in b.get("text", "")
            for b in edited_blocks
        )

        search_resp = client.get("/api/v1/cards/Card_Luna/turns/search?q=石阶", headers=headers)
        assert search_resp.status_code == 200
        assert search_resp.json()["total"] == 1
        assert search_resp.json()["items"][0]["turn_index"] == 1

        md_resp = client.get(
            "/api/v1/cards/Card_Luna/turns/export?format=markdown&include_thinking=true",
            headers=headers,
        )
        assert md_resp.status_code == 200
        assert "石阶已经开始湿润" in md_resp.text
        assert "思考过程" in md_resp.text

        json_resp = client.get(
            "/api/v1/cards/Card_Luna/turns/export?format=json",
            headers=headers,
        )
        assert json_resp.status_code == 200
        assert json_resp.json()["turns_count"] == 1

        stats_resp = client.get("/api/v1/stats/usage?days=30", headers=headers)
        assert stats_resp.status_code == 200
        stats = stats_resp.json()
        assert stats["summary"]["total_turns"] == 1
        assert stats["summary"]["total_tokens"] == 1700
        assert stats["summary"]["cache_read_tokens"] == 500
        assert len(stats["by_card"]) == 1
        assert len(stats["by_model"]) == 1

        # 3. 测试上传头像并更新单卡信息 + 媒体删除同步清头像
        up_resp = client.post(
            "/api/v1/media/upload",
            headers=headers,
            data={"card_id": "Card_Luna"},
            files={"file": ("avatar.png", b"\x89PNG\r\n\x1a\nAVATAR", "image/png")},
        )
        assert up_resp.status_code == 201
        avatar_id = up_resp.json()["id"]
        assert (
            client.patch(
                "/api/v1/cards/Card_Luna/config",
                headers=headers,
                json={"name": "露娜·改", "avatar_media_id": avatar_id},
            ).status_code
            == 200
        )

        # 上传另一张临时图片并删除
        up_del = client.post(
            "/api/v1/media/upload",
            headers=headers,
            data={"card_id": "Card_Luna"},
            files={"file": ("tmp.png", b"\x89PNG\r\n\x1a\nTMP", "image/png")},
        ).json()
        del_m = client.delete(f"/api/v1/media/{up_del['id']}", headers=headers)
        assert del_m.status_code == 200
        assert del_m.json()["deleted"] is True
        assert del_m.json()["file_removed"] is True
        assert client.get(f"/api/v1/media/{up_del['id']}", headers=headers).status_code == 404

        # 4. 测试工作区文件新建、受保护文件拦截删除、普通文件删除与 Git 日志/Diff 防剧透
        assert (
            client.put(
                "/api/v1/cards/Card_Luna/files/MainAgentWorkSpace/Worldbook/temp_note.md",
                headers=headers,
                json={"content": "# 临时笔记\n用于测试删除与 Git Diff。"},
            ).status_code
            == 200
        )
        assert (
            client.delete(
                "/api/v1/cards/Card_Luna/files/MainAgentWorkSpace/SOUL.md",
                headers=headers,
            ).status_code
            == 403
        )
        del_f = client.delete(
            "/api/v1/cards/Card_Luna/files/MainAgentWorkSpace/Worldbook/temp_note.md",
            headers=headers,
        )
        assert del_f.status_code == 200
        assert del_f.json()["deleted"] is True

        git_log = client.get("/api/v1/cards/Card_Luna/git/log?limit=10", headers=headers)
        assert git_log.status_code == 200
        commits = git_log.json()["commits"]
        assert len(commits) >= 2
        latest_sha = commits[0]["sha"]
        git_diff = client.get(
            f"/api/v1/cards/Card_Luna/git/diff/{latest_sha}?debug=0", headers=headers
        )
        assert git_diff.status_code == 200
        assert any("temp_note.md" in f["path"] for f in git_diff.json()["files"])

        # 5. 测试导演视角手动修正与重置结构化状态
        st_patch = client.patch(
            "/api/v1/cards/Card_Luna/state",
            headers=headers,
            json={"values": {"affection": 999, "mood": "欣喜"}, "reason": "手动校正"},
        )
        assert st_patch.status_code == 200, st_patch.text
        assert st_patch.json()["current"]["values"]["affection"] == 100  # 自动钳位至 max=100
        assert st_patch.json()["current"]["values"]["mood"] == "欣喜"

        st_reset = client.patch(
            "/api/v1/cards/Card_Luna/state",
            headers=headers,
            json={"reset": True},
        )
        assert st_reset.status_code == 200
        assert st_reset.json()["current"]["values"]["affection"] == 20

        # 6. 测试任务队列单个取消与历史清理
        job_p = client.portal.call(
            rt.repo.create_job,
            ScheduledJobRecord(card_id="Card_Luna", job_type="compact", run_at=9999999999, status="pending"),
        )
        job_d = client.portal.call(
            rt.repo.create_job,
            ScheduledJobRecord(card_id="Card_Luna", job_type="compact", run_at=100, status="done"),
        )
        cancel_resp = client.post(f"/api/v1/jobs/{job_p.id}/cancel", headers=headers)
        assert cancel_resp.status_code == 200
        assert cancel_resp.json()["status"] == "cancelled"
        assert client.post(f"/api/v1/jobs/{job_d.id}/cancel", headers=headers).status_code == 409

        clear_resp = client.delete("/api/v1/jobs/history?card_id=Card_Luna", headers=headers)
        assert clear_resp.status_code == 200
        assert clear_resp.json()["deleted_count"] >= 2

        # 7. 测试 Skill 源码详情与单卡/全局删除防误删
        sk_detail = client.get(
            "/api/v1/skills/detail?name=rain-helper&file_path=references/guide.txt",
            headers=headers,
        )
        assert sk_detail.status_code == 200
        assert "雨天辅助" in sk_detail.json()["skill_md"]
        assert sk_detail.json()["selected_file_content"] == "参考指南文本"

        # 单卡作用域禁止误删全局共享技能链接
        bad_del_sk = client.delete(
            "/api/v1/skills/rain-helper?scope=card&card_id=Card_Luna&agent=main",
            headers=headers,
        )
        assert bad_del_sk.status_code == 400

        # 8. 测试单卡整包导出与重命名导入副本
        card_zip_resp = client.get("/api/v1/cards/Card_Luna/export", headers=headers)
        assert card_zip_resp.status_code == 200
        card_zip_bytes = card_zip_resp.content
        assert len(card_zip_bytes) > 100

        imp_card_resp = client.post(
            "/api/v1/cards/import",
            headers=headers,
            data={"conflict_strategy": "rename"},
            files={"file": ("luna.zip", card_zip_bytes, "application/zip")},
        )
        assert imp_card_resp.status_code == 201, imp_card_resp.text
        imp_card_data = imp_card_resp.json()
        assert imp_card_data["renamed"] is True
        assert imp_card_data["turns_count"] == 1
        cloned_id = imp_card_data["imported_card_id"]
        assert cloned_id != "Card_Luna"
        assert len(client.get(f"/api/v1/cards/{cloned_id}/turns", headers=headers).json()) == 1

        # 9. 测试全量系统备份导出（包含供应商密钥、模型、槽位、置顶提示词、MCP、全局技能、全部角色卡与媒体）
        full_zip_resp = client.get(
            "/api/v1/backup/export?include_secrets=true",
            headers=headers,
        )
        assert full_zip_resp.status_code == 200
        full_zip_bytes = full_zip_resp.content

        # 测试全局 Skill 删除
        del_sk = client.delete("/api/v1/skills/rain-helper?scope=global", headers=headers)
        assert del_sk.status_code == 200
        assert del_sk.json()["deleted"] is True

    # 10. 在一台全新的、拥有不同加密主密钥的后端实例中执行全量导入（replace 模式）
    ws_dst = tmp_path / "ws_dst"
    settings_dst = Settings(
        workspace_dir=ws_dst,
        auth_token="tok-dst",
        secret_key="completely-different-destination-secret-key",
        enable_scheduler=False,
    )
    settings_dst.ensure_workspace_layout()
    headers_dst = {"Authorization": "Bearer tok-dst"}
    app_dst = create_app(settings=settings_dst)

    with TestClient(app_dst) as dst_client:
        imp_full = dst_client.post(
            "/api/v1/backup/import",
            headers=headers_dst,
            data={"mode": "replace"},
            files={"file": ("full.zip", full_zip_bytes, "application/zip")},
        )
        assert imp_full.status_code == 200, imp_full.text
        imp_summary = imp_full.json()
        assert imp_summary["imported"] is True
        assert imp_summary["counts"]["providers"] == 1
        assert imp_summary["counts"]["models"] == 1
        assert imp_summary["counts"]["cards_imported"] == 2

        # 验证跨机密钥已用新实例 Fernet 重新加密且可被新实例正确解密
        rt_dst = app_dst.state.runtime
        decrypted_keys = list(rt_dst.llm_registry.iter_decrypted_api_keys())
        assert "sk-cross-machine-secret-999" in decrypted_keys

        # 验证模型、全局槽位、置顶提示词、运行策略、MCP、全局技能、角色卡与对话全量恢复
        models = dst_client.get("/api/v1/models", headers=headers_dst).json()
        assert len(models) == 1 and models[0]["id"] == "p_openai/gpt-test"

        slots = dst_client.get("/api/v1/model-slots/__global__", headers=headers_dst).json()
        assert any(s["slot_name"] == "main" and s["model_id"] == "p_openai/gpt-test" for s in slots)

        prompts = dst_client.get("/api/v1/settings/agent-prompts", headers=headers_dst).json()
        assert prompts["prompts"]["main"] == "请始终使用细腻中文叙事。"

        runtime_cfg = dst_client.get("/api/v1/settings/runtime", headers=headers_dst).json()
        assert runtime_cfg["default_compact_ratio"] == 0.82

        mcp_list = dst_client.get("/api/v1/mcp/servers", headers=headers_dst).json()
        assert any(s["id"] == "demo-mcp" for s in mcp_list)

        skills_dst = dst_client.get("/api/v1/skills", headers=headers_dst).json()
        assert any(s["name"] == "rain-helper" for s in skills_dst)

        cards_dst = dst_client.get("/api/v1/cards", headers=headers_dst).json()
        assert len(cards_dst) == 2
        luna_turns = dst_client.get("/api/v1/cards/Card_Luna/turns", headers=headers_dst).json()
        assert len(luna_turns) == 1
        assert "石阶已经开始湿润" in luna_turns[0]["assistant_content"][1]["text"]
