"""异步多媒体生图影子 Worker：执行卡片级软冷却、SSRF/LFI 防护、文本先行占位与后台落盘回填。"""

from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import logging
import os
import re
import socket
import tempfile
import time
from collections.abc import Callable
from contextlib import nullcontext
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

import httpx

from app.config import Settings
from app.db.models import (
    ImageGenConfig,
    MediaAssetRecord,
    has_effective_reference_image,
    new_uuid7,
    now_ts,
)
from app.db.repositories import Repository
from app.llm.utils import get_default_ssl_context
from app.sandbox.image_schema import (
    detect_image_input_params,
    detect_strength_param,
    ensure_required_negative_prompt,
    pick_reference_param_for_source,
)
from app.sandbox.mcp_hub import MCPHub
from app.transport.ws_manager import WSManager

logger = logging.getLogger(__name__)

_MIME_EXT_MAP: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}

_DATA_URI_RE = re.compile(
    r"data:(image/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)",
    re.IGNORECASE,
)
_HTTP_URL_RE = re.compile(r"https?://[^\s<>\"')\]`]+", re.IGNORECASE)

DEFAULT_MEDIA_MAX_RETRIES = 2
DEFAULT_MEDIA_RETRY_DELAYS: tuple[float, ...] = (3.0, 8.0)

# 单张图片允许的最大字节数（20MB），防 OOM 与磁盘耗尽
MAX_MEDIA_IMAGE_BYTES = 20 * 1024 * 1024
# 远程图片下载最大允许重定向跳数
MAX_IMAGE_REDIRECTS = 5
# 显式拦截的敏感内部/云元数据主机名
_BLOCKED_HOSTNAMES: frozenset[str] = frozenset(
    {
        "localhost",
        "localhost.localdomain",
        "ip6-localhost",
        "ip6-loopback",
        "metadata.google.internal",
        "metadata.goog",
        "metadata",
        "instance-data",
    }
)
# 显式拦截的 IPv4 / IPv6 敏感网段（含回环、私网、链路本地、云元数据、CGNAT、IPv6 ULA）
_BLOCKED_IP_NETWORKS: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...] = (
    ipaddress.ip_network("0.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("100.64.0.0/10"),  # CGNAT（含 100.100.100.200 阿里云元数据）
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),  # 链路本地与 169.254.169.254 云元数据
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("224.0.0.0/4"),
    ipaddress.ip_network("240.0.0.0/4"),
    ipaddress.ip_network("::/128"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),  # IPv6 ULA（含 fd00:ec2::254）
    ipaddress.ip_network("fe80::/10"),  # IPv6 链路本地
    ipaddress.ip_network("ff00::/8"),
)
# Clash / Mihomo / Sing-box / Surge 等本地 TUN 透明代理默认 Fake-IP 网段（仅允许公网域名 DNS 解析命中）
_TUN_FAKE_IPV4_NET = ipaddress.ip_network("198.18.0.0/15")
_TUN_FAKE_IPV6_NET = ipaddress.ip_network("fc00::/18")
# 显式排除 TUN 虚拟网卡自身常用的本机网关与内置 DNS 监听地址，防止通过恶意域名探测本机代理管理端口
_TUN_RESERVED_GATEWAY_IPS: frozenset[ipaddress.IPv4Address | ipaddress.IPv6Address] = frozenset(
    {
        ipaddress.ip_address("198.18.0.0"),
        ipaddress.ip_address("198.18.0.1"),
        ipaddress.ip_address("198.18.0.2"),
        ipaddress.ip_address("198.19.255.255"),
        ipaddress.ip_address("fc00::"),
        ipaddress.ip_address("fc00::1"),
        ipaddress.ip_address("fc00::2"),
    }
)


def _validate_media_card_id(card_id: str) -> str:
    """校验角色卡 ID，阻断路径分隔符、目录穿越与控制字符。"""
    cleaned = (card_id or "").strip()
    if (
        not cleaned
        or cleaned in (".", "..")
        or "/" in cleaned
        or "\\" in cleaned
        or ":" in cleaned
        or "\x00" in cleaned
    ):
        raise ValueError(f"非法的角色卡标识: {card_id!r}")
    return cleaned


def _detect_magic_image_mime(data: bytes) -> str | None:
    """严格根据二进制文件魔数判定真实图片 MIME 类型；非 PNG/JPEG/WEBP/GIF 返回 None。"""
    if not data:
        return None
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    return None


def _detect_image_mime(data: bytes, fallback: str | None = None) -> str:
    """强制依据图片魔数判定 MIME；非真实图片二进制直接抛错拒绝落盘。"""
    _ = fallback
    magic = _detect_magic_image_mime(data)
    if magic is None:
        raise ValueError("拒绝非真实图片数据：文件魔数不匹配 PNG/JPEG/WEBP/GIF")
    return magic


def _ensure_valid_image_bytes(data: bytes, *, max_bytes: int = MAX_MEDIA_IMAGE_BYTES) -> tuple[bytes, str]:
    """校验图片大小上限与真实文件魔数，返回 (data, mime_type)。"""
    if not data:
        raise ValueError("图片二进制数据为空")
    if len(data) > max_bytes:
        raise ValueError(f"图片体积超过上限（{len(data)} > {max_bytes} 字节）")
    mime_type = _detect_magic_image_mime(data)
    if mime_type is None:
        raise ValueError("拒绝落盘：数据魔数不是受支持的真实图片格式（仅支持 PNG/JPEG/WEBP/GIF）")
    return data, mime_type


def is_tun_fake_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """判定 IP 是否属于 Clash / Mihomo / Sing-box 等 TUN 透明代理常用 Fake-IP 虚拟映射池（排除本机网关位）。"""
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        return is_tun_fake_ip(ip_obj.ipv4_mapped)
    if ip_obj in _TUN_RESERVED_GATEWAY_IPS:
        return False
    if isinstance(ip_obj, ipaddress.IPv4Address):
        return ip_obj in _TUN_FAKE_IPV4_NET
    return ip_obj in _TUN_FAKE_IPV6_NET


def is_blocked_ip(
    ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address,
    *,
    allow_tun_fake_ip: bool = False,
) -> bool:
    """判定目标 IP 是否属于回环、私网、链路本地、云元数据、CGNAT 或 IPv6 ULA/mapped 禁区。

    当 allow_tun_fake_ip=True（仅用于已通过后缀校验的外部公网域名 DNS 解析结果）时，
    放行本地 TUN 代理分配的 Fake-IP（198.18.0.0/15 与 fc00::/18，排除本机网关保留地址）。
    """
    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj.ipv4_mapped is not None:
            return is_blocked_ip(ip_obj.ipv4_mapped, allow_tun_fake_ip=allow_tun_fake_ip)
        if ip_obj.sixtofour is not None and is_blocked_ip(ip_obj.sixtofour):
            return True
        if ip_obj.teredo is not None:
            server_ip, client_ip = ip_obj.teredo
            if is_blocked_ip(server_ip) or is_blocked_ip(client_ip):
                return True

    if allow_tun_fake_ip and is_tun_fake_ip(ip_obj):
        return False

    if (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
        or not ip_obj.is_global
    ):
        return True

    for net in _BLOCKED_IP_NETWORKS:
        if ip_obj.version == net.version and ip_obj in net:
            return True
    return False


