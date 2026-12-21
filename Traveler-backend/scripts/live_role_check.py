"""真实模型验收（会计费）：在 Traveler-backend 中运行 python -m scripts.live_role_check --help。

仅从主库只读加载模型配置。每个 run 独立 SQLite/Git，绝不在已有业务库建卡或回档。
使用 ASGI TestClient 驱动实际接口，模型走产品驱动和当前全局槽位，不注入模拟回复。
"""

from __future__ import annotations

import argparse
import functools
import json
import logging
import re
import shutil
import time
from collections import Counter
from pathlib import Path
from typing import Any

import aiosqlite
from fastapi.testclient import TestClient

from app.config import Settings
from app.llm.registry import LLMRegistry
from app.main import create_app


def safe_error(message: Any) -> str:
    text = re.sub(r"https?://\S+|(?i:bearer)\s+\S+|[a-zA-Z0-9_=-]{28,}", "[redacted]", str(message))
    return text[:700]


async def load_models(registry: LLMRegistry, source: Settings) -> None:
    async with aiosqlite.connect(source.db_path.as_uri() + "?mode=ro", uri=True) as connection:
        await registry.reload_from_db(connection)
    registry.reload_from_records(
        registry.list_providers(), registry.list_models(), registry.list_slots("__global__")
    )


def describe_session(session: dict[str, Any]) -> dict[str, Any]:
    return {
        "stage": session["stage"],
        "revision": session["revision"],
        "files": len(session["files"]),
        "public_lore": sum(w["in_main"] for w in session["worldbook_entries"]),
        "has_greeting": bool(session["selected_greeting"]),
        "audit": session.get("audit"),
    }


def describe_turn(turn: dict[str, Any]) -> dict[str, Any]:
    snapshot = turn.get("role_snapshot") or {}
    return {
        "turn": turn["turn_index"],
        "status": turn["status"],
        "origin": turn["origin"],
        "tier": turn.get("director_tier"),
        "model": (turn.get("model_used_main") or "").split("/")[-1],
        "text": "".join(b["text"] for b in turn.get("assistant_content") or [] if b.get("type") == "text"),
        "scene_before": snapshot.get("present_before"),
        "scene_after": snapshot.get("present_after"),
        "pending_offers": snapshot.get("pending_offers"),
        "patches": [
            {k: p.get(k) for k in ("key", "owner_id", "after")} for p in turn.get("state_patches", [])
        ],
        "trace": [item.get("tool_name") or item.get("type") for item in turn.get("tool_trace", [])],
        "errors": [
            safe_error(item.get("message"))
            for item in turn.get("tool_trace", [])
            if item.get("type") == "error"
        ],
        "usage": turn.get("usage"),
    }


