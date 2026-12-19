"""Relay 静态身份持久化、Fernet 加密存储、密钥轮换与配置合并单元测试。"""

from __future__ import annotations

import base64
import json
from pathlib import Path

import pytest

from app.config import Settings
from app.db.database import Database
from app.db.repositories import Repository
from app.transport.noise_nk import validate_x25519_public_key_b64, x25519_public_from_private
from app.transport.relay_identity import (
    DEFAULT_IDENTITY_FILENAME,
    RELAY_RUNTIME_CONFIG_KEY,
    RelayIdentity,
    RelayIdentityStore,
    RelayRuntimeConfig,
    build_relay_ws_url,
    load_effective_relay_config,
    normalize_relay_endpoint,
    save_relay_runtime_config,
)


def _make_settings(tmp_path: Path, **overrides: object) -> Settings:
    """构造隔离于 tmp_path 的测试用 Settings 实例。"""
    return Settings(
        _env_file=None,  # type: ignore[call-arg]
        workspace_dir=tmp_path,
        secret_key="test-master-secret-key-for-relay-identity",
        **overrides,  # type: ignore[arg-type]
    )


def test_normalize_endpoint_and_build_ws_url() -> None:
    """验证各种常见 Relay 地址输入的规范化与 TLS 自动推导规则。"""
    assert normalize_relay_endpoint("") == ("", True)
    assert normalize_relay_endpoint("   ", use_tls=False) == ("", False)
    assert normalize_relay_endpoint("wss://relay.example.com") == ("relay.example.com", True)
    assert normalize_relay_endpoint("wss://relay.example.com:443/ws/") == ("relay.example.com:443", True)
    assert normalize_relay_endpoint("ws://127.0.0.1:4000", use_tls=True) == ("127.0.0.1:4000", False)
    assert normalize_relay_endpoint("ws://127.0.0.1:4000/ws") == ("127.0.0.1:4000", False)
    assert normalize_relay_endpoint("https://relay.example.com/sub/ws") == ("relay.example.com/sub", True)
    assert normalize_relay_endpoint("http://192.168.1.10:4000/") == ("192.168.1.10:4000", False)
    assert normalize_relay_endpoint("relay.example.com:8443", use_tls=None) == ("relay.example.com:8443", True)
    assert normalize_relay_endpoint("127.0.0.1:4000", use_tls=False) == ("127.0.0.1:4000", False)
    assert normalize_relay_endpoint("ws://[::1]:4000/ws") == ("[::1]:4000", False)

    assert build_relay_ws_url("", True) == ""
    assert build_relay_ws_url("relay.example.com", True) == "wss://relay.example.com/ws"
    assert build_relay_ws_url("127.0.0.1:4000", False) == "ws://127.0.0.1:4000/ws"
    assert build_relay_ws_url("ws://127.0.0.1:4000/ws", True) == "ws://127.0.0.1:4000/ws"
    assert build_relay_ws_url("wss://relay.example.com/proxy/ws", False) == "wss://relay.example.com/proxy/ws"

    with pytest.raises(ValueError):
        normalize_relay_endpoint("ftp://relay.example.com")
    with pytest.raises(ValueError):
        normalize_relay_endpoint("ws://bad host:4000")