def validate_reference_image_url_static(url: str) -> str:
    """静态校验参考图外部链接的协议、主机名与字面量 IP（不发起阻塞 DNS，用于配置入口防 SSRF）。"""
    cleaned = (url or "").strip()
    if not cleaned:
        raise ValueError("参考图链接不能为空")
    parsed = urlparse(cleaned)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise PermissionError(f"参考图链接仅允许 http/https 协议，收到: {scheme or '无'}")

    hostname = (parsed.hostname or "").strip().lower().rstrip(".")
    if not hostname:
        raise PermissionError("参考图链接缺少合法主机名")
    if (
        hostname in _BLOCKED_HOSTNAMES
        or hostname.endswith(".localhost")
        or hostname.endswith(".local")
        or hostname.endswith(".internal")
        or hostname.endswith(".lan")
        or hostname.endswith(".home.arpa")
    ):
        raise PermissionError(f"SSRF 防护拦截敏感内部主机名: {hostname}")

    try:
        ip_literal = ipaddress.ip_address(hostname)
    except ValueError:
        ip_literal = None
    if ip_literal is not None and is_blocked_ip(ip_literal, allow_tun_fake_ip=False):
        raise PermissionError(f"SSRF 防护拦截非公网目标地址: {ip_literal}")
    return cleaned


async def _validate_remote_image_url(url: str, *, allow_tun_fake_ip: bool = True) -> None:
    """SSRF 防护：校验协议、主机名与 DNS 解析后的全部 IP 地址均属于公网安全地址（可选兼容 TUN Fake-IP）。"""
    cleaned = validate_reference_image_url_static(url)
    parsed = urlparse(cleaned)
    scheme = (parsed.scheme or "").lower()
    hostname = (parsed.hostname or "").strip().lower().rstrip(".")

    # 1. 若主机名本身是 IP 字面量，静态校验阶段已完成严格公网网段核查（不放行字面量 Fake-IP）
    try:
        ipaddress.ip_address(hostname)
        return
    except ValueError:
        pass

    # 2. 对外部域名执行真实 DNS 解析，确保所有解析出的 IPv4/IPv6 地址均不在禁区
    port = parsed.port or (443 if scheme == "https" else 80)
    loop = asyncio.get_running_loop()
    try:
        addr_infos = await loop.getaddrinfo(
            hostname,
            port,
            family=socket.AF_UNSPEC,
            type=socket.SOCK_STREAM,
        )
    except OSError as exc:
        raise RuntimeError(f"图片链接域名解析失败 ({hostname}): {exc}") from exc

    if not addr_infos:
        raise RuntimeError(f"图片链接域名未解析出任何地址: {hostname}")

    for _family, _socktype, _proto, _canonname, sockaddr in addr_infos:
        raw_ip = str(sockaddr[0]).split("%", 1)[0]
        try:
            resolved_ip = ipaddress.ip_address(raw_ip)
        except ValueError as exc:
            raise PermissionError(f"无法识别解析结果地址: {raw_ip}") from exc
        if is_blocked_ip(resolved_ip, allow_tun_fake_ip=allow_tun_fake_ip):
            raise PermissionError(f"SSRF 防护拦截解析到内网/保留地址的域名: {hostname} -> {resolved_ip}")


def _atomic_write_bytes_sync(abs_path: Path, data: bytes) -> None:
    """在同目录创建临时文件并刷盘后原子替换，避免半截文件损坏。"""
    abs_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=str(abs_path.parent),
            prefix=f".{abs_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as fp:
            tmp_path = Path(fp.name)
            fp.write(data)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(str(tmp_path), str(abs_path))
        tmp_path = None
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def resolve_card_image_cooldown_policy(
    config: ImageGenConfig | None,
) -> tuple[bool, int | None]:
    """根据单卡生图策略推导冷却行为，返回 (bypass_cooldown, override_min_turns)。

    规则：
    - 若单卡显式配置了 cooldown_turns == 0，跳过冷却；
    - 若单卡显式配置了 cooldown_turns > 0，按该单卡轮次间隔严格控制；
    - 若未显式指定 cooldown_turns：every_turn 模式下默认跳过冷却，auto 模式沿用全局默认（5 轮或 15 分钟）。
    """
    if config is None:
        return False, None
    if config.cooldown_turns is not None:
        if config.cooldown_turns <= 0:
            return True, 0
        return False, int(config.cooldown_turns)
    if config.mode == "every_turn":
        return True, 0
    return False, None