def run(name: str, steps: list[dict[str, Any]]) -> None:
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,55}", name):
        raise ValueError("run 名只允许字母、数字、下划线和连字符")
    source = Settings()
    base = Path(__file__).resolve().parents[1] / "references" / name
    if (
        base.is_symlink()
        or base.is_junction()
        or base.resolve().is_relative_to(source.resolved_workspace_dir)
    ):
        raise ValueError("验收工作区不可位于现有工作区内")
    marker = base / ".role-check"
    if not base.exists():
        base.mkdir(parents=True)
        marker.touch()
    elif not marker.is_file() or (base / "sandbox").is_symlink() or (base / "sandbox").is_junction():
        raise ValueError("只可使用本工具生成的独立工作区")
    if not source.db_path.exists() or not (source.secret_key or source.master_key_path.exists()):
        raise ValueError("未找到已有模型配置或本机主密钥")
    cfg = Settings(
        _env_file=None,
        workspace_dir=base / "sandbox",
        enable_scheduler=False,
        relay_enabled=False,
        auth_token="",
        log_level="ERROR",
    )
    if cfg.db_path.resolve() == source.db_path.resolve() or not cfg.resolved_workspace_dir.is_relative_to(
        base.resolve()
    ):
        raise ValueError("拒绝操作业务工作区")
    registry = LLMRegistry(fernet=source.get_fernet())
    copied_mcp = False
    if not cfg.mcp_config_path.exists() and source.mcp_config_path.is_file():
        cfg.mcp_config_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source.mcp_config_path, cfg.mcp_config_path)
        copied_mcp = True
    app = create_app(settings=cfg, llm_registry=registry)
    try:
        with TestClient(app) as client:
            rt = app.state.runtime
            client.portal.call(load_models, registry, source)
            models = {
                s.slot_name: registry.resolve_slot(None, s.slot_name).model.model_name
                for s in registry.list_slots()
            }
            print("run", base, "slots", models, flush=True)
            session = client.get("/api/v1/architect/session").json()["session"]
            cid = session.get("target_card_id") if session else None

            def api(method: str, path: str, **kwargs: Any) -> Any:
                nonlocal session
                if path.startswith("/architect/") and session:
                    kwargs["params"] = {"session_id": session["id"], "revision": session["revision"]}
                response = client.request(method, f"/api/v1{path}", **kwargs)
                data = response.json()
                if not response.is_success:
                    raise RuntimeError(
                        f"{method} {path}: {response.status_code} {safe_error(data.get('detail'))}"
                    )
                if isinstance(data, dict) and data.get("session"):
                    session = data["session"]
                return data

            for step in steps:
                op = step["op"]
                start = time.monotonic()
                result: dict[str, Any] = {}
                route = f"/cards/{cid}"
                print(f"开始 {op} {step.get('stage', '')}", flush=True)
                if op == "import":
                    if session:
                        raise ValueError("已有草稿，请使用新 run 或继续现有会话")
                    file = Path(step["path"])
                    api(
                        "POST",
                        "/architect/session/start",
                        data={"mode": "import_st"},
                        files={"file": (file.name, file.read_bytes(), "image/png")},
                    )
                    result = {
                        **describe_session(session),
                        "source": file.name,
                        "lore": session["raw_source"]["worldbook_stats"],
                    }
                elif op == "refactor":
                    cid = step["id"]
                    api("POST", "/architect/session/start", json={"mode": "refactor", "card_id": cid})
                    result = describe_session(session)
                elif op == "stage":
                    data = api(
                        "POST",
                        "/architect/session/chat",
                        json={"stage": step["stage"], "message": step["message"]},
                    )
                    msg = data["message"]
                    events = msg.get("tool_events", [])
                    result = {
                        **describe_session(session),
                        "status": data["status"],
                        "usage": data["usage"],
                        "text": msg["content"][:1250]
                        if data["status"] == "completed"
                        else safe_error(data.get("error")),
                        "tools": dict(Counter(e["tool_name"] for e in events)),
                        "tool_errors": [safe_error(e["summary"]) for e in events if e.get("is_error")],
                    }
                elif op == "inspect":
                    result = {
                        **describe_session(session),
                        "paths": [f["rel_path"] for f in session["files"] if not f["is_deleted"]],
                    }
                    for path in step.get("paths", []):
                        result[path] = api("GET", f"/architect/files/{path}")["draft_content"][
                            : step.get("limit", 1200)
                        ]
                elif op in {"commit", "commit_refactor"}:
                    if not session or session["stage"] != 4 or session["audit"]["errors"]:
                        raise ValueError("只提交通过阶段四阻断检查的草稿")
                    target = session.get("target_card_id")
                    if (op == "commit" and target) or (op == "commit_refactor" and target != step["id"]):
                        raise ValueError("目标卡或落盘模式与已审核草稿不一致")
                    data = api(
                        "POST", "/architect/commit", json={"card_id": step["id"], "state_enabled": True}
                    )
                    cid = data["card_id"]
                    result = {
                        "card_id": cid,
                        "name": data["card"]["name"],
                        "roles": data["card"]["role_contract"],
                        "warnings": data["audit_warnings"],
                        "greeting": data["created_initial_greeting"],
                        "commit": data["commit_sha"],
                        "avatar": bool(data["card"]["avatar_media_id"]),
                    }
                elif op == "mcp":
                    servers = client.portal.call(rt.mcp_hub.list_servers)
                    tools = client.portal.call(rt.mcp_hub.list_tools_for_agent, "main")
                    result = {
                        "servers": [(s["id"], s["status"], len(s["tools"])) for s in servers],
                        "main_tools": [(t.exposed_name, t.is_image_tool) for t in tools],
                    }
                elif not cid:
                    raise ValueError("请先完成建卡")
                elif op == "turn":
                    result = describe_turn(
                        api(
                            "POST",
                            route + "/turns",
                            json={
                                "content": step["text"],
                                "force_director": step.get("director", False),
                                "hint": step.get("hint"),
                            },
                        )
                    )
                elif op == "regen":
                    result = describe_turn(
                        api(
                            "POST",
                            route + "/turns/regenerate",
                            json={"mode": step["mode"], "hint": step.get("hint")},
                        )
                    )
                elif op == "memory":
                    # 显式补提取旧版本工作区缺失的轮次，同样走真实模型；默认只处理到期任务。
                    backfilled = []
                    for index in step.get("backfill", []):
                        turn = client.portal.call(rt.repo.get_turn_by_index, cid, index)
                        result = client.portal.call(rt.memory_extractor.extract_for_turn, cid, turn.id)
                        backfilled.append(
                            [index, result.get("actor_written"), result.get("director_written")]
                        )
                    count = client.portal.call(rt.scheduler.tick_once)
                    jobs = api("GET", "/jobs?card_id=" + cid)
                    if isinstance(jobs, dict):
                        jobs = jobs.get("jobs", jobs.get("items", []))
                    result = {
                        "processed": count,
                        "backfilled": backfilled,
                        "jobs": dict(Counter(j["status"] for j in jobs if j["job_type"] == "memory_extract")),
                        "logs": {
                            str(f.relative_to(cfg.cards_dir / cid)): f.read_text("utf-8").count("- [T")
                            for f in (cfg.cards_dir / cid).glob("*AgentWorkSpace/Memories/daily/*.md")
                        },
                    }
                elif op == "dream":
                    data = api("POST", route + "/dream")
                    result = {
                        k: data.get(k)
                        for k in ("status", "written_files", "rejected", "warnings", "frozen_prompt_version")
                    }
                elif op == "compact":
                    data = api("POST", route + "/compact?force=true")
                    result = {"compacted": data["compacted"], "record": data.get("compaction")}
                elif op == "heartbeat":
                    data = api("POST", route + "/heartbeat/trigger")
                    result = {k: data.get(k) for k in ("action", "turn_index")}
                elif op == "rewind":
                    data = api("POST", route + "/rewind", json={"target_turn_index": step["index"]})
                    result = {
                        k: data.get(k)
                        for k in (
                            "target_turn_index",
                            "deleted_turns",
                            "restored_initial_greeting",
                            "frozen_prompt_version",
                        )
                    }
                elif op == "check":
                    card = api("GET", route)
                    turns = api("GET", route + "/turns")
                    state = api("GET", route + "/state")["current"]["values"]
                    prefix = card["frozen_system_prompt"] or ""
                    roles = card["role_contract"]
                    chat = [describe_turn(t) for t in turns]
                    for path, expected in step.get("equals", {}).items():
                        value = {"state": state, "roles": roles, "last": chat[-1], "turns": len(chat)}
                        for key in path.split("."):
                            value = value[int(key)] if isinstance(value, list) else value[key]
                        if value != expected:
                            raise AssertionError(f"{path}: {value!r} != {expected!r}")
                    for label, text in [
                        ("prefix", prefix),
                        ("last", chat[-1]["text"]),
                        ("state", json.dumps(state, ensure_ascii=False)),
                    ]:
                        for word in step.get("contains", {}).get(label, []):
                            if word not in text:
                                raise AssertionError(f"{label}: missing {word}")
                        for word in step.get("excludes", {}).get(label, []):
                            if word in text:
                                raise AssertionError(f"{label}: unexpected {word}")
                    if any(t["status"] != "completed" for t in turns):
                        raise AssertionError("有未完成的对话")
                    result = {"verified": step, "turns": len(turns), "state": state}
                elif op == "media":
                    client.portal.call(rt.media_worker.wait_all, step.get("timeout", 120))
                    assets = client.portal.call(
                        functools.partial(rt.repo.list_media_assets, card_id=cid, limit=100)
                    )
                    items = []
                    for a in assets:
                        path = (cfg.media_dir / a.rel_path).resolve()
                        ok_path = path.is_relative_to(cfg.media_dir.resolve()) and path.is_file()
                        head = path.read_bytes()[:8] if ok_path else b""
                        items.append(
                            {
                                "id": a.id,
                                "turn_id": a.turn_id,
                                "status": a.status,
                                "mime": a.mime_type,
                                "bytes": path.stat().st_size if ok_path else 0,
                                "magic": head.hex(),
                                "prompt": (a.prompt_used or "")[:120],
                            }
                        )
                    if step.get("expect_ready") and (not items or any(i["status"] != "ready" for i in items)):
                        raise AssertionError(f"生图资产未就绪: {items}")
                    if step.get("expect_ready") and not any(
                        i["magic"].startswith("89504e47") or i["magic"].startswith("ffd8ff") for i in items
                    ):
                        raise AssertionError(f"生图资产不是合法图片: {items}")
                    result = {"media": items}
                elif op == "status":
                    card = api("GET", route)
                    turns = api("GET", route + "/turns")
                    state = api("GET", route + "/state")
                    result = {
                        "name": card["name"],
                        "mode": card["role_contract"]["narrative"]["mode"],
                        "turns": len(turns),
                        "last": describe_turn(turns[-1]) if turns else None,
                        "state": (state.get("current") or {}).get("values"),
                        "prefix": (card["frozen_system_prompt"] or "")[:450],
                    }
                else:
                    raise ValueError(op)
                row = {
                    "op": op,
                    "duration": round(time.monotonic() - start, 2),
                    "model_slots": models,
                    **result,
                }
                with (base / "results.jsonl").open("a", encoding="utf-8") as f:
                    f.write(json.dumps(row, ensure_ascii=False) + "\n")
                print(
                    json.dumps({k: v for k, v in row.items() if k != "model_slots"}, ensure_ascii=False)[
                        :4500
                    ],
                    flush=True,
                )
                if row.get("status") in {"error", "aborted", "running"} or row.get("rejected"):
                    raise RuntimeError("调用未正常完成或被拒写，停止后续步骤")
    finally:
        if copied_mcp:
            cfg.mcp_config_path.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name", help="独立运行名称；结果仅写入 references/<name>")
    parser.add_argument("steps", help='JSON 数组，如 [{"op":"status"}]，传 - 从标准输入读取')
    args = parser.parse_args()
    logging.disable(logging.CRITICAL)
    if args.steps == "-":
        import sys

        args.steps = sys.stdin.read()
    try:
        run(args.name, json.loads(args.steps))
    except Exception as exc:
        raise SystemExit(safe_error(f"{type(exc).__name__}: {exc}")) from None
