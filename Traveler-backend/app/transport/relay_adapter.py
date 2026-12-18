"""预留的 paseo-relay E2EE 通道抽象与空壳适配器（当前里程碑暂不启用真实中转）。"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any, Literal, Protocol, runtime_checkable

from pydantic import BaseModel, Field

TransportKind = Literal["direct_ws", "relay_e2ee"]
RelaySecurityMode = Literal["legacy_nacl", "protected_noise_nk"]

# 与 paseo-relay v2 数据通道帧上限对齐（32 MiB - 14 bytes）
DEFAULT_RELAY_MAX_FRAME_BYTES = 32 * 1024 * 1024 - 14


@runtime_checkable
class OutboundChannel(Protocol):
    """仅出站客户端通道协议，用于向后兼容只实现发送接口的既有测试 Mock。"""

    channel_id: str
    transport_kind: TransportKind
    max_frame_bytes: int

    async def send_json(self, payload: dict[str, Any]) -> None:
        """向客户端发送一条 JSON 文本消息。"""
        ...

    async def send_bytes(self, data: bytes) -> None:
        """向客户端发送一条二进制帧。"""
        ...

    async def close(self, code: int = 1000, reason: str = "") -> None:
        """优雅关闭通道。"""
        ...

    def is_open(self) -> bool:
        """返回当前通道是否仍处于可写打开状态。"""
        ...


@runtime_checkable
class ClientChannel(OutboundChannel, Protocol):
    """直连 WebSocket 与未来 Relay 解密通道的统一双向抽象，彻底隔离业务与传输层。"""

    async def receive_json(self) -> dict[str, Any]:
        """从客户端接收一条入站 JSON 文本消息。"""
        ...


class RelayConfig(BaseModel):
    """未来对接 paseo-relay 的运行配置模型（默认禁用）。"""

    enabled: bool = Field(default=False, description="是否启用 paseo-relay 公网 E2EE 中转")
    endpoint: str = Field(default="", description="Relay 服务地址（如 relay.example.com:443）")
    use_tls: bool = Field(default=True, description="是否使用 wss:// 加密连接")
    server_id: str = Field(default="", description="当前守护进程在 Relay 注册的唯一 serverId")
    protocol_version: Literal["1", "2"] = Field(default="2", description="paseo-relay 协议版本")
    require_protected_mode: bool = Field(
        default=True,
        description="是否强制要求 Noise_NK protected 模式，禁止降级至无防重放 legacy NaCl Box",
    )


class SecureChannelCodec(Protocol):
    """面向未来 E2EE 通道的加解密编解码协议（兼容 legacy NaCl Box 与 protected Noise_NK）。"""

    mode: RelaySecurityMode

    def encrypt(self, data: str | bytes) -> tuple[bool, str | bytes]:
        """加密业务帧，返回 (is_binary_frame, wire_payload)。"""
        ...

    def decrypt(self, is_binary: bool, data: str | bytes) -> str | bytes:
        """解密来自 Relay 的线缆帧，返回原始文本或二进制载荷。"""
        ...


class RelayAdapter:
    """paseo-relay 空壳适配器：固化生命周期与通道注入契约，待后续里程碑接入 PyNaCl / Noise_NK。"""

    def __init__(self, config: RelayConfig | None = None) -> None:
        self.config = config or RelayConfig()
        self._running = False

    @property
    def is_running(self) -> bool:
        """返回适配器运行状态。"""
        return self._running

    async def start(
        self,
        on_client_channel: Callable[[ClientChannel], Awaitable[None]],
    ) -> None:
        """启动中转控制通道监听；未启用时安全跳过，误启用则显式报错提示边界。"""
        _ = on_client_channel
        if not self.config.enabled:
            self._running = False
            return
        raise NotImplementedError(
            "paseo-relay 端到端加密中转适配器仅在当前版本预留接口，尚未启用真实连接"
        )

    async def stop(self) -> None:
        """停止中转适配器并释放资源。"""
        self._running = False
