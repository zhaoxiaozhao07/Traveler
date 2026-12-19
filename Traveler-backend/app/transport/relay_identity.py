"""Relay 持久化静态身份（X25519 密钥对 + server_id）与运行配置合并存储模块。"""

from __future__ import annotations

import base64
import json
import os
import secrets
import time
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, Field

from app.config import Settings
from app.db.repositories import Repository
from app.transport.noise_nk import (
    DH_BYTES,
    generate_x25519_keypair,
    validate_x25519_public_key_b64,
    x25519_public_from_private,
)

DEFAULT_IDENTITY_FILENAME = "relay_identity.json"
RELAY_RUNTIME_CONFIG_KEY = "relay_runtime_config"
MAX_SERVER_ID_BYTES = 256


class RelayIdentity(BaseModel):
    """持久化至 data/relay_identity.json 的守护进程中转静态身份记录。"""

    server_id: str = Field(..., description="在 Relay 服务注册的唯一路由标识")
    public_key_b64: str = Field(..., description="32 字节 X25519 静态公钥的标准带填充 Base64 编码")
    secret_key_enc: str = Field(..., description="经本地 Fernet 主密钥加密保存的 32 字节 X25519 私钥密文")
    created_at: int = Field(..., description="首次创建 Unix 时间戳（秒）")
    rotated_at: int = Field(..., description="最近一次身份或密钥轮换 Unix 时间戳（秒）")


class RelayRuntimeConfig(BaseModel):
    """融合环境变量基线与 SQLite 热覆写后的有效 Relay 运行配置。"""

    enabled: bool = Field(default=False, description="是否启用 Relay 公网 E2EE 中转")
    endpoint: str = Field(default="", description="规范化后的 Relay 服务地址（不含协议头与尾斜杠）")
    use_tls: bool = Field(default=True, description="连接 Relay 时是否使用 wss:// TLS 加密")
    server_id: str = Field(default="", description="在 Relay 注册的唯一 serverId")
    protocol_version: Literal["1", "2"] = Field(default="2", description="Relay 协议版本")
    require_protected_mode: bool = Field(
        default=True,
        description="是否强制要求 Noise_NK protected 安全模式，拒绝降级 legacy",
    )
    auth_secret: str = Field(default="", description="连接私有 Traveler-relay 节点时的可选接入密钥")


def _validate_server_id(server_id: str) -> str:
    """校验并清洗 server_id，确保非空且 UTF-8 字节长度不超过 256。"""
    cleaned = server_id.strip()
    if not cleaned:
        raise ValueError("server_id 不能为空")
    if len(cleaned.encode("utf-8")) > MAX_SERVER_ID_BYTES:
        raise ValueError(f"server_id UTF-8 字节长度不能超过 {MAX_SERVER_ID_BYTES}")
    return cleaned


def _generate_server_id() -> str:
    """生成默认格式为 srv_<24位小写hex> 的唯一 server_id。"""
    return f"srv_{secrets.token_hex(12)}"


def _strip_trailing_ws_path(path: str) -> str:
    """移除末尾多余斜杠及重复的 /ws 端点后缀，保留可能存在的反向代理子路径前缀。"""
    trimmed = path.rstrip("/")
    if trimmed == "/ws":
        return ""
    if trimmed.endswith("/ws"):
        return trimmed[:-3].rstrip("/")
    return trimmed


def normalize_relay_endpoint(endpoint: str, use_tls: bool | None = None) -> tuple[str, bool]:
    """规范化 Relay 服务地址并自动推导是否启用 TLS。

    支持以下常见用户输入形式：
    - wss://relay.example.com / wss://relay.example.com:443/ws -> ("relay.example.com:443", True)
    - ws://127.0.0.1:4000 / ws://127.0.0.1:4000/ws -> ("127.0.0.1:4000", False)
    - https://relay.example.com / http://127.0.0.1:4000 -> 同样推导 True / False
    - relay.example.com / 127.0.0.1:4000 -> 沿用传入 use_tls（未传时默认 True）
    """
    raw = (endpoint or "").strip()
    default_tls = True if use_tls is None else bool(use_tls)
    if not raw:
        return "", default_tls

    if any(ch.isspace() for ch in raw):
        raise ValueError("Relay 地址不能包含空白字符")

    resolved_tls = default_tls
    if "://" in raw:
        parsed = urlsplit(raw)
        scheme = parsed.scheme.lower()
        if scheme in ("wss", "https"):
            resolved_tls = True
        elif scheme in ("ws", "http"):
            resolved_tls = False
        else:
            raise ValueError(f"不支持的 Relay 协议头: {scheme}")
    else:
        parsed = urlsplit(f"wss://{raw}")

    if not parsed.netloc:
        raise ValueError(f"非法的 Relay 服务地址: {endpoint!r}")

    cleaned_path = _strip_trailing_ws_path(parsed.path)
    clean_endpoint = f"{parsed.netloc}{cleaned_path}"
    return clean_endpoint, resolved_tls