def test_identity_store_auto_create_encrypt_reload_and_rotate(tmp_path: Path) -> None:
    """验证首次自动生成身份、Fernet 加密落盘、进程重启重载、server_id 修改与密钥轮换。"""
    settings = _make_settings(tmp_path)
    store = RelayIdentityStore(settings)

    assert store.path == settings.data_dir / DEFAULT_IDENTITY_FILENAME
    assert not store.path.exists()

    created = store.load_or_create()
    assert isinstance(created, RelayIdentity)
    assert store.path.exists()
    assert created.server_id.startswith("srv_")
    assert len(created.server_id) == 4 + 24

    # 校验公钥规范性及解密私钥与公钥严格匹配
    raw_sk = store.get_private_key_bytes()
    raw_pk = store.get_public_key_bytes()
    assert len(raw_sk) == 32
    assert len(raw_pk) == 32
    assert x25519_public_from_private(raw_sk) == raw_pk
    assert validate_x25519_public_key_b64(store.get_public_key_b64()) == raw_pk

    # 确认磁盘文件中不泄露原始私钥明文，仅含 Fernet 密文
    disk_text = store.path.read_text(encoding="utf-8")
    raw_sk_b64 = base64.b64encode(raw_sk).decode("ascii")
    assert raw_sk_b64 not in disk_text
    assert raw_sk.hex() not in disk_text
    disk_json = json.loads(disk_text)
    assert disk_json["secret_key_enc"] == created.secret_key_enc

    # 模拟服务重启：新实例加载应读出完全一致的身份与密钥对
    reloaded_store = RelayIdentityStore(settings)
    reloaded = reloaded_store.load_or_create()
    assert reloaded == created
    assert reloaded_store.get_private_key_bytes() == raw_sk
    assert reloaded_store.get_public_key_b64() == created.public_key_b64

    # 更新自定义 server_id
    updated_sid = reloaded_store.set_server_id("srv_custom_desktop_01")
    assert updated_sid.server_id == "srv_custom_desktop_01"
    assert RelayIdentityStore(settings).get_identity().server_id == "srv_custom_desktop_01"

    with pytest.raises(ValueError):
        reloaded_store.set_server_id("   ")
    with pytest.raises(ValueError):
        reloaded_store.set_server_id("x" * 257)

    # 仅轮换 server_id（密钥不变）
    rot_sid_only = reloaded_store.rotate(rotate_server_id=True, rotate_keypair=False)
    assert rot_sid_only.server_id != "srv_custom_desktop_01"
    assert rot_sid_only.public_key_b64 == created.public_key_b64
    assert reloaded_store.get_private_key_bytes() == raw_sk

    # 仅轮换密钥对（server_id 不变）
    rot_key_only = reloaded_store.rotate(rotate_server_id=False, rotate_keypair=True)
    assert rot_key_only.server_id == rot_sid_only.server_id
    assert rot_key_only.public_key_b64 != created.public_key_b64
    assert reloaded_store.get_private_key_bytes() != raw_sk

    # 全量轮换并校验重读一致性
    rot_both = reloaded_store.rotate(rotate_server_id=True, rotate_keypair=True)
    assert rot_both.server_id != rot_key_only.server_id
    assert rot_both.public_key_b64 != rot_key_only.public_key_b64
    assert RelayIdentityStore(settings).get_identity() == rot_both


def test_identity_store_respects_env_server_id(tmp_path: Path) -> None:
    """验证首次创建身份时优先采用环境变量配置中的 relay_server_id。"""
    settings = _make_settings(tmp_path, relay_server_id="srv_from_env_99")
    store = RelayIdentityStore(settings)
    identity = store.load_or_create()
    assert identity.server_id == "srv_from_env_99"


async def test_effective_relay_config_merge_and_persistence(tmp_path: Path) -> None:
    """验证 Settings 基线与 SQLite app_settings 覆写项的合并优先级与持久化重启保留。"""
    settings = _make_settings(
        tmp_path,
        relay_enabled=False,
        relay_endpoint="wss://env-relay.example.com:443/ws",
        relay_use_tls=True,
        relay_server_id="",
    )
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        store = RelayIdentityStore(settings)
        identity = store.load_or_create()

        # 1. 无 SQLite 覆写时：采用环境变量基线，空 server_id 自动回退至身份文件
        cfg0 = await load_effective_relay_config(settings, repo, store)
        assert isinstance(cfg0, RelayRuntimeConfig)
        assert cfg0.enabled is False
        assert cfg0.endpoint == "env-relay.example.com:443"
        assert cfg0.use_tls is True
        assert cfg0.server_id == identity.server_id
        assert cfg0.protocol_version == "2"
        assert cfg0.require_protected_mode is True

        # 2. 局部保存热更新配置（带 ws:// 前缀自动将 use_tls 切为 False）
        cfg1 = await save_relay_runtime_config(
            repo,
            {
                "enabled": True,
                "endpoint": "ws://127.0.0.1:4000/ws",
                "require_protected_mode": False,
                "auth_secret": "my-private-secret",
            },
            cfg0,
        )
        assert cfg1.enabled is True
        assert cfg1.endpoint == "127.0.0.1:4000"
        assert cfg1.use_tls is False
        assert cfg1.require_protected_mode is False
        assert cfg1.auth_secret == "my-private-secret"
        assert cfg1.server_id == identity.server_id

        # 确认落盘到了 app_settings["relay_runtime_config"]
        stored_raw = await repo.get_app_setting(RELAY_RUNTIME_CONFIG_KEY)
        assert isinstance(stored_raw, dict)
        assert stored_raw["endpoint"] == "127.0.0.1:4000"
        assert stored_raw["use_tls"] is False

        # 3. 模拟服务重启：重新加载应保留 SQLite 热配置覆写，覆盖 .env 基线
        restarted_store = RelayIdentityStore(settings)
        cfg_reloaded = await load_effective_relay_config(settings, repo, restarted_store)
        assert cfg_reloaded == cfg1
    finally:
        await db.close()