class MediaWorker:
    """负责 MainAgent 自主生图与 Heartbeat 配图的冷却校验、安全下载落盘与异步状态回填。"""

    def __init__(
        self,
        *,
        settings: Settings,
        repo: Repository,
        mcp_hub: MCPHub,
        ws_manager: WSManager,
        http_client: httpx.AsyncClient | None = None,
        max_retries: int = DEFAULT_MEDIA_MAX_RETRIES,
        retry_delays: tuple[float, ...] = DEFAULT_MEDIA_RETRY_DELAYS,
        card_lock_provider: Callable[[str], Any] | None = None,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.mcp_hub = mcp_hub
        self.ws_manager = ws_manager
        self._http_client = http_client
        self._max_retries = max(0, int(max_retries))
        self._retry_delays = retry_delays
        self._card_lock_provider = card_lock_provider
        self._tasks: set[asyncio.Task[None]] = set()
        self._card_tasks: dict[str, set[asyncio.Task[None]]] = {}

    def set_card_lock_provider(self, provider: Callable[[str], Any]) -> None:
        """绑定单卡互斥锁提供器（由 TurnOrchestrator 初始化时自动注入）。"""
        self._card_lock_provider = provider

    def _get_card_lock_context(self, card_id: str) -> Any:
        """获取指定角色卡的异步互斥锁上下文；未绑定时回退无锁空上下文。"""
        if self._card_lock_provider is not None:
            return self._card_lock_provider(card_id)
        return nullcontext()

    async def check_cooldown(
        self,
        card_id: str,
        *,
        override_min_turns: int | None = None,
    ) -> tuple[bool, str]:
        """校验卡片级生图软冷却（支持单卡自定义轮次间隔，默认至少间隔 5 轮或 15 分钟）。"""
        if override_min_turns is not None and override_min_turns <= 0:
            return True, "ok"

        latest = await self.repo.get_latest_generated_media(card_id)
        if latest is None:
            return True, "ok"

        turns_since = await self.repo.count_turns_after_timestamp(card_id, latest.created_at)
        if override_min_turns is not None:
            min_turns = int(override_min_turns)
            if turns_since >= min_turns:
                return True, "ok"
            remaining_turns = max(1, min_turns - turns_since)
            return (
                False,
                f"生图间隔冷却中：按当前角色卡设置需再间隔 {remaining_turns} 轮对话后再次生图。",
            )

        elapsed_sec = max(0, now_ts() - latest.created_at)
        min_sec = self.settings.default_image_cooldown_minutes * 60
        min_turns = self.settings.default_image_cooldown_turns

        if elapsed_sec >= min_sec or turns_since >= min_turns:
            return True, "ok"

        remaining_min = max(1, (min_sec - elapsed_sec + 59) // 60)
        remaining_turns = max(1, min_turns - turns_since)
        return (
            False,
            f"生图冷却中：需再间隔约 {remaining_min} 分钟或 {remaining_turns} 轮对话后才可再次主动配图。",
        )

    async def attach_pending_media_ref_to_turn(
        self,
        *,
        card_id: str,
        turn_id: str,
        media_id: str,
        trace_entry: dict[str, Any] | None = None,
    ) -> bool:
        """在单卡互斥锁下将新增 pending 媒体引用与轨迹安全附挂到既有轮次（用于后置补图兜底）。"""
        if not turn_id or not media_id:
            return False
        lock_ctx = self._get_card_lock_context(card_id)
        async with lock_ctx:
            turn = await self.repo.get_turn(turn_id)
            if turn is None:
                return False

            blocks = list(turn.assistant_content or [])
            already_present = any(
                isinstance(b, dict)
                and b.get("type") == "media_ref"
                and str(b.get("media_id") or "") == media_id
                for b in blocks
            )
            update_fields: dict[str, Any] = {}
            if not already_present:
                blocks.append(
                    {
                        "type": "media_ref",
                        "media_id": media_id,
                        "status": "pending",
                    }
                )
                update_fields["assistant_content"] = blocks

            if trace_entry is not None:
                trace = list(turn.tool_trace or [])
                trace.append(trace_entry)
                update_fields["tool_trace"] = trace

            if update_fields:
                await self.repo.update_turn(turn_id, **update_fields)
                return True
            return False

    async def enqueue_image_generation(
        self,
        *,
        card_id: str,
        turn_id: str | None,
        exposed_tool_name: str,
        arguments: dict[str, Any],
        prompt_summary: str,
        bypass_cooldown: bool = False,
        override_min_turns: int | None = None,
        attach_to_turn: bool = False,
        fallback_trace_entry: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """文本先行核心入口：通过冷却后立即写入 pending 资产、推占位事件并后台执行生图。"""
        cid = _validate_media_card_id(card_id)
        if not bypass_cooldown:
            allowed, reason = await self.check_cooldown(
                cid,
                override_min_turns=override_min_turns,
            )
            if not allowed:
                return {"status": "cooldown", "message": reason}

        media_id = new_uuid7()
        ym = datetime.now().strftime("%Y%m")
        rel_path = f"{cid}/{ym}/{media_id}.png"

        asset = MediaAssetRecord(
            id=media_id,
            card_id=cid,
            turn_id=turn_id,
            mime_type="image/png",
            rel_path=rel_path,
            prompt_used=prompt_summary,
            status="pending",
            created_at=now_ts(),
        )
        await self.repo.create_media_asset(asset)

        if attach_to_turn and turn_id:
            enriched_trace = (
                {**fallback_trace_entry, "media_id": media_id}
                if fallback_trace_entry is not None
                else None
            )
            await self.attach_pending_media_ref_to_turn(
                card_id=cid,
                turn_id=turn_id,
                media_id=media_id,
                trace_entry=enriched_trace,
            )
            await self.ws_manager.emit_sync_event(
                self.repo,
                "turn_updated",
                {
                    "card_id": cid,
                    "turn_id": turn_id,
                    "reason": "fallback_image_enqueued",
                    "media_id": media_id,
                },
                card_id=cid,
            )

        await self.ws_manager.emit_sync_event(
            self.repo,
            "media_pending",
            {
                "media_id": media_id,
                "turn_id": turn_id,
                "prompt_used": prompt_summary,
                "status": "pending",
            },
            card_id=cid,
        )

        task = asyncio.create_task(
            self._run_generation(
                media_id=media_id,
                card_id=cid,
                turn_id=turn_id,
                exposed_tool_name=exposed_tool_name,
                arguments=arguments,
                ym=ym,
            ),
            name=f"media-worker-{media_id}",
        )
        self._tasks.add(task)
        card_bucket = self._card_tasks.setdefault(cid, set())
        card_bucket.add(task)

        def _cleanup_task(done_task: asyncio.Task[None]) -> None:
            self._tasks.discard(done_task)
            bucket = self._card_tasks.get(cid)
            if bucket is not None:
                bucket.discard(done_task)
                if not bucket:
                    self._card_tasks.pop(cid, None)

        task.add_done_callback(_cleanup_task)

        return {"status": "queued", "media_id": media_id}

    async def _sync_turn_media_state(
        self,
        *,
        card_id: str,
        turn_id: str | None,
        media_id: str,
        media_status: str,
        trace_entry: dict[str, Any] | None = None,
    ) -> None:
        """在单卡互斥锁下同步回写 turns.assistant_content 的 media_ref 状态（含多版本 variants）与 tool_trace。"""
        if not turn_id:
            return
        lock_ctx = self._get_card_lock_context(card_id)
        async with lock_ctx:
            turn = await self.repo.get_turn(turn_id)
            if turn is None:
                return

            update_fields: dict[str, Any] = {}
            if turn.assistant_content is not None:
                updated_blocks: list[dict[str, Any]] = []
                changed = False
                for block in turn.assistant_content:
                    if isinstance(block, dict) and block.get("type") == "media_ref":
                        raw_variants = block.get("variants")
                        has_matching_variant = isinstance(raw_variants, list) and any(
                            isinstance(v, dict) and str(v.get("media_id") or "") == media_id
                            for v in raw_variants
                        )
                        if has_matching_variant:
                            new_block = dict(block)
                            new_variants: list[dict[str, Any]] = []
                            for v in raw_variants:
                                if not isinstance(v, dict):
                                    continue
                                item = dict(v)
                                if str(item.get("media_id") or "") == media_id:
                                    if item.get("status") != media_status:
                                        item["status"] = media_status
                                        changed = True
                                new_variants.append(item)
                            new_block["variants"] = new_variants

                            # 维护顶层 media_id / status 向后兼容：新图就绪切最新；新图失败时若已有历史好图则保持最新好图
                            ready_ids = [
                                str(v["media_id"])
                                for v in new_variants
                                if v.get("status") == "ready" and v.get("media_id")
                            ]
                            if media_status == "ready":
                                next_top_id = media_id
                                next_top_status = "ready"
                            elif ready_ids:
                                next_top_id = ready_ids[-1]
                                next_top_status = "ready"
                            else:
                                next_top_id = media_id
                                next_top_status = media_status

                            if (
                                new_block.get("media_id") != next_top_id
                                or new_block.get("status") != next_top_status
                            ):
                                new_block["media_id"] = next_top_id
                                new_block["status"] = next_top_status
                                changed = True
                            updated_blocks.append(new_block)
                            continue

                        if str(block.get("media_id") or "") == media_id:
                            new_block = dict(block)
                            if new_block.get("status") != media_status:
                                new_block["status"] = media_status
                                changed = True
                            updated_blocks.append(new_block)
                            continue
                    updated_blocks.append(block)
                if changed:
                    update_fields["assistant_content"] = updated_blocks

            trace_changed = False
            trace_list: list[dict[str, Any]] = []
            for entry in turn.tool_trace:
                if isinstance(entry, dict) and isinstance(entry.get("variants"), list):
                    raw_tv = entry["variants"]
                    if any(
                        isinstance(v, dict) and str(v.get("media_id") or "") == media_id
                        for v in raw_tv
                    ):
                        new_entry = dict(entry)
                        new_tv: list[dict[str, Any]] = []
                        for v in raw_tv:
                            if not isinstance(v, dict):
                                continue
                            item = dict(v)
                            if str(item.get("media_id") or "") == media_id and item.get("status") != media_status:
                                item["status"] = media_status
                                trace_changed = True
                            new_tv.append(item)
                        new_entry["variants"] = new_tv
                        if str(new_entry.get("media_id") or "") == media_id:
                            if new_entry.get("media_status") != media_status:
                                new_entry["media_status"] = media_status
                                trace_changed = True
                        trace_list.append(new_entry)
                        continue
                trace_list.append(entry)

            if trace_entry is not None:
                trace_list.append(trace_entry)
                trace_changed = True

            if trace_changed:
                update_fields["tool_trace"] = trace_list

            if update_fields:
                await self.repo.update_turn(turn_id, **update_fields)

    @staticmethod
    def _extract_prompt_from_args(args: dict[str, Any] | None) -> str:
        """从工具调用参数字典中提取主提示词文本。"""
        if not isinstance(args, dict):
            return ""
        for key in ("prompt", "image_prompt", "description", "caption", "query", "text"):
            val = args.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        return ""

    @staticmethod
    def _build_args_for_target_tool(
        *,
        target_tool: Any,
        orig_tool_name: str,
        orig_args: dict[str, Any],
        prompt_summary: str,
    ) -> dict[str, Any]:
        """按目标生图工具 Schema 构造同提示词重绘入参，并移除固定 seed 防止生成完全相同画面。"""
        schema = getattr(target_tool, "input_schema", None)
        props = schema.get("properties") if isinstance(schema, dict) else None
        props_dict = props if isinstance(props, dict) else {}

        if (
            str(getattr(target_tool, "exposed_name", "")) == orig_tool_name
            and orig_args
        ):
            new_args = dict(orig_args)
        else:
            new_args = {}
            # 跨工具迁移时仅保留目标工具 Schema 同样声明的可选生成参数
            for k, v in orig_args.items():
                if k in props_dict:
                    new_args[k] = v

            # 写入主提示词字段
            prompt_key = "prompt"
            for cand in ("prompt", "image_prompt", "description", "caption", "text"):
                if cand in props_dict:
                    prompt_key = cand
                    break
            new_args[prompt_key] = prompt_summary

        # 移除或清理固定随机种子，确保同提示词再次生成能够产出不同画面变化
        for seed_key in list(new_args.keys()):
            if seed_key.strip().lower() == "seed":
                new_args.pop(seed_key, None)

        return ensure_required_negative_prompt(
            schema if isinstance(schema, dict) else None,
            new_args,
        )

    async def regenerate_turn_media(
        self,
        *,
        card_id: str,
        turn_id: str,
        target_media_id: str,
    ) -> dict[str, Any]:
        """使用同一提示词对指定轮次配图执行重试或再画一张（保留全部历史已就绪版本，清理失败废帧）。"""
        from app.engine.context_assembler import select_preferred_image_tool

        cid = _validate_media_card_id(card_id)
        cleaned_turn_id = (turn_id or "").strip()
        cleaned_target_id = (target_media_id or "").strip()
        if not cleaned_turn_id or not cleaned_target_id:
            raise ValueError("缺少有效的轮次 ID 或配图 ID")

        # 1. 收集在线生图工具（服务待机时先短超时唤醒）
        def _collect_online_image_tools() -> list[Any]:
            seen: set[str] = set()
            collected: list[Any] = []
            for role in ("main", "media_worker", "back"):
                list_fn = getattr(self.mcp_hub, "list_tools_for_agent", None)
                if not callable(list_fn):
                    continue
                for t in list_fn(role):
                    if getattr(t, "is_image_tool", False):
                        exp = str(getattr(t, "exposed_name", ""))
                        if exp and exp not in seen:
                            seen.add(exp)
                            collected.append(t)
            return collected

        online_tools = _collect_online_image_tools()
        if not online_tools:
            probe_fn = getattr(self.mcp_hub, "probe_standby_image_servers_if_stale", None)
            if callable(probe_fn):
                try:
                    await probe_fn(min_gap_seconds=0.0, wait_timeout=2.0)
                except Exception:
                    pass
            online_tools = _collect_online_image_tools()

        if not online_tools:
            raise RuntimeError("当前没有在线可用的生图 MCP 工具，请确认生图服务已启动")

        def _slot_matches(obj: dict[str, Any], mid: str) -> bool:
            if str(obj.get("media_id") or "") == mid:
                return True
            raw_v = obj.get("variants")
            if isinstance(raw_v, list):
                for item in raw_v:
                    if isinstance(item, dict) and str(item.get("media_id") or "") == mid:
                        return True
            return False

        ym = datetime.now().strftime("%Y%m")
        new_media_id = new_uuid7()

        lock_ctx = self._get_card_lock_context(cid)
        async with lock_ctx:
            card = await self.repo.get_card(cid)
            if card is None:
                raise LookupError(f"角色卡不存在: {cid}")
            turn = await self.repo.get_turn(cleaned_turn_id)
            if turn is None or turn.card_id != cid:
                raise LookupError(f"对话轮次不存在或不属于当前角色卡: {cleaned_turn_id}")

            blocks = list(turn.assistant_content or [])
            trace = list(turn.tool_trace or [])

            matched_block_idx: int | None = None
            for idx, b in enumerate(blocks):
                if isinstance(b, dict) and b.get("type") == "media_ref" and _slot_matches(b, cleaned_target_id):
                    matched_block_idx = idx
                    break

            matched_trace_idx: int | None = None
            for idx, entry in enumerate(trace):
                if (
                    isinstance(entry, dict)
                    and (entry.get("is_image_tool") or entry.get("type") == "proactive_media")
                    and _slot_matches(entry, cleaned_target_id)
                ):
                    matched_trace_idx = idx
                    break

            target_asset = await self.repo.get_media_asset(cleaned_target_id)
            if (
                matched_block_idx is None
                and matched_trace_idx is None
                and (target_asset is None or target_asset.card_id != cid or target_asset.turn_id != cleaned_turn_id)
            ):
                raise LookupError(f"未在该对话轮次中找到对应的配图记录: {cleaned_target_id}")

            # 2. 按顺序归并该插画槽位已有全部版本，查库确认真实状态并拦截并发生成
            raw_variant_ids: list[str] = []
            for source_obj in (
                blocks[matched_block_idx] if matched_block_idx is not None else None,
                trace[matched_trace_idx] if matched_trace_idx is not None else None,
            ):
                if not isinstance(source_obj, dict):
                    continue
                if isinstance(source_obj.get("variants"), list):
                    for item in source_obj["variants"]:
                        if isinstance(item, dict):
                            vid = str(item.get("media_id") or "").strip()
                            if vid and vid not in raw_variant_ids:
                                raw_variant_ids.append(vid)
                top_mid = str(source_obj.get("media_id") or "").strip()
                if top_mid and top_mid not in raw_variant_ids:
                    raw_variant_ids.append(top_mid)
            if cleaned_target_id not in raw_variant_ids:
                raw_variant_ids.append(cleaned_target_id)

            kept_variants: list[dict[str, Any]] = []
            fallback_prompt_from_assets = ""
            for vid in raw_variant_ids:
                asset_rec = await self.repo.get_media_asset(vid)
                if asset_rec is None:
                    continue
                if not fallback_prompt_from_assets and (asset_rec.prompt_used or "").strip():
                    fallback_prompt_from_assets = (asset_rec.prompt_used or "").strip()
                if asset_rec.status == "pending":
                    raise ValueError("该配图正在生成新版本中，请等待当前绘制完成")
                if asset_rec.status == "ready":
                    kept_variants.append({"media_id": vid, "status": "ready"})

            # 3. 还原同一提示词、原工具入参与适配当前参考图策略的目标工具
            matched_trace = trace[matched_trace_idx] if matched_trace_idx is not None else None
            orig_args = (
                dict(matched_trace.get("arguments") or {})
                if isinstance(matched_trace, dict) and isinstance(matched_trace.get("arguments"), dict)
                else {}
            )
            orig_tool_name = (
                str(matched_trace.get("tool_name") or "").strip()
                if isinstance(matched_trace, dict) and matched_trace.get("is_image_tool")
                else ""
            )

            prompt_summary = (
                self._extract_prompt_from_args(orig_args)
                or ((target_asset.prompt_used or "").strip() if target_asset is not None else "")
                or fallback_prompt_from_assets
            )
            if not prompt_summary:
                raise ValueError("无法还原该配图的提示词，无法重新生成")

            ref_active = has_effective_reference_image(
                card.image_gen_config,
                avatar_media_id=card.avatar_media_id,
            )
            img_to_img_tokens = ("image_to_image", "img2img", "i2i", "edit_image")
            chosen_tool: Any | None = None
            pref_tool = (card.image_gen_config.preferred_tool or "").strip()
            if pref_tool:
                for t in online_tools:
                    if str(getattr(t, "exposed_name", "")) == pref_tool or str(getattr(t, "raw_name", "")) == pref_tool:
                        chosen_tool = t
                        break

            if chosen_tool is None and orig_tool_name:
                orig_online = next(
                    (t for t in online_tools if str(getattr(t, "exposed_name", "")) == orig_tool_name),
                    None,
                )
                if orig_online is not None:
                    orig_has_ref = bool(
                        detect_image_input_params(getattr(orig_online, "input_schema", None))
                        or (card.image_gen_config.reference_image_param or "").strip()
                    )
                    orig_is_i2i_name = any(
                        tok in str(getattr(orig_online, "raw_name", "")).lower()
                        for tok in img_to_img_tokens
                    )
                    has_online_ref_tool = any(
                        detect_image_input_params(getattr(t, "input_schema", None))
                        for t in online_tools
                    )
                    # 若当前卡开启参考图但原工具非图生图（且在线有图生图），或关掉参考图但原工具为纯图生图，则自动切换适配
                    if ref_active and not orig_has_ref and has_online_ref_tool:
                        chosen_tool = select_preferred_image_tool(
                            online_tools,
                            None,
                            prefer_reference_tool=True,
                        )
                    elif not ref_active and orig_is_i2i_name:
                        chosen_tool = select_preferred_image_tool(
                            online_tools,
                            None,
                            prefer_reference_tool=False,
                        )
                    else:
                        chosen_tool = orig_online

            if chosen_tool is None:
                chosen_tool = select_preferred_image_tool(
                    online_tools,
                    card.image_gen_config.preferred_tool,
                    prefer_reference_tool=ref_active,
                )
            if chosen_tool is None:
                raise RuntimeError("未能匹配可用的生图 MCP 工具")

            chosen_tool_name = str(getattr(chosen_tool, "exposed_name", ""))
            new_args = self._build_args_for_target_tool(
                target_tool=chosen_tool,
                orig_tool_name=orig_tool_name,
                orig_args=orig_args,
                prompt_summary=prompt_summary,
            )

            # 4. 写入新 pending 媒体资产并原子更新该插画槽位的 variants（保留所有 ready 历史图）
            new_asset = MediaAssetRecord(
                id=new_media_id,
                card_id=cid,
                turn_id=cleaned_turn_id,
                mime_type="image/png",
                rel_path=f"{cid}/{ym}/{new_media_id}.png",
                prompt_used=prompt_summary,
                status="pending",
                created_at=now_ts(),
            )
            await self.repo.create_media_asset(new_asset)

            new_variants: list[dict[str, Any]] = [
                *kept_variants,
                {"media_id": new_media_id, "status": "pending"},
            ]
            top_media_id = kept_variants[-1]["media_id"] if kept_variants else new_media_id
            top_status = "ready" if kept_variants else "pending"

            if matched_block_idx is not None:
                updated_block = dict(blocks[matched_block_idx])
                updated_block["media_id"] = top_media_id
                updated_block["status"] = top_status
                updated_block["variants"] = new_variants
                blocks[matched_block_idx] = updated_block
            else:
                blocks.append(
                    {
                        "type": "media_ref",
                        "media_id": top_media_id,
                        "status": top_status,
                        "variants": new_variants,
                    }
                )

            if matched_trace_idx is not None and isinstance(trace[matched_trace_idx], dict):
                updated_entry = dict(trace[matched_trace_idx])
                updated_entry["variants"] = new_variants
                if not kept_variants:
                    updated_entry["media_id"] = new_media_id
                    if updated_entry.get("is_image_tool"):
                        updated_entry["media_status"] = "queued"
                    elif updated_entry.get("type") == "proactive_media":
                        updated_entry["status"] = "pending"
                trace[matched_trace_idx] = updated_entry
            else:
                trace.append(
                    {
                        "agent": "main",
                        "tool_call_id": f"regen_img_{new_media_id}",
                        "tool_name": chosen_tool_name,
                        "arguments": new_args,
                        "is_error": False,
                        "is_image_tool": True,
                        "media_status": "queued",
                        "media_id": top_media_id,
                        "variants": new_variants,
                        "result_preview": f"已重新入队生成：{prompt_summary[:200]}",
                    }
                )

            await self.repo.update_turn(
                cleaned_turn_id,
                assistant_content=blocks,
                tool_trace=trace,
            )

        # 5. 锁外发射同步事件并拉起后台异步生图任务
        await self.ws_manager.emit_sync_event(
            self.repo,
            "media_pending",
            {
                "media_id": new_media_id,
                "turn_id": cleaned_turn_id,
                "prompt_used": prompt_summary,
                "status": "pending",
            },
            card_id=cid,
        )
        await self.ws_manager.emit_sync_event(
            self.repo,
            "turn_updated",
            {
                "card_id": cid,
                "turn_id": cleaned_turn_id,
                "reason": "media_regenerated",
                "media_id": new_media_id,
            },
            card_id=cid,
        )

        task = asyncio.create_task(
            self._run_generation(
                media_id=new_media_id,
                card_id=cid,
                turn_id=cleaned_turn_id,
                exposed_tool_name=chosen_tool_name,
                arguments=new_args,
                ym=ym,
            ),
            name=f"media-worker-{new_media_id}",
        )
        self._tasks.add(task)
        card_bucket = self._card_tasks.setdefault(cid, set())
        card_bucket.add(task)

        def _cleanup_regen_task(done_task: asyncio.Task[None]) -> None:
            self._tasks.discard(done_task)
            bucket = self._card_tasks.get(cid)
            if bucket is not None:
                bucket.discard(done_task)
                if not bucket:
                    self._card_tasks.pop(cid, None)

        task.add_done_callback(_cleanup_regen_task)

        return {
            "status": "queued",
            "media_id": new_media_id,
            "turn_id": cleaned_turn_id,
            "variants": new_variants,
        }

    async def _finalize_cancelled_generation(
        self,
        *,
        media_id: str,
        card_id: str,
        turn_id: str | None,
    ) -> None:
        """在任务被取消（停机或 Rewind）时原子标记失败、同步 turn 状态并补发 media_ready(failed)。"""
        await self.repo.update_media_asset(media_id, status="failed")
        await self._sync_turn_media_state(
            card_id=card_id,
            turn_id=turn_id,
            media_id=media_id,
            media_status="failed",
            trace_entry={
                "type": "media_error",
                "media_id": media_id,
                "error": "异步生图任务已取消",
                "failed_at": int(time.time()),
            },
        )
        await self.ws_manager.emit_sync_event(
            self.repo,
            "media_ready",
            {
                "media_id": media_id,
                "turn_id": turn_id,
                "status": "failed",
                "error": "异步生图任务已取消",
            },
            card_id=card_id,
        )

    async def _prepare_mcp_call_arguments(
        self,
        *,
        card_id: str,
        exposed_tool_name: str,
        arguments: dict[str, Any],
    ) -> dict[str, Any]:
        """在后台实际调用 MCP 前按单卡参考图配置动态注入图像载荷、参考权重与必填反向提示词。"""
        call_args: dict[str, Any] = dict(arguments or {})
        get_tool_fn = getattr(self.mcp_hub, "get_exposed_tool", None)
        tool_def = get_tool_fn(exposed_tool_name) if callable(get_tool_fn) else None
        if tool_def is None:
            return call_args

        input_schema = getattr(tool_def, "input_schema", None) or {}
        call_args = ensure_required_negative_prompt(input_schema, call_args)

        get_card_fn = getattr(self.repo, "get_card", None)
        card = await get_card_fn(card_id) if callable(get_card_fn) else None
        if card is None:
            return call_args

        cfg = card.image_gen_config
        if not has_effective_reference_image(cfg, avatar_media_id=card.avatar_media_id):
            return call_args

        source = cfg.reference_image_source
        target_param: str | None = None
        is_array = False
        payload_str: str | None = None

        if source in ("avatar", "media"):
            ref_mid = card.avatar_media_id if source == "avatar" else cfg.reference_media_id
            if not ref_mid:
                return call_args
            target_param, is_array, encoding_mode = pick_reference_param_for_source(
                input_schema,
                is_local_bytes=True,
                explicit_param=cfg.reference_image_param,
            )
            if target_param is None:
                return call_args

            asset = await self.repo.get_media_asset(ref_mid)
            if asset is None or asset.card_id != card_id or asset.status != "ready":
                raise RuntimeError(f"参考图媒体资源不可用或不属于当前角色卡: {ref_mid}")

            media_root = self.settings.media_dir.resolve()
            abs_path = (media_root / asset.rel_path).resolve()
            try:
                abs_path.relative_to(media_root)
            except ValueError as exc:
                raise PermissionError("参考图媒体路径非法（检测到目录穿越）") from exc
            if not abs_path.is_file():
                raise RuntimeError(f"参考图媒体文件已丢失: {ref_mid}")

            raw_bytes = await asyncio.to_thread(abs_path.read_bytes)
            valid_bytes, real_mime = _ensure_valid_image_bytes(raw_bytes)
            raw_b64 = base64.b64encode(valid_bytes).decode("ascii")
            payload_str = (
                raw_b64 if encoding_mode == "raw_base64" else f"data:{real_mime};base64,{raw_b64}"
            )
        elif source == "url":
            ref_url = cfg.reference_image_url.strip()
            if not ref_url:
                return call_args
            target_param, is_array, encoding_mode = pick_reference_param_for_source(
                input_schema,
                is_local_bytes=False,
                explicit_param=cfg.reference_image_param,
            )
            if target_param is None:
                return call_args

            # 直传 URL 给远端 MCP 时仅执行静态协议与字面量内网拦截，避免本地多余 DNS 解析；
            # 仅当目标 MCP 只收 Base64 需本地代下载转码时，由 _download_image_url 执行完整 SSRF 校验
            if encoding_mode == "url":
                validate_reference_image_url_static(ref_url)
                payload_str = ref_url
            else:
                raw_bytes, real_mime = await self._download_image_url(ref_url)
                raw_b64 = base64.b64encode(raw_bytes).decode("ascii")
                payload_str = (
                    raw_b64
                    if encoding_mode == "raw_base64"
                    else f"data:{real_mime};base64,{raw_b64}"
                )

        if target_param is not None and payload_str is not None:
            # 清理全部互斥参考图字段，杜绝与目标字段同时出现导致 MCP 报错
            for conflict_key in detect_image_input_params(input_schema):
                call_args.pop(conflict_key, None)
            call_args[target_param] = [payload_str] if is_array else payload_str

            if cfg.reference_strength is not None:
                strength_key = detect_strength_param(input_schema)
                if strength_key is not None and call_args.get(strength_key) is None:
                    call_args[strength_key] = float(cfg.reference_strength)

        return call_args

    async def _run_generation(
        self,
        *,
        media_id: str,
        card_id: str,
        turn_id: str | None,
        exposed_tool_name: str,
        arguments: dict[str, Any],
        ym: str,
    ) -> None:
        """后台实际调用生图 MCP 工具（带自动退避重试与魔数校验），原子落盘并回填状态。"""
        max_attempts = 1 + self._max_retries
        attempt_errors: list[dict[str, Any]] = []

        try:
            effective_args = await self._prepare_mcp_call_arguments(
                card_id=card_id,
                exposed_tool_name=exposed_tool_name,
                arguments=arguments,
            )
            img_bytes: bytes | None = None
            mime_type = "image/png"
            attempts_used = 0

            for attempt in range(1, max_attempts + 1):
                attempts_used = attempt
                try:
                    res = await self.mcp_hub.call_exposed_tool(
                        exposed_tool_name,
                        effective_args,
                        timeout=300.0,
                    )
                    if res.is_error:
                        raise RuntimeError(res.text or "生图 MCP 工具返回错误")

                    img_bytes, mime_type = await self._resolve_image_payload(
                        images=res.images,
                        structured_content=res.structured_content,
                        text=res.text,
                    )
                    break
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    err_entry = {
                        "attempt": attempt,
                        "at": int(time.time()),
                        "error_type": exc.__class__.__name__,
                        "message": str(exc)[:400],
                    }
                    attempt_errors.append(err_entry)
                    if attempt < max_attempts:
                        delay = (
                            self._retry_delays[min(attempt - 1, len(self._retry_delays) - 1)]
                            if self._retry_delays
                            else 0.0
                        )
                        logger.warning(
                            "异步生图任务 %s 第 %d/%d 次尝试失败，%.1fs 后自动重试: %s",
                            media_id,
                            attempt,
                            max_attempts,
                            delay,
                            exc,
                        )
                        if delay > 0:
                            await asyncio.sleep(delay)
                    else:
                        raise

            assert img_bytes is not None
            img_bytes, mime_type = _ensure_valid_image_bytes(img_bytes)

            ext = _MIME_EXT_MAP.get(mime_type.lower(), ".png")
            rel_path = f"{card_id}/{ym}/{media_id}{ext}"
            media_root = self.settings.media_dir.resolve()
            abs_path = (media_root / rel_path).resolve()
            abs_path.relative_to(media_root)

            await asyncio.to_thread(_atomic_write_bytes_sync, abs_path, img_bytes)

            await self.repo.update_media_asset(
                media_id,
                status="ready",
                rel_path=rel_path,
                mime_type=mime_type,
            )

            backfill_entry: dict[str, Any] = {
                "type": "media_backfill",
                "media_id": media_id,
                "rel_path": rel_path,
                "mime_type": mime_type,
                "attempts": attempts_used,
                "completed_at": int(time.time()),
            }
            if attempt_errors:
                backfill_entry["retry_errors"] = attempt_errors

            await self._sync_turn_media_state(
                card_id=card_id,
                turn_id=turn_id,
                media_id=media_id,
                media_status="ready",
                trace_entry=backfill_entry,
            )

            await self.ws_manager.emit_sync_event(
                self.repo,
                "media_ready",
                {
                    "media_id": media_id,
                    "turn_id": turn_id,
                    "mime_type": mime_type,
                    "url": f"/api/v1/media/{media_id}",
                    "status": "ready",
                    "attempts": attempts_used,
                },
                card_id=card_id,
            )
        except asyncio.CancelledError:
            try:
                await asyncio.shield(
                    self._finalize_cancelled_generation(
                        media_id=media_id,
                        card_id=card_id,
                        turn_id=turn_id,
                    )
                )
            except Exception as cleanup_exc:
                logger.warning("取消异步生图任务 %s 收口清理失败: %s", media_id, cleanup_exc)
            raise
        except Exception as exc:
            logger.warning(
                "异步生图任务 %s 经 %d 次尝试后仍失败: %s",
                media_id,
                max(1, len(attempt_errors)),
                exc,
            )
            await self.repo.update_media_asset(media_id, status="failed")
            error_entry = {
                "type": "media_error",
                "media_id": media_id,
                "error": str(exc)[:400],
                "attempts": max(1, len(attempt_errors)),
                "error_history": attempt_errors,
                "failed_at": int(time.time()),
            }
            await self._sync_turn_media_state(
                card_id=card_id,
                turn_id=turn_id,
                media_id=media_id,
                media_status="failed",
                trace_entry=error_entry,
            )
            await self.ws_manager.emit_sync_event(
                self.repo,
                "media_ready",
                {
                    "media_id": media_id,
                    "turn_id": turn_id,
                    "status": "failed",
                    "error": str(exc),
                    "attempts": max(1, len(attempt_errors)),
                },
                card_id=card_id,
            )

    async def _resolve_image_payload(
        self,
        *,
        images: list[tuple[bytes, str]],
        structured_content: Any,
        text: str = "",
    ) -> tuple[bytes, str]:
        """安全解析 MCP 生图返回：仅支持内嵌二进制、Base64/Data URI 与公网安全 URL，彻底封禁本地文件读取。"""
        # 1. 优先尝试直接提取内嵌二进制或 Base64/Data URI
        try:
            return self._extract_image_payload(images, structured_content)
        except (RuntimeError, ValueError):
            pass

        # 2. 从 structured_content / text 提取候选 Data URI、Base64 或 HTTP(S) URL（严禁读取 file_path / path！）
        candidate_urls: list[str] = []

        def _inspect_value(val: Any) -> tuple[bytes, str] | None:
            if isinstance(val, dict):
                b64 = val.get("image_base64") or val.get("data") or val.get("b64_json")
                if isinstance(b64, str) and b64.strip():
                    m_uri = _DATA_URI_RE.search(b64)
                    if m_uri:
                        raw = base64.b64decode(re.sub(r"\s+", "", m_uri.group(2)))
                        return _ensure_valid_image_bytes(raw)
                    if not b64.strip().startswith(("http://", "https://")):
                        raw = base64.b64decode(b64.strip())
                        return _ensure_valid_image_bytes(raw)
                for url_key in ("url", "image_url", "imageUrl", "link", "href"):
                    u = val.get(url_key)
                    if isinstance(u, str) and u.strip().startswith(("http://", "https://")):
                        cleaned_u = u.strip()
                        if cleaned_u not in candidate_urls:
                            candidate_urls.append(cleaned_u)
                for key, nested in val.items():
                    # 明确跳过任何本地路径字段，阻断 LFI
                    if key in ("file_path", "path"):
                        continue
                    found = _inspect_value(nested)
                    if found is not None:
                        return found
            elif isinstance(val, list):
                for item in val:
                    found = _inspect_value(item)
                    if found is not None:
                        return found
            elif isinstance(val, str):
                s = val.strip()
                if not s:
                    return None
                m_uri = _DATA_URI_RE.search(s)
                if m_uri:
                    raw = base64.b64decode(re.sub(r"\s+", "", m_uri.group(2)))
                    return _ensure_valid_image_bytes(raw)
                if (s.startswith("{") and s.endswith("}")) or (s.startswith("[") and s.endswith("]")):
                    try:
                        parsed = json.loads(s)
                        found = _inspect_value(parsed)
                        if found is not None:
                            return found
                    except ValueError:
                        pass
                for match in _HTTP_URL_RE.findall(s):
                    cleaned_url = match.rstrip(".,;:!?")
                    if cleaned_url not in candidate_urls:
                        candidate_urls.append(cleaned_url)
            return None

        try:
            found_direct = _inspect_value(structured_content)
            if found_direct is not None:
                return found_direct
            found_text = _inspect_value(text)
            if found_text is not None:
                return found_text
        except ValueError as exc:
            raise RuntimeError(f"生图 MCP 返回了无效图片载荷: {exc}") from exc

        # 3. 逐个尝试带 SSRF 校验与 20MB 流式上限的公网图片下载
        last_dl_err: Exception | None = None
        for url in candidate_urls:
            try:
                return await self._download_image_url(url)
            except Exception as exc:
                last_dl_err = exc
                logger.warning("下载生图 MCP 返回的图片链接失败 (%s): %s", url, exc)

        if last_dl_err is not None:
            raise RuntimeError(f"生图 MCP 返回了图片链接但下载失败: {last_dl_err}") from last_dl_err
        snippet = (text or "").strip()[:160]
        raise RuntimeError(
            f"生图 MCP 返回结果中未包含有效图片数据{f'（原文摘要: {snippet}）' if snippet else ''}"
        )

    async def _download_image_url(self, url: str) -> tuple[bytes, str]:
        """下载公网图片链接：逐跳校验 SSRF（含 DNS 解析与重定向）并实施 20MB 流式上限与魔数验证。"""
        current_url = url.strip()

        async def _fetch_with_client(client: httpx.AsyncClient) -> tuple[bytes, str]:
            nonlocal current_url
            for _hop in range(MAX_IMAGE_REDIRECTS + 1):
                allow_fake = bool(getattr(self.settings, "allow_tun_fake_ip", True))
                if allow_fake:
                    await _validate_remote_image_url(current_url)
                else:
                    await _validate_remote_image_url(current_url, allow_tun_fake_ip=False)
                async with client.stream(
                    "GET",
                    current_url,
                    follow_redirects=False,
                    timeout=60.0,
                ) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        location = resp.headers.get("location")
                        if not location:
                            raise RuntimeError(f"HTTP {resp.status_code} 重定向缺少 Location 头")
                        current_url = urljoin(current_url, location.strip())
                        continue

                    if resp.status_code >= 400:
                        raise RuntimeError(f"HTTP {resp.status_code}")

                    content_len_hdr = resp.headers.get("content-length")
                    if content_len_hdr is not None:
                        try:
                            if int(content_len_hdr) > MAX_MEDIA_IMAGE_BYTES:
                                raise RuntimeError(
                                    f"远程图片 Content-Length 超过 20MB 上限 ({content_len_hdr})"
                                )
                        except ValueError:
                            pass

                    buf = bytearray()
                    async for chunk in resp.aiter_bytes(chunk_size=65536):
                        if not chunk:
                            continue
                        buf.extend(chunk)
                        if len(buf) > MAX_MEDIA_IMAGE_BYTES:
                            raise RuntimeError(f"远程图片流大小超过 {MAX_MEDIA_IMAGE_BYTES} 字节（20MB）上限")

                    return _ensure_valid_image_bytes(bytes(buf))

            raise RuntimeError(f"远程图片下载重定向次数超过上限 ({MAX_IMAGE_REDIRECTS})")

        if self._http_client is not None:
            return await _fetch_with_client(self._http_client)
        async with httpx.AsyncClient(
            follow_redirects=False,
            timeout=60.0,
            verify=get_default_ssl_context(),
        ) as client:
            return await _fetch_with_client(client)

    @staticmethod
    def _extract_image_payload(
        images: list[tuple[bytes, str]],
        structured_content: Any,
    ) -> tuple[bytes, str]:
        """仅从 MCP 返回内容中提取内嵌图片二进制或 Base64，强制校验魔数并严禁读取本地文件。"""
        if images:
            data, _mime = images[0]
            return _ensure_valid_image_bytes(data)
        if isinstance(structured_content, dict):
            b64 = (
                structured_content.get("image_base64")
                or structured_content.get("data")
                or structured_content.get("b64_json")
            )
            if isinstance(b64, str) and b64.strip() and not b64.strip().startswith(("http://", "https://")):
                m_uri = _DATA_URI_RE.search(b64)
                if m_uri:
                    raw = base64.b64decode(re.sub(r"\s+", "", m_uri.group(2)))
                    return _ensure_valid_image_bytes(raw)
                raw = base64.b64decode(b64.strip())
                return _ensure_valid_image_bytes(raw)
        raise RuntimeError("生图 MCP 返回结果中未包含有效内嵌图片数据")

    async def save_uploaded_media(
        self,
        *,
        card_id: str,
        data: bytes,
        mime_type: str,
        turn_id: str | None = None,
    ) -> MediaAssetRecord:
        """保存用户通过 REST 上传的多媒体文件至全局 media 目录（防穿越 + 异步原子落盘）并落库。"""
        cid = _validate_media_card_id(card_id)
        if not data:
            raise ValueError("上传文件内容不能为空")
        if len(data) > MAX_MEDIA_IMAGE_BYTES:
            raise ValueError(f"上传文件超过 20MB 体积上限（当前 {len(data)} 字节）")

        clean_mime = (mime_type or "").split(";", 1)[0].strip().lower()
        magic_mime = _detect_magic_image_mime(data)
        if magic_mime is not None:
            final_mime = magic_mime
        elif clean_mime.startswith("image/"):
            raise ValueError("上传的图片文件内容魔数校验失败（仅支持 PNG/JPEG/WEBP/GIF）")
        else:
            final_mime = clean_mime or "application/octet-stream"

        media_id = new_uuid7()
        ym = datetime.now().strftime("%Y%m")
        ext = _MIME_EXT_MAP.get(final_mime, ".bin")
        rel_path = f"{cid}/{ym}/{media_id}{ext}"

        media_root = self.settings.media_dir.resolve()
        abs_path = (media_root / rel_path).resolve()
        try:
            abs_path.relative_to(media_root)
        except ValueError as exc:
            raise ValueError("非法媒体落盘路径（检测到目录穿越）") from exc

        await asyncio.to_thread(_atomic_write_bytes_sync, abs_path, data)

        record = MediaAssetRecord(
            id=media_id,
            card_id=cid,
            turn_id=turn_id,
            mime_type=final_mime,
            rel_path=rel_path,
            prompt_used=None,
            status="ready",
            created_at=now_ts(),
        )
        return await self.repo.create_media_asset(record)

    async def cancel_card_tasks(self, card_id: str) -> int:
        """取消指定角色卡所有在途的异步生图任务并等待其安全落库收口（供 Rewind 调用）。"""
        cid = _validate_media_card_id(card_id)
        tasks = list(self._card_tasks.get(cid, ()))
        if not tasks:
            return 0
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        return len(tasks)

    async def wait_all(self, timeout: float = 10.0) -> None:
        """等待当前全部在途后台生图任务完成（供测试与优雅停机使用）。"""
        if not self._tasks:
            return
        await asyncio.wait(list(self._tasks), timeout=timeout)

    async def shutdown(self) -> None:
        """停机时取消所有未完成的后台生图任务，并确保每条 pending 均补发 failed 事件。"""
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
