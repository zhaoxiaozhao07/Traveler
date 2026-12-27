"""全局运行配置管理模块。"""

from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path

from cryptography.fernet import Fernet
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


def _default_workspace_dir() -> Path:
    """推导默认运行时主工作区目录，避免随启动 cwd 漂移产生分裂数据库。

    优先级：
    1. 已存在的 Traveler-backend/MainWorkSpace（向后兼容既有本地运行实例）；
    2. 否则锚定至 Monorepo 根目录下的 Traveler/workspace。
    """
    backend_root = Path(__file__).resolve().parents[1]
    legacy_dir = backend_root / "MainWorkSpace"
    if legacy_dir.exists():
        return legacy_dir
    return backend_root.parent / "workspace"


class Settings(BaseSettings):
    """后端服务全局运行配置，支持通过环境变量（RP_ 前缀）与 .env 文件注入。"""

    model_config = SettingsConfigDict(
        env_prefix="RP_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    host: str = Field(default="127.0.0.1", description="HTTP/WS 服务监听地址")
    port: int = Field(default=8000, description="HTTP/WS 服务监听端口")
    workspace_dir: Path = Field(
        default_factory=_default_workspace_dir,
        description="运行时主工作区根目录（含 data/media/Skills/CharacterCards）",
    )
    auth_token: str = Field(default="", description="接口与 WebSocket 鉴权令牌，留空则关闭鉴权")
    secret_key: str = Field(
        default="",
        description="本地加密主密钥（用于 providers.api_key_enc），留空则自动生成并持久化",
    )
    log_level: str = Field(default="INFO", description="全局日志级别")
    enable_scheduler: bool = Field(default=True, description="是否在应用启动时启用空闲后台调度循环")

    # Traveler-relay / paseo-relay 中转配置
    relay_enabled: bool = Field(default=False, description="是否启用 paseo-relay 公网 E2EE 中转")
    relay_endpoint: str = Field(default="", description="paseo-relay 服务端点地址")
    relay_use_tls: bool = Field(default=True, description="连接 paseo-relay 时是否启用 TLS")
    relay_server_id: str = Field(default="", description="在 paseo-relay 注册的唯一 serverId")
    relay_require_protected_mode: bool = Field(
        default=True,
        description="是否强制要求 Noise_NK protected 模式",
    )
    relay_auth_secret: str = Field(
        default="",
        description="连接私有 Traveler-relay 时的可选接入密钥",
    )

    # 脚本沙箱与工具护栏默认值
    script_timeout_seconds: int = Field(default=90, description="Skill 脚本默认执行超时时间（秒）")
    script_max_output_bytes: int = Field(default=16384, description="脚本 stdout/stderr 最大截断字节数")

    # 检索与多媒体冷却默认值
    fts_recall_max_tokens: int = Field(default=3600, description="MainAgent 被动世界书召回 Token 上限")
    fts_recall_top_k: int = Field(default=8, description="MainAgent 被动世界书单轮最大召回条目数")
    fts_recall_dedup_window_turns: int = Field(
        default=8, description="MainAgent 世界书状态锚点滑动去重冷却窗口轮数"
    )
    default_image_cooldown_turns: int = Field(default=5, description="MainAgent 自主生图软冷却最小间隔轮次")
    default_image_cooldown_minutes: int = Field(default=15, description="MainAgent 自主生图软冷却最小间隔分钟")
    allow_tun_fake_ip: bool = Field(
        default=True,
        description="远程图片 SSRF 域名解析校验是否兼容本地 TUN 透明代理 Fake-IP 网段（198.18.0.0/15 与 fc00::/18）",
    )

    # 离线做梦、请求超时与调度默认配置
    default_dream_cron: str = Field(default="0 2 * * *", description="全局默认 Dreamer 每日执行 Cron")
    scheduler_poll_interval_seconds: float = Field(default=5.0, description="调度器轮询数据库间隔（秒）")
    llm_timeout_seconds: float = Field(
        default=300.0, description="LLM 单次流式/补全请求默认超时时间（秒）"
    )
    state_agent_timeout_seconds: float = Field(
        default=120.0, description="独立状态结算器 StateAgent 单轮超时时间（秒）"
    )

    @property
    def resolved_workspace_dir(self) -> Path:
        """返回解析后的绝对工作区路径。"""
        return self.workspace_dir.expanduser().resolve()

    @property
    def data_dir(self) -> Path:
        """SQLite 数据库与内部状态目录。"""
        return self.resolved_workspace_dir / "data"

    @property
    def db_path(self) -> Path:
        """SQLite 主数据库文件路径。"""
        return self.data_dir / "app.db"

    @property
    def media_dir(self) -> Path:
        """全局多媒体资产根目录（不进 Git）。"""
        return self.resolved_workspace_dir / "media"

    @property
    def global_skills_dir(self) -> Path:
        """全局共享技能目录（对所有 Agent 只读）。"""
        return self.resolved_workspace_dir / "Skills"

    @property
    def cards_dir(self) -> Path:
        """角色卡工作区根目录。"""
        return self.resolved_workspace_dir / "CharacterCards"

    @property
    def gallery_dir(self) -> Path:
        """已上传酒馆原卡（PNG/JSON/.charx）画廊归档目录。"""
        return self.resolved_workspace_dir / "gallery"

    @property
    def mcp_config_path(self) -> Path:
        """外部 MCP Server 注册配置文件路径。"""
        return self.resolved_workspace_dir / "mcp_servers.json"

    @property
    def master_key_path(self) -> Path:
        """自动生成的本地对称加密主密钥文件路径。"""
        return self.data_dir / ".master.key"

    def ensure_workspace_layout(self) -> None:
        """初始化运行时主工作区的标准目录结构与默认配置文件。"""
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.media_dir.mkdir(parents=True, exist_ok=True)
        self.global_skills_dir.mkdir(parents=True, exist_ok=True)
        self.cards_dir.mkdir(parents=True, exist_ok=True)
        self.gallery_dir.mkdir(parents=True, exist_ok=True)
        if not self.mcp_config_path.exists():
            default_mcp = {"mcpServers": {}}
            self.mcp_config_path.write_text(
                json.dumps(default_mcp, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )

    def get_fernet(self) -> Fernet:
        """获取用于加解密供应商 API Key 的 Fernet 实例。"""
        if self.secret_key:
            raw_bytes = self.secret_key.encode("utf-8")
            # 若用户直接提供合法 44 字节 urlsafe-base64 Fernet key 则直接使用，否则派生 32 字节密钥
            try:
                return Fernet(raw_bytes)
            except Exception:
                derived = base64.urlsafe_b64encode(hashlib.sha256(raw_bytes).digest())
                return Fernet(derived)

        self.data_dir.mkdir(parents=True, exist_ok=True)
        if self.master_key_path.exists():
            key_bytes = self.master_key_path.read_bytes().strip()
            return Fernet(key_bytes)

        key_bytes = Fernet.generate_key()
        self.master_key_path.write_bytes(key_bytes)
        if os.name != "nt":
            try:
                os.chmod(self.master_key_path, 0o600)
            except OSError:
                pass
        return Fernet(key_bytes)