def build_relay_ws_url(endpoint: str, use_tls: bool) -> str:
    """构造不带查询参数的完整 Relay WebSocket 端点 URL（ws(s)://.../ws）。"""
    clean_endpoint, resolved_tls = normalize_relay_endpoint(endpoint, use_tls)
    if not clean_endpoint:
        return ""
    scheme = "wss" if resolved_tls else "ws"
    return f"{scheme}://{clean_endpoint}/ws"


class RelayIdentityStore:
    """守护进程静态 Relay 身份管理器：负责自动生成、Fernet 加密落盘、重载与安全轮换。"""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._identity: RelayIdentity | None = None

    @property
    def path(self) -> Path:
        """静态身份 JSON 文件的绝对路径。"""
        return self._settings.data_dir / DEFAULT_IDENTITY_FILENAME

    def _encrypt_private_key(self, raw_private_key: bytes) -> str:
        if len(raw_private_key) != DH_BYTES:
            raise ValueError("X25519 私钥长度必须为 32 字节")
        return self._settings.get_fernet().encrypt(raw_private_key).decode("ascii")

    def _decrypt_private_key(self, secret_key_enc: str) -> bytes:
        raw = self._settings.get_fernet().decrypt(secret_key_enc.encode("ascii"))
        if len(raw) != DH_BYTES:
            raise ValueError("解密后的 X25519 私钥长度非法")
        return raw

    def _write_identity(self, identity: RelayIdentity) -> None:
        """以原子替换方式持久化身份文件，避免写盘中途断电损坏。"""
        target = self.path
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = target.with_name(f"{target.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
        payload = json.dumps(identity.model_dump(), ensure_ascii=False, indent=2) + "\n"
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, target)
        if os.name != "nt":
            try:
                os.chmod(target, 0o600)
            except OSError:
                pass

    def _validate_loaded_identity(self, identity: RelayIdentity) -> RelayIdentity:
        """校验从磁盘加载的身份文件：验证 server_id、公钥规范性及私钥加解密一致性。"""
        _validate_server_id(identity.server_id)
        expected_pub = validate_x25519_public_key_b64(identity.public_key_b64)
        raw_sk = self._decrypt_private_key(identity.secret_key_enc)
        derived_pub = x25519_public_from_private(raw_sk)
        if derived_pub != expected_pub:
            raise ValueError("relay_identity.json 中的公钥与加密私钥不匹配")
        return identity

    def load_or_create(self) -> RelayIdentity:
        """读取已有静态身份；若文件不存在则自动生成 X25519 密钥对与 server_id 并加密落盘。"""
        if self.path.exists():
            raw_data = json.loads(self.path.read_text(encoding="utf-8"))
            identity = self._validate_loaded_identity(RelayIdentity.model_validate(raw_data))
            self._identity = identity
            return identity

        env_server_id = str(getattr(self._settings, "relay_server_id", "") or "").strip()
        server_id = _validate_server_id(env_server_id) if env_server_id else _generate_server_id()

        raw_sk, raw_pk = generate_x25519_keypair()
        public_key_b64 = base64.b64encode(raw_pk).decode("ascii")
        validate_x25519_public_key_b64(public_key_b64)
        secret_key_enc = self._encrypt_private_key(raw_sk)

        now = int(time.time())
        identity = RelayIdentity(
            server_id=server_id,
            public_key_b64=public_key_b64,
            secret_key_enc=secret_key_enc,
            created_at=now,
            rotated_at=now,
        )
        self._write_identity(identity)
        self._identity = identity
        return identity

    def get_identity(self) -> RelayIdentity:
        """返回当前缓存的静态身份，尚未加载时自动触发 load_or_create。"""
        if self._identity is None:
            return self.load_or_create()
        return self._identity

    def get_private_key_bytes(self) -> bytes:
        """解密并返回 32 字节原始 X25519 静态私钥。"""
        identity = self.get_identity()
        return self._decrypt_private_key(identity.secret_key_enc)

    def get_public_key_bytes(self) -> bytes:
        """返回 32 字节原始 X25519 静态公钥。"""
        identity = self.get_identity()
        return validate_x25519_public_key_b64(identity.public_key_b64)

    def get_public_key_b64(self) -> str:
        """返回标准带填充 Base64 编码的 X25519 静态公钥。"""
        return self.get_identity().public_key_b64

    def set_server_id(self, server_id: str) -> RelayIdentity:
        """更新并持久化静态身份中的 server_id。"""
        cleaned = _validate_server_id(server_id)
        current = self.get_identity()
        if current.server_id == cleaned:
            return current
        updated = current.model_copy(
            update={
                "server_id": cleaned,
                "rotated_at": int(time.time()),
            }
        )
        self._write_identity(updated)
        self._identity = updated
        return updated

    def rotate(
        self,
        *,
        rotate_server_id: bool = True,
        rotate_keypair: bool = True,
    ) -> RelayIdentity:
        """按需轮换 server_id 与/或静态 X25519 密钥对，用于安全吊销已泄露的配对码。"""
        current = self.get_identity()
        if not rotate_server_id and not rotate_keypair:
            return current

        updates: dict[str, Any] = {"rotated_at": int(time.time())}
        if rotate_server_id:
            updates["server_id"] = _generate_server_id()
        if rotate_keypair:
            raw_sk, raw_pk = generate_x25519_keypair()
            public_key_b64 = base64.b64encode(raw_pk).decode("ascii")
            validate_x25519_public_key_b64(public_key_b64)
            updates["public_key_b64"] = public_key_b64
            updates["secret_key_enc"] = self._encrypt_private_key(raw_sk)

        updated = current.model_copy(update=updates)
        self._write_identity(updated)
        self._identity = updated
        return updated


