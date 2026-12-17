"""全局配置与工作区初始化测试。"""

from __future__ import annotations

import json
from pathlib import Path

from app.config import Settings


def test_workspace_layout_and_fernet(tmp_path: Path) -> None:
    """验证 MainWorkSpace 目录初始化与 Fernet 本地密钥持久化加解密。"""
    workspace = tmp_path / "MainWorkSpace"
    settings = Settings(workspace_dir=workspace, secret_key="")
    settings.ensure_workspace_layout()

    assert settings.data_dir.is_dir()
    assert settings.media_dir.is_dir()
    assert settings.global_skills_dir.is_dir()
    assert settings.cards_dir.is_dir()
    assert settings.mcp_config_path.is_file()
    assert json.loads(settings.mcp_config_path.read_text(encoding="utf-8")) == {"mcpServers": {}}

    fernet1 = settings.get_fernet()
    assert settings.master_key_path.is_file()

    token = fernet1.encrypt(b"sk-test-secret-123")
    # 重新实例化后应复用磁盘中的主密钥并正确解密
    settings_reloaded = Settings(workspace_dir=workspace, secret_key="")
    fernet2 = settings_reloaded.get_fernet()
    assert fernet2.decrypt(token) == b"sk-test-secret-123"


def test_fernet_with_custom_secret(tmp_path: Path) -> None:
    """验证显式提供自定义字符串密钥时能稳定派生 Fernet 密钥。"""
    settings = Settings(workspace_dir=tmp_path / "ws", secret_key="my-custom-passphrase")
    f = settings.get_fernet()
    token = f.encrypt(b"api-key-xyz")
    assert f.decrypt(token) == b"api-key-xyz"
