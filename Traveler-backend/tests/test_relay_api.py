"""Relay 管理、身份轮换、移动端配对 REST API 及全链路隧道集成测试。"""

from __future__ import annotations

import asyncio
import base64
import json
import socket
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import websockets
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.transport.noise_nk import complete_client_handshake, create_client_hello


def _pick_unused_local_port() -> int:
    """获取一个当前未监听的本地端口，用于验证远端不可达时不阻塞应用启动。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def test_relay_api_auth_status_config_persistence_and_rotation(tmp_path: Path) -> None:
    """验证 /api/v1/relay/* 鉴权保护、配置规范化与持久化重启不丢、以及密钥与 server_id 轮换。"""
    workspace = tmp_path / "MainWorkSpace"
    token = "relay-admin-secret-999"
    headers = {"Authorization": f"Bearer {token}"}

    settings = Settings(
        workspace_dir=workspace,
        auth_token=token,
        enable_scheduler=False,
    )
    app = create_app(settings=settings)

    with TestClient(app) as client:
        # 1) 未带鉴权访问全部 4 个端点均应返回 401
        assert client.get("/api/v1/relay/status").status_code == 401
        assert client.patch("/api/v1/relay/config", json={"enabled": False}).status_code == 401
        assert client.post("/api/v1/relay/rotate-identity", json={}).status_code == 401
        assert client.get("/api/v1/relay/pairing-offer").status_code == 401

        # 2) 默认状态检查：自动生成 srv_* 身份与合法 32 字节 Base64 公钥
        status_resp = client.get("/api/v1/relay/status", headers=headers)
        assert status_resp.status_code == 200
        status_data = status_resp.json()
        assert status_data["enabled"] is False
        assert status_data["status"] == "disabled"
        assert status_data["endpoint"] == ""
        assert status_data["use_tls"] is True
        assert status_data["server_id"].startswith("srv_")
        assert len(base64.b64decode(status_data["public_key_b64"])) == 32
        assert status_data["require_protected_mode"] is True
        assert status_data["active_relay_clients"] == 0
        assert status_data["last_error"] is None

        # 未配置 endpoint 时请求 mode=relay 配对码应返回 400
        offer_no_ep = client.get("/api/v1/relay/pairing-offer?mode=relay", headers=headers)
        assert offer_no_ep.status_code == 400

        # 3) PATCH /api/v1/relay/config 校验非法 server_id（空串与超 256 字节）
        assert (
            client.patch("/api/v1/relay/config", headers=headers, json={"server_id": "   "}).status_code
            == 400
        )
        assert (
            client.patch(
                "/api/v1/relay/config",
                headers=headers,
                json={"server_id": "a" * 257},
            ).status_code
            == 400
        )

        # 4) 自动识别 ws:// 前缀推导 use_tls=False，并支持自定义 server_id
        dead_port = _pick_unused_local_port()
        patch_ws = client.patch(
            "/api/v1/relay/config",
            headers=headers,
            json={
                "enabled": False,
                "endpoint": f"ws://127.0.0.1:{dead_port}/ws",
                "server_id": "srv_custom_desktop_01",
            },
        )
        assert patch_ws.status_code == 200
        ws_data = patch_ws.json()
        assert ws_data["endpoint"] == f"127.0.0.1:{dead_port}"
        assert ws_data["use_tls"] is False
        assert ws_data["server_id"] == "srv_custom_desktop_01"
        assert ws_data["status"] == "disabled"

        # 再次切换为 wss:// 推导 use_tls=True 并启用（远端故意不可达，仍应平滑返回不崩溃）
        patch_wss = client.patch(
            "/api/v1/relay/config",
            headers=headers,
            json={
                "enabled": True,
                "endpoint": f"ws://127.0.0.1:{dead_port}",
                "require_protected_mode": True,
            },
        )
        assert patch_wss.status_code == 200
        wss_data = patch_wss.json()
        assert wss_data["enabled"] is True
        assert wss_data["endpoint"] == f"127.0.0.1:{dead_port}"
        assert wss_data["use_tls"] is False
        assert wss_data["status"] in ("connecting", "reconnecting", "error")

        # 5) 轮换密钥与 server_id（分别验证局部轮换与全量轮换）
        before_sid = wss_data["server_id"]
        before_pk = wss_data["public_key_b64"]

        rot_key_only = client.post(
            "/api/v1/relay/rotate-identity",
            headers=headers,
            json={"rotate_server_id": False, "rotate_keypair": True},
        )
        assert rot_key_only.status_code == 200
        rot1 = rot_key_only.json()
        assert rot1["server_id"] == before_sid
        assert rot1["public_key_b64"] != before_pk

        rot_sid_only = client.post(
            "/api/v1/relay/rotate-identity",
            headers=headers,
            json={"rotate_server_id": True, "rotate_keypair": False},
        )
        assert rot_sid_only.status_code == 200
        rot2 = rot_sid_only.json()
        assert rot2["server_id"] != before_sid
        assert rot2["server_id"].startswith("srv_")
        assert rot2["public_key_b64"] == rot1["public_key_b64"]

        rot_both = client.post(
            "/api/v1/relay/rotate-identity",
            headers=headers,
            json={"rotate_server_id": True, "rotate_keypair": True},
        )
        assert rot_both.status_code == 200
        rot3 = rot_both.json()
        assert rot3["server_id"] != rot2["server_id"]
        assert rot3["public_key_b64"] != rot2["public_key_b64"]

        persisted_sid = rot3["server_id"]
        persisted_pk = rot3["public_key_b64"]

    # 6) 模拟守护进程重启：重新创建 FastAPI 实例，验证持久化配置与身份不丢失且远端不可达绝不阻塞启动
    restarted_app = create_app(
        settings=Settings(
            workspace_dir=workspace,
            auth_token=token,
            enable_scheduler=False,
        )
    )
    with TestClient(restarted_app) as restarted_client:
        restarted_status = restarted_client.get("/api/v1/relay/status", headers=headers)
        assert restarted_status.status_code == 200
        rdata = restarted_status.json()
        assert rdata["enabled"] is True
        assert rdata["endpoint"] == f"127.0.0.1:{dead_port}"
        assert rdata["use_tls"] is False
        assert rdata["server_id"] == persisted_sid
        assert rdata["public_key_b64"] == persisted_pk
        assert rdata["status"] in ("connecting", "reconnecting", "error")


def test_relay_pairing_offer_uri_encoding_and_modes(tmp_path: Path) -> None:
    """验证 Relay / Direct 双模式 traveler://pair URI 生成、URL 编解码及令牌显式控制逻辑。"""
    workspace_auth = tmp_path / "ws_auth"
    token = "tok+with/special=chars&123"
    headers = {"Authorization": f"Bearer {token}"}

    app_auth = create_app(
        settings=Settings(
            workspace_dir=workspace_auth,
            auth_token=token,
            enable_scheduler=False,
        )
    )
    with TestClient(app_auth) as client:
        patch_resp = client.patch(
            "/api/v1/relay/config",
            headers=headers,
            json={
                "enabled": False,
                "endpoint": "wss://relay.example.com/ws",
                "require_protected_mode": True,
            },
        )
        assert patch_resp.status_code == 200
        st = patch_resp.json()

        # 1) mode=relay 默认不附带 token
        offer_relay = client.get(
            "/api/v1/relay/pairing-offer",
            headers=headers,
            params={"mode": "relay", "name": "My Desktop"},
        )
        assert offer_relay.status_code == 200
        data = offer_relay.json()
        assert data["mode"] == "relay"
        assert data["name"] == "My Desktop"
        assert data["include_token"] is False
        assert data["has_auth_token"] is True
        assert data["relay_url"] == "wss://relay.example.com"
        assert data["direct_url"] is None
        assert data["server_id"] == st["server_id"]
        assert data["public_key_b64"] == st["public_key_b64"]
        assert data["security_mode"] == "protected"

        parsed = urlsplit(data["uri"])
        assert parsed.scheme == "traveler"
        assert parsed.netloc == "pair"
        qs = parse_qs(parsed.query)
        assert qs["v"] == ["1"]
        assert qs["mode"] == ["relay"]
        assert qs["name"] == ["My Desktop"]
        assert qs["relay"] == ["wss://relay.example.com"]
        assert qs["sid"] == [st["server_id"]]
        assert qs["pk"] == [st["public_key_b64"]]
        assert qs["sec"] == ["protected"]
        assert "token" not in qs

        # 2) mode=relay + include_token=1 正确进行 URL 编码与反解
        offer_with_tok = client.get(
            "/api/v1/relay/pairing-offer",
            headers=headers,
            params={"mode": "relay", "include_token": "1", "name": "HomePC"},
        )
        assert offer_with_tok.status_code == 200
        tok_data = offer_with_tok.json()
        assert tok_data["include_token"] is True
        qs_tok = parse_qs(urlsplit(tok_data["uri"]).query)
        assert qs_tok["token"] == [token]

        # 2.5) 配置私有中转节点 auth_secret：status 仅返回 has_auth_secret=True 不回显明文，且 pairing-offer 默认携带 rsec
        patch_sec = client.patch(
            "/api/v1/relay/config",
            headers=headers,
            json={"auth_secret": "lan_relay_secret_123"},
        )
        assert patch_sec.status_code == 200
        assert patch_sec.json()["has_auth_secret"] is True
        assert "auth_secret" not in patch_sec.json()

        offer_with_rsec = client.get(
            "/api/v1/relay/pairing-offer",
            headers=headers,
            params={"mode": "relay"},
        )
        assert offer_with_rsec.status_code == 200
        rsec_data = offer_with_rsec.json()
        assert rsec_data["has_relay_secret"] is True
        assert rsec_data["include_relay_secret"] is True
        assert parse_qs(urlsplit(rsec_data["uri"]).query)["rsec"] == ["lan_relay_secret_123"]

        offer_hide_rsec = client.get(
            "/api/v1/relay/pairing-offer",
            headers=headers,
            params={"mode": "relay", "include_relay_secret": "0"},
        )
        assert offer_hide_rsec.status_code == 200
        assert "rsec" not in parse_qs(urlsplit(offer_hide_rsec.json()["uri"]).query)

        # 3) 切换 require_protected_mode=False 后 sec 应为 legacy
        client.patch(
            "/api/v1/relay/config",
            headers=headers,
            json={"require_protected_mode": False},
        )
        offer_legacy = client.get("/api/v1/relay/pairing-offer?mode=relay", headers=headers)
        assert offer_legacy.status_code == 200
        assert offer_legacy.json()["security_mode"] == "legacy"
        assert parse_qs(urlsplit(offer_legacy.json()["uri"]).query)["sec"] == ["legacy"]

        # 4) mode=direct 使用显式 direct_url 与默认 request.base_url，并拒绝非法协议头
        offer_direct_custom = client.get(
            "/api/v1/relay/pairing-offer",
            headers=headers,
            params={
                "mode": "direct",
                "direct_url": "http://192.168.1.100:8000/",
                "include_token": "1",
                "name": "HomeLAN",
            },
        )
        assert offer_direct_custom.status_code == 200
        ddata = offer_direct_custom.json()
        assert ddata["mode"] == "direct"
        assert ddata["relay_url"] is None
        assert ddata["direct_url"] == "http://192.168.1.100:8000"
        dqs = parse_qs(urlsplit(ddata["uri"]).query)
        assert dqs["v"] == ["1"]
        assert dqs["mode"] == ["direct"]
        assert dqs["name"] == ["HomeLAN"]
        assert dqs["url"] == ["http://192.168.1.100:8000"]
        assert dqs["token"] == [token]

        offer_direct_default = client.get("/api/v1/relay/pairing-offer?mode=direct", headers=headers)
        assert offer_direct_default.status_code == 200
        assert offer_direct_default.json()["direct_url"] == "http://testserver"

        bad_direct = client.get(
            "/api/v1/relay/pairing-offer",
            headers=headers,
            params={"mode": "direct", "direct_url": "ftp://192.168.1.100"},
        )
        assert bad_direct.status_code == 400

    # 5) 免密模式下即使传 include_token=1 也不会附带 token
    app_no_auth = create_app(
        settings=Settings(
            workspace_dir=tmp_path / "ws_no_auth",
            auth_token="",
            enable_scheduler=False,
        )
    )
    with TestClient(app_no_auth) as client_no_auth:
        offer_open = client_no_auth.get(
            "/api/v1/relay/pairing-offer?mode=direct&include_token=1",
        )
        assert offer_open.status_code == 200
        odata = offer_open.json()
        assert odata["has_auth_token"] is False
        assert odata["include_token"] is False
        assert "token" not in parse_qs(urlsplit(odata["uri"]).query)


async def test_relay_full_e2e_asgi_tunnel_through_relay_adapter(tmp_path: Path) -> None:
    """端到端联调：经由本地模拟 Relay v2 + Noise_NK + 二次 auth + ASGI 隧道直调 /api/v1/relay/status。"""
    control_connected = asyncio.Event()
    data_ready = asyncio.Event()
    state: dict[str, Any] = {}

    async def _mini_relay(ws: Any) -> None:
        parsed = urlsplit(ws.request.path)
        query = parse_qs(parsed.query)
        role = (query.get("role") or [""])[0]
        conn_id = (query.get("connectionId") or [""])[0]
        if role == "server" and not conn_id:
            state["control_ws"] = ws
            control_connected.set()
            await ws.send(json.dumps({"type": "sync", "connectionIds": []}))
            await ws.wait_closed()
            return
        if role == "server" and conn_id:
            state["data_ws"] = ws
            data_ready.set()
            await ws.wait_closed()

    async with websockets.serve(_mini_relay, "127.0.0.1", 0) as relay_server:
        port = int(relay_server.sockets[0].getsockname()[1])
        settings = Settings(
            workspace_dir=tmp_path / "e2e_ws",
            auth_token="e2e-relay-token",
            enable_scheduler=False,
            relay_enabled=True,
            relay_endpoint=f"127.0.0.1:{port}",
            relay_use_tls=False,
        )
        app = create_app(settings=settings)

        async with app.router.lifespan_context(app):
            rt = app.state.runtime
            await asyncio.wait_for(control_connected.wait(), timeout=3.0)

            # 通知守护进程有移动端接入
            await state["control_ws"].send(
                json.dumps({"type": "connected", "connectionId": "conn_e2e_tunnel_01"})
            )
            await asyncio.wait_for(data_ready.wait(), timeout=3.0)

            data_ws = state["data_ws"]
            daemon_pub = rt.relay_identity_store.get_public_key_bytes()
            initiator, hello_text = create_client_hello(daemon_pub)
            await data_ws.send(hello_text)
            ready_text = await asyncio.wait_for(data_ws.recv(), timeout=3.0)
            client_codec = complete_client_handshake(initiator, str(ready_text))

            # 1) 完成通道二次 Token 认证
            _, auth_wire = client_codec.encrypt(json.dumps({"type": "auth", "token": "e2e-relay-token"}))
            await data_ws.send(auth_wire)
            auth_resp_raw = await asyncio.wait_for(data_ws.recv(), timeout=3.0)
            auth_resp = json.loads(str(client_codec.decrypt(True, auth_resp_raw)))
            assert auth_resp["event_type"] == "auth_ok"

            # 2) 不在请求头手写 Authorization，依赖 ASGI 隧道自动继承已认证凭据调用受保护接口
            tunnel_req = {
                "type": "http_request",
                "req_id": "req_e2e_status_1",
                "method": "GET",
                "path": "/api/v1/relay/status",
                "headers": {"accept": "application/json"},
                "body_encoding": "none",
            }
            _, req_wire = client_codec.encrypt(json.dumps(tunnel_req))
            await data_ws.send(req_wire)
            resp_raw = await asyncio.wait_for(data_ws.recv(), timeout=3.0)
            resp_msg = json.loads(str(client_codec.decrypt(True, resp_raw)))
            assert resp_msg["kind"] == "http_response"
            assert resp_msg["req_id"] == "req_e2e_status_1"
            assert resp_msg["status"] == 200
            body_json = json.loads(resp_msg["body"])
            assert body_json["enabled"] is True
            assert body_json["status"] == "connected"
            assert body_json["active_relay_clients"] == 1
            assert body_json["server_id"] == rt.relay_identity_store.get_identity().server_id