def _apply_config_patch(base: dict[str, Any], patch: dict[str, Any]) -> RelayRuntimeConfig:
    """将部分更新字典安全合并至配置基线，并规范化 endpoint/use_tls 与 server_id。"""
    merged = dict(base)
    valid_fields = set(RelayRuntimeConfig.model_fields.keys())

    # 先应用非 endpoint/use_tls/server_id 的常规字段
    for key, value in patch.items():
        if key not in valid_fields or value is None:
            continue
        if key in ("endpoint", "use_tls", "server_id"):
            continue
        merged[key] = value

    # 处理 endpoint 与 use_tls 的联动规范化
    has_endpoint = "endpoint" in patch and patch["endpoint"] is not None
    has_use_tls = "use_tls" in patch and patch["use_tls"] is not None
    if has_endpoint:
        raw_ep = str(patch["endpoint"])
        fallback_tls = bool(patch["use_tls"]) if has_use_tls else bool(merged.get("use_tls", True))
        clean_ep, resolved_tls = normalize_relay_endpoint(raw_ep, fallback_tls)
        merged["endpoint"] = clean_ep
        merged["use_tls"] = resolved_tls
    elif has_use_tls:
        merged["use_tls"] = bool(patch["use_tls"])

    # 处理 server_id 清洗与长度校验（允许在 patch 中暂为空串以交由调用方回退）
    if "server_id" in patch and patch["server_id"] is not None:
        raw_sid = str(patch["server_id"]).strip()
        if raw_sid and len(raw_sid.encode("utf-8")) > MAX_SERVER_ID_BYTES:
            raise ValueError(f"server_id UTF-8 字节长度不能超过 {MAX_SERVER_ID_BYTES}")
        merged["server_id"] = raw_sid

    return RelayRuntimeConfig.model_validate(merged)


async def load_effective_relay_config(
    settings: Settings,
    repo: Repository,
    identity_store: RelayIdentityStore,
) -> RelayRuntimeConfig:
    """加载有效 Relay 运行配置：以 Settings 基线起步，合并 SQLite app_settings 覆写项。"""
    base_ep_raw = str(getattr(settings, "relay_endpoint", "") or "")
    base_use_tls_raw = bool(getattr(settings, "relay_use_tls", True))
    base_ep, base_use_tls = normalize_relay_endpoint(base_ep_raw, base_use_tls_raw)

    base_dict: dict[str, Any] = {
        "enabled": bool(getattr(settings, "relay_enabled", False)),
        "endpoint": base_ep,
        "use_tls": base_use_tls,
        "server_id": str(getattr(settings, "relay_server_id", "") or "").strip(),
        "protocol_version": "2",
        "require_protected_mode": bool(getattr(settings, "relay_require_protected_mode", True)),
        "auth_secret": str(getattr(settings, "relay_auth_secret", "") or ""),
    }

    stored_override = await repo.get_app_setting(RELAY_RUNTIME_CONFIG_KEY)
    if isinstance(stored_override, dict):
        override_copy = dict(stored_override)
        raw_secret = override_copy.get("auth_secret")
        if isinstance(raw_secret, str) and raw_secret.startswith("enc:"):
            enc_payload = raw_secret[4:].strip()
            if enc_payload:
                try:
                    override_copy["auth_secret"] = (
                        settings.get_fernet().decrypt(enc_payload.encode("ascii")).decode("utf-8")
                    )
                except Exception:
                    # 主密钥变更无法解密旧覆写时安全回退至环境变量基线
                    override_copy.pop("auth_secret", None)
        effective = _apply_config_patch(base_dict, override_copy)
    else:
        effective = RelayRuntimeConfig.model_validate(base_dict)

    if not effective.server_id:
        effective = effective.model_copy(update={"server_id": identity_store.get_identity().server_id})

    return effective


async def save_relay_runtime_config(
    repo: Repository,
    patch: dict[str, Any],
    current: RelayRuntimeConfig,
    *,
    fernet: Any | None = None,
) -> RelayRuntimeConfig:
    """将局部配置变更合并至当前配置，并将敏感 auth_secret 加密后持久化至 SQLite app_settings。"""
    updated = _apply_config_patch(current.model_dump(), patch)
    to_store = updated.model_dump()
    plain_secret = str(to_store.get("auth_secret") or "")
    if plain_secret and fernet is not None and not plain_secret.startswith("enc:"):
        enc_token = fernet.encrypt(plain_secret.encode("utf-8")).decode("ascii")
        to_store["auth_secret"] = f"enc:{enc_token}"
    await repo.set_app_setting(RELAY_RUNTIME_CONFIG_KEY, to_store)
    return updated
