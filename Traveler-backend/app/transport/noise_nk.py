"""基于 cryptography 标准原语的 Noise_NK_25519_ChaChaPoly_SHA256 与 ProtectedRecord 实现。

字节级严格对齐参考仓 paseo/packages/relay/src/noise/、protected-records.ts 与 secure-channel.ts，
确保与官方 paseo-relay、自研 Traveler-relay 以及移动端 TypeScript 实现 100% 互通。
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import struct
import threading
from dataclasses import dataclass
from typing import Any, Literal

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305

from app.transport.relay_adapter import RelaySecurityMode

# =============================================================================
# 协议常量与标准关闭码
# =============================================================================

NOISE_PROTOCOL_NAME = b"Noise_NK_25519_ChaChaPoly_SHA256"
NOISE_PROLOGUE = b"paseo-relay-e2ee/1"

DH_BYTES = 32
NOISE_TAG_BYTES = 16
NOISE_MAX_MESSAGE_BYTES = 65535
PROTECTED_HEADER_BYTES = 6
LENGTH_PREFIX_BYTES = 2
MAX_CHUNK_DATA_BYTES = NOISE_MAX_MESSAGE_BYTES - NOISE_TAG_BYTES - PROTECTED_HEADER_BYTES  # 65513
MAX_FRAME_BYTES = 0xFFFFFFFF
CHUNK_OVERHEAD_BYTES = LENGTH_PREFIX_BYTES + PROTECTED_HEADER_BYTES + NOISE_TAG_BYTES  # 24

MAX_NONCE = (1 << 64) - 1
EMPTY_AD = b""

PROTECTED_ENVELOPE_VERSION = 1
PARAMS_VERSION = 0x01
PARAM_FLAG_BINARY_CIPHERTEXT = 0x01
PARAM_FLAGS_KNOWN = PARAM_FLAG_BINARY_CIPHERTEXT

PROTECTED_MODE_REQUIRED_CLOSE_CODE = 1008
PROTECTED_MODE_REQUIRED_CLOSE_REASON = "protected endpoint security required"
REHANDSHAKE_REJECTION_CODE = 1008
REHANDSHAKE_MISMATCH_CLOSE_REASON = "E2EE re-handshake transcript mismatch"
DAEMON_RECORD_FAILURE_CLOSE_CODE = 1011
CLIENT_HANDSHAKE_FAILED_CLOSE_CODE = 4002
CLIENT_RECORD_FAILURE_CLOSE_CODE = 4003

FrameKind = Literal["text", "binary"]
_KIND_TEXT = 0x00
_KIND_BINARY = 0x01
_FLAG_FIRST = 0x01
_FLAG_FINAL = 0x02

# Curve25519 有限域素数 p = 2^255 - 19
_X25519_FIELD_PRIME = (1 << 255) - 19

# X25519 全部 7 个低阶/非规范公钥黑名单（与 paseo-relay HandshakeValidation 完全一致）
LOW_ORDER_X25519_PUBLIC_KEYS: frozenset[bytes] = frozenset(
    bytes.fromhex(h)
    for h in (
        "0000000000000000000000000000000000000000000000000000000000000000",
        "0100000000000000000000000000000000000000000000000000000000000000",
        "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
        "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
        "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    )
)


# =============================================================================
# 异常定义
# =============================================================================


class NoiseProtocolError(Exception):
    """Noise 握手、密钥派生、防重放或认证分块记录校验失败异常。"""


class SecureChannelRejectedError(Exception):
    """守护进程或客户端拒绝建立安全通道时抛出的带关闭码异常。"""

    def __init__(self, message: str, close_code: int, close_reason: str) -> None:
        super().__init__(message)
        self.close_code = close_code
        self.close_reason = close_reason


# =============================================================================
# X25519 密钥与公钥校验原语
# =============================================================================


def generate_x25519_keypair() -> tuple[bytes, bytes]:
    """生成一对随机 32 字节 X25519 原始私钥与公钥。"""
    private_obj = X25519PrivateKey.generate()
    raw_private = private_obj.private_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PrivateFormat.Raw,
        encryption_algorithm=serialization.NoEncryption(),
    )
    raw_public = private_obj.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return raw_private, raw_public


def x25519_public_from_private(private_key: bytes) -> bytes:
    """从 32 字节原始 X25519 私钥推导对应的 32 字节原始公钥。"""
    if not isinstance(private_key, (bytes, bytearray, memoryview)) or len(private_key) != DH_BYTES:
        raise NoiseProtocolError("local static secret key must be 32 bytes")
    priv_obj = X25519PrivateKey.from_private_bytes(bytes(private_key))
    return priv_obj.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )


def _x25519_dh(local_private_key: bytes, remote_public_key: bytes) -> bytes:
    """执行 X25519 密钥协商，拒绝任何非法或全零共享密钥结果。"""
    if len(local_private_key) != DH_BYTES or len(remote_public_key) != DH_BYTES:
        raise NoiseProtocolError("invalid DH key length")
    try:
        priv = X25519PrivateKey.from_private_bytes(local_private_key)
        pub = X25519PublicKey.from_public_bytes(remote_public_key)
        shared = priv.exchange(pub)
    except Exception as exc:
        raise NoiseProtocolError("invalid DH public key") from exc
    if _is_all_zero(shared):
        raise NoiseProtocolError("invalid DH public key")
    return shared


def _is_all_zero(data: bytes) -> bool:
    """常量时间风格判断字节串是否全为零。"""
    acc = 0
    for byte in data:
        acc |= byte
    return acc == 0


def validate_x25519_public_key_b64(encoded: str) -> bytes:
    """按 5 步严格校验标准带填充 Base64 编码的规范 X25519 公钥。

    校验内容：
    1. 非空 ASCII 字符串且使用标准带 '=' 填充 Base64 严格解码成功；
    2. 原始字节长度精确为 32；
    3. 重新标准 Base64 编码后与原字符串逐字符相等（拒绝非零尾位、缺填充、URL-safe 变体）；
    4. 按 256-bit 小端无符号整数解析必须严格小于素数 2^255 - 19；
    5. 不命中 7 个已知 X25519 低阶点黑名单。
    """
    if not isinstance(encoded, str) or not encoded:
        raise NoiseProtocolError("invalid handshake public key encoding")
    try:
        raw_ascii = encoded.encode("ascii")
        raw = base64.b64decode(raw_ascii, validate=True)
    except (UnicodeEncodeError, binascii.Error, ValueError) as exc:
        raise NoiseProtocolError("invalid handshake public key encoding") from exc
    if len(raw) != DH_BYTES:
        raise NoiseProtocolError("invalid handshake public key length")
    if base64.b64encode(raw).decode("ascii") != encoded:
        raise NoiseProtocolError("non-canonical handshake public key base64")
    coordinate = int.from_bytes(raw, "little")
    if coordinate >= _X25519_FIELD_PRIME:
        raise NoiseProtocolError("non-canonical X25519 coordinate")
    if raw in LOW_ORDER_X25519_PUBLIC_KEYS:
        raise NoiseProtocolError("low-order X25519 public key rejected")
    return raw


def _decode_base64_payload(encoded: str) -> bytes:
    """解码信封内的 Base64 字节载荷（兼容去除首尾空白与 URL-safe 变体）。"""
    if not isinstance(encoded, str):
        raise NoiseProtocolError("base64 payload must be a string")
    cleaned = encoded.strip()
    if not cleaned:
        raise NoiseProtocolError("empty base64 payload")
    standard = cleaned.replace("-", "+").replace("_", "/")
    pad_len = (4 - (len(standard) % 4)) % 4
    padded = standard + ("=" * pad_len)
    try:
        return base64.b64decode(padded.encode("ascii"), validate=True)
    except (UnicodeEncodeError, binascii.Error, ValueError) as exc:
        raise NoiseProtocolError("invalid base64 payload") from exc


# =============================================================================
# Noise §5.1 CipherState 与 §5.2 SymmetricState
# =============================================================================


def _encode_nonce(n: int) -> bytes:
    """按 Noise ChaChaPoly 规范构造 12 字节 Nonce：4 字节全零前缀 + 8 字节小端无符号计数器。"""
    return b"\x00\x00\x00\x00" + struct.pack("<Q", n)


def _zero_bytearray(buf: bytearray | None) -> None:
    """尽力原地清零敏感字节缓冲区。"""
    if buf is None:
        return
    for idx in range(len(buf)):
        buf[idx] = 0


class CipherState:
    """Noise §5.1 ChaChaPoly 密码状态，维护 64-bit 单调递增防重放计数器。"""

    def __init__(self) -> None:
        self._k: bytearray | None = None
        self._n: int = 0

    def initialize_key(self, key: bytes | None, nonce: int = 0) -> None:
        """初始化或清空对称密钥并重置计数器。"""
        if self._k is not None:
            _zero_bytearray(self._k)
            self._k = None
        if nonce < 0 or nonce > MAX_NONCE:
            raise NoiseProtocolError("invalid initial nonce")
        if key is not None:
            if len(key) != DH_BYTES:
                raise NoiseProtocolError("cipher key must be 32 bytes")
            self._k = bytearray(key)
        self._n = nonce

    def has_key(self) -> bool:
        """返回当前是否已装载有效对称密钥。"""
        return self._k is not None

    def nonce(self) -> int:
        """返回当前 64-bit 计数器值。"""
        return self._n

    def encrypt_with_ad(self, ad: bytes, plaintext: bytes) -> bytes:
        """使用附加数据 AD 加密明文；发包前同步预留并递增计数器，严禁 2^64-1 回绕或清零后明文降级。"""
        if self._k is None:
            if self._n >= MAX_NONCE:
                raise NoiseProtocolError("cipher key cleared")
            return bytes(plaintext)
        if self._n >= MAX_NONCE:
            raise NoiseProtocolError("nonce exhausted")
        nonce_bytes = _encode_nonce(self._n)
        self._n += 1
        return ChaCha20Poly1305(bytes(self._k)).encrypt(nonce_bytes, plaintext, ad)

    def decrypt_with_ad(self, ad: bytes, ciphertext: bytes) -> bytes:
        """使用附加数据 AD 解密并验签；仅在 Poly1305 验签通过后才递增接收计数器。"""
        if self._k is None:
            if self._n >= MAX_NONCE:
                raise NoiseProtocolError("cipher key cleared")
            return bytes(ciphertext)
        if self._n >= MAX_NONCE:
            raise NoiseProtocolError("nonce exhausted")
        nonce_bytes = _encode_nonce(self._n)
        try:
            plaintext = ChaCha20Poly1305(bytes(self._k)).decrypt(nonce_bytes, ciphertext, ad)
        except InvalidTag as exc:
            raise NoiseProtocolError("authentication failed") from exc
        except Exception as exc:
            raise NoiseProtocolError("authentication failed") from exc
        # 严格遵守规范：只有认证通过才推进接收计数器
        self._n += 1
        return plaintext

    def clear(self) -> None:
        """原地擦除密钥并将计数器置为耗尽状态，防止关闭后误复用。"""
        _zero_bytearray(self._k)
        self._k = None
        self._n = MAX_NONCE


def _hkdf2(chaining_key: bytes, input_key_material: bytes) -> tuple[bytes, bytes]:
    """Noise §4.3 两输出 HKDF-SHA256（HMAC 链与 0x01 / 0x02 尾字节）。"""
    temp_key = bytearray(hmac.new(chaining_key, input_key_material, hashlib.sha256).digest())
    try:
        output1 = hmac.new(temp_key, b"\x01", hashlib.sha256).digest()
        output2 = hmac.new(temp_key, output1 + b"\x02", hashlib.sha256).digest()
        return output1, output2
    finally:
        _zero_bytearray(temp_key)


class SymmetricState:
    """Noise §5.2 对称状态机（SHA-256，HASHLEN = 32）。"""

    def __init__(self, protocol_name: bytes | str = NOISE_PROTOCOL_NAME) -> None:
        raw_name = protocol_name.encode("utf-8") if isinstance(protocol_name, str) else bytes(protocol_name)
        if len(raw_name) <= DH_BYTES:
            initial_h = raw_name.ljust(DH_BYTES, b"\x00")
        else:
            initial_h = hashlib.sha256(raw_name).digest()
        self._h = bytearray(initial_h)
        self._ck = bytearray(initial_h)
        self.cipher = CipherState()

    def mix_key(self, input_key_material: bytes) -> None:
        """执行 MixKey，更新链式密钥 ck 并初始化 CipherState 密钥。"""
        ck, temp_k = _hkdf2(bytes(self._ck), input_key_material)
        _zero_bytearray(self._ck)
        self._ck = bytearray(ck)
        self.cipher.initialize_key(temp_k)

    def mix_hash(self, data: bytes) -> None:
        """执行 MixHash：h = SHA256(h || data)。"""
        digest = hashlib.sha256(bytes(self._h) + data).digest()
        self._h = bytearray(digest)

    def handshake_hash(self) -> bytes:
        """返回当前握手摘要 h 的只读拷贝。"""
        return bytes(self._h)

    def encrypt_and_hash(self, plaintext: bytes) -> bytes:
        """以当前 h 作为 AD 加密明文，并将密文混入 h。"""
        ciphertext = self.cipher.encrypt_with_ad(bytes(self._h), plaintext)
        self.mix_hash(ciphertext)
        return ciphertext

    def decrypt_and_hash(self, ciphertext: bytes) -> bytes:
        """以当前 h 作为 AD 解密验签密文，验签通过后将密文混入 h。"""
        plaintext = self.cipher.decrypt_with_ad(bytes(self._h), ciphertext)
        self.mix_hash(ciphertext)
        return plaintext

    def split(self) -> tuple[CipherState, CipherState]:
        """派生两个单向传输密码状态 (c1, c2) 并擦除握手阶段对称密钥材料。"""
        k1, k2 = _hkdf2(bytes(self._ck), b"")
        c1 = CipherState()
        c2 = CipherState()
        c1.initialize_key(k1)
        c2.initialize_key(k2)
        _zero_bytearray(self._ck)
        self.cipher.clear()
        return c1, c2


# =============================================================================
# Noise_NK_25519_ChaChaPoly_SHA256 握手状态机（Initiator / Responder）
# =============================================================================

_NK_MESSAGES: tuple[tuple[str, ...], ...] = (
    ("e", "es"),
    ("e", "ee"),
)


class _NoiseNKHandshake:
    """Noise_NK 握手状态机公共基类（遵循 rev 34，逐 token 执行）。"""

    def __init__(
        self,
        *,
        initiator: bool,
        prologue: bytes,
        local_static_private_key: bytes | None,
        remote_static_public_key: bytes | None,
        ephemeral_private_key: bytes | None,
    ) -> None:
        self._initiator = initiator
        self._symmetric = SymmetricState(NOISE_PROTOCOL_NAME)
        self._s_priv: bytearray | None = None
        self._s_pub: bytes | None = None
        self._rs: bytes | None = None
        self._e_priv: bytearray | None = None
        self._e_pub: bytes | None = None
        self._re: bytes | None = None
        self._message_index = 0
        self._finished = False

        if local_static_private_key is not None:
            if len(local_static_private_key) != DH_BYTES:
                raise NoiseProtocolError("local static secret key must be 32 bytes")
            self._s_priv = bytearray(local_static_private_key)
            self._s_pub = x25519_public_from_private(local_static_private_key)

        if remote_static_public_key is not None:
            if len(remote_static_public_key) != DH_BYTES:
                raise NoiseProtocolError("remote static key must be 32 bytes")
            self._rs = bytes(remote_static_public_key)

        if ephemeral_private_key is not None:
            if len(ephemeral_private_key) != DH_BYTES:
                raise NoiseProtocolError("ephemeral secret key must be 32 bytes")
            self._e_priv = bytearray(ephemeral_private_key)
            self._e_pub = x25519_public_from_private(ephemeral_private_key)

        self._symmetric.mix_hash(prologue)
        # 预消息 "<- s"：混入响应方（守护进程）静态公钥
        pre_message_static = self._rs if self._initiator else self._s_pub
        if pre_message_static is None:
            raise NoiseProtocolError("missing responder static key")
        self._symmetric.mix_hash(pre_message_static)

    def _next_tokens(self, expected_writer_is_initiator: bool) -> tuple[str, ...]:
        if self.is_complete() or self._finished:
            raise NoiseProtocolError("handshake complete")
        writer_is_initiator = (self._message_index % 2) == 0
        if writer_is_initiator != expected_writer_is_initiator:
            raise NoiseProtocolError("handshake message out of turn")
        return _NK_MESSAGES[self._message_index]

    def _mix_dh(self, local_priv: bytearray | None, remote_pub: bytes | None) -> None:
        if local_priv is None or remote_pub is None:
            raise NoiseProtocolError("missing DH key")
        shared = bytearray(_x25519_dh(bytes(local_priv), remote_pub))
        try:
            self._symmetric.mix_key(bytes(shared))
        finally:
            _zero_bytearray(shared)

    def write_message(self, payload: bytes = b"") -> bytes:
        """构造当前轮到本端发送的握手消息。"""
        tokens = self._next_tokens(self._initiator)
        parts: list[bytes] = []
        for token in tokens:
            if token == "e":
                if self._e_priv is None or self._e_pub is None:
                    e_priv, e_pub = generate_x25519_keypair()
                    self._e_priv = bytearray(e_priv)
                    self._e_pub = e_pub
                parts.append(self._e_pub)
                self._symmetric.mix_hash(self._e_pub)
            elif token == "es":
                local_priv = self._e_priv if self._initiator else self._s_priv
                remote_pub = self._rs if self._initiator else self._re
                self._mix_dh(local_priv, remote_pub)
            elif token == "ee":
                self._mix_dh(self._e_priv, self._re)
        parts.append(self._symmetric.encrypt_and_hash(payload))
        message = b"".join(parts)
        if len(message) > NOISE_MAX_MESSAGE_BYTES:
            raise NoiseProtocolError("handshake message too large")
        self._message_index += 1
        return message

    def read_message(self, message: bytes) -> bytes:
        """消费对端发来的握手消息并返回解密认证后的载荷。"""
        if len(message) > NOISE_MAX_MESSAGE_BYTES:
            raise NoiseProtocolError("handshake message too large")
        tokens = self._next_tokens(not self._initiator)
        offset = 0
        for token in tokens:
            if token == "e":
                if len(message) < offset + DH_BYTES:
                    raise NoiseProtocolError("handshake message truncated")
                self._re = bytes(message[offset : offset + DH_BYTES])
                offset += DH_BYTES
                self._symmetric.mix_hash(self._re)
            elif token == "es":
                local_priv = self._e_priv if self._initiator else self._s_priv
                remote_pub = self._rs if self._initiator else self._re
                self._mix_dh(local_priv, remote_pub)
            elif token == "ee":
                self._mix_dh(self._e_priv, self._re)
        payload = self._symmetric.decrypt_and_hash(message[offset:])
        self._message_index += 1
        return payload

    def is_complete(self) -> bool:
        """返回两步握手消息是否均已完成处理。"""
        return self._message_index >= len(_NK_MESSAGES)

    def handshake_hash(self) -> bytes:
        """返回握手摘要 h。"""
        return self._symmetric.handshake_hash()

    def split(self) -> tuple[CipherState, CipherState]:
        """派生按本端收发方向排布的传输密钥对 (send_cipher, receive_cipher)。"""
        if not self.is_complete():
            raise NoiseProtocolError("handshake incomplete")
        if self._finished:
            raise NoiseProtocolError("handshake already split")
        self._finished = True
        c1, c2 = self._symmetric.split()
        _zero_bytearray(self._e_priv)
        self._e_priv = None
        _zero_bytearray(self._s_priv)
        self._s_priv = None
        return (c1, c2) if self._initiator else (c2, c1)


class NoiseNKInitiator(_NoiseNKHandshake):
    """Noise_NK 发起方（客户端侧），已知守护进程静态公钥 rs。"""

    def __init__(
        self,
        remote_static_public_key: bytes,
        *,
        prologue: bytes = NOISE_PROLOGUE,
        ephemeral_private_key: bytes | None = None,
    ) -> None:
        super().__init__(
            initiator=True,
            prologue=prologue,
            local_static_private_key=None,
            remote_static_public_key=remote_static_public_key,
            ephemeral_private_key=ephemeral_private_key,
        )
        self._offered_binary_ciphertext: bool = True


class NoiseNKResponder(_NoiseNKHandshake):
    """Noise_NK 响应方（守护进程侧），持有本地静态私钥 s。"""

    def __init__(
        self,
        local_static_private_key: bytes,
        *,
        prologue: bytes = NOISE_PROLOGUE,
        ephemeral_private_key: bytes | None = None,
    ) -> None:
        super().__init__(
            initiator=False,
            prologue=prologue,
            local_static_private_key=local_static_private_key,
            remote_static_public_key=None,
            ephemeral_private_key=ephemeral_private_key,
        )


# =============================================================================
# ProtectedRecord 认证分块编解码
# =============================================================================


def chunk_count(frame_bytes: int) -> int:
    """计算指定明文帧字节数在 ProtectedRecord 中对应的认证块数量。"""
    if frame_bytes < 0:
        raise NoiseProtocolError("negative frame length")
    if frame_bytes == 0:
        return 1
    return (frame_bytes + MAX_CHUNK_DATA_BYTES - 1) // MAX_CHUNK_DATA_BYTES


def protected_record_byte_length(frame_bytes: int) -> int:
    """计算指定明文帧字节数封装为线缆 ProtectedRecord 后的精确字节长度。"""
    if frame_bytes < 0:
        raise NoiseProtocolError("negative frame length")
    return frame_bytes + chunk_count(frame_bytes) * CHUNK_OVERHEAD_BYTES


def encode_protected_record(kind: FrameKind, frame: bytes, sender: CipherState) -> bytes:
    """将单条应用层帧按 65513 字节上限切片并加密为一条完整的线缆 ProtectedRecord。"""
    if not sender.has_key():
        raise NoiseProtocolError("cipher key cleared or uninitialized")
    if kind == "text":
        kind_byte = _KIND_TEXT
    elif kind == "binary":
        kind_byte = _KIND_BINARY
    else:
        raise NoiseProtocolError("invalid frame kind")

    total_len = len(frame)
    if total_len > MAX_FRAME_BYTES:
        raise NoiseProtocolError("frame too large")

    chunks = chunk_count(total_len)
    out = bytearray(protected_record_byte_length(total_len))
    offset = 0

    for index in range(chunks):
        start = index * MAX_CHUNK_DATA_BYTES
        end = min(total_len, start + MAX_CHUNK_DATA_BYTES)
        flags = (_FLAG_FIRST if index == 0 else 0) | (_FLAG_FINAL if index == chunks - 1 else 0)
        plaintext = struct.pack(">BBI", kind_byte, flags, total_len) + frame[start:end]
        ciphertext = sender.encrypt_with_ad(EMPTY_AD, plaintext)
        ct_len = len(ciphertext)
        struct.pack_into(">H", out, offset, ct_len)
        ct_start = offset + LENGTH_PREFIX_BYTES
        out[ct_start : ct_start + ct_len] = ciphertext
        offset = ct_start + ct_len

    return bytes(out)


def decode_protected_record(record: bytes, receiver: CipherState) -> tuple[FrameKind, bytes]:
    """逐块解密验签并重组一条线缆 ProtectedRecord；任何篡改或帧格式违规均抛异常且绝不返回部分数据。"""
    if not receiver.has_key():
        raise NoiseProtocolError("cipher key cleared or uninitialized")
    record_len = len(record)
    if record_len == 0:
        raise NoiseProtocolError("empty record")

    offset = 0
    frame_kind: FrameKind | None = None
    total_length = 0
    expected_chunks = 0
    assembled: bytearray | None = None
    written = 0
    index = 0

    while offset < record_len:
        if assembled is not None and index >= expected_chunks:
            raise NoiseProtocolError("unexpected chunk after final")
        if record_len - offset < LENGTH_PREFIX_BYTES:
            raise NoiseProtocolError("record truncated")

        (ct_len,) = struct.unpack_from(">H", record, offset)
        ct_start = offset + LENGTH_PREFIX_BYTES
        if ct_len < NOISE_TAG_BYTES + PROTECTED_HEADER_BYTES or ct_len > NOISE_MAX_MESSAGE_BYTES:
            raise NoiseProtocolError("invalid chunk length")
        if record_len - ct_start < ct_len:
            raise NoiseProtocolError("record truncated")

        plaintext = receiver.decrypt_with_ad(EMPTY_AD, record[ct_start : ct_start + ct_len])
        offset = ct_start + ct_len

        kind_byte, flags, chunk_total_len = struct.unpack_from(">BBI", plaintext, 0)
        if (flags & ~(_FLAG_FIRST | _FLAG_FINAL)) != 0:
            raise NoiseProtocolError("reserved flag set")
        if kind_byte == _KIND_TEXT:
            chunk_kind: FrameKind = "text"
        elif kind_byte == _KIND_BINARY:
            chunk_kind = "binary"
        else:
            raise NoiseProtocolError("invalid frame kind")

        is_first = (flags & _FLAG_FIRST) != 0
        is_final = (flags & _FLAG_FINAL) != 0
        chunk_data = plaintext[PROTECTED_HEADER_BYTES:]

        if assembled is None:
            if not is_first:
                raise NoiseProtocolError("record does not start with FIRST")
            # 分配目标缓冲区之前强制验算线缆长度，防范恶意伪造超大 totalLength 耗尽内存
            if protected_record_byte_length(chunk_total_len) != record_len:
                raise NoiseProtocolError("record length mismatch")
            frame_kind = chunk_kind
            total_length = chunk_total_len
            expected_chunks = chunk_count(chunk_total_len)
            assembled = bytearray(chunk_total_len)
        else:
            if is_first:
                raise NoiseProtocolError("FIRST repeated inside record")
            if chunk_kind != frame_kind:
                raise NoiseProtocolError("frame kind changed inside record")
            if chunk_total_len != total_length:
                raise NoiseProtocolError("frame length changed inside record")

        is_last_expected = index == expected_chunks - 1
        if is_final != is_last_expected:
            raise NoiseProtocolError("FINAL flag mismatch")
        expected_data_len = (
            total_length - index * MAX_CHUNK_DATA_BYTES if is_last_expected else MAX_CHUNK_DATA_BYTES
        )
        if len(chunk_data) != expected_data_len:
            raise NoiseProtocolError("chunk size mismatch")

        assembled[written : written + len(chunk_data)] = chunk_data
        written += len(chunk_data)
        index += 1

    if assembled is None or frame_kind is None:
        raise NoiseProtocolError("empty record")
    if index != expected_chunks or written != total_length:
        raise NoiseProtocolError("record incomplete")
    return frame_kind, bytes(assembled)


# =============================================================================
# 高层握手与 ProtectedCodec 编解码封装
# =============================================================================


def _encode_params(binary_ciphertext: bool) -> bytes:
    """编码 2 字节握手协商参数载荷：[0x01, flags]。"""
    flags = PARAM_FLAG_BINARY_CIPHERTEXT if binary_ciphertext else 0x00
    return bytes((PARAMS_VERSION, flags))


def _decode_params(payload: bytes) -> bool:
    """解码并校验 2 字节握手协商参数载荷，返回是否启用 binaryCiphertext。"""
    if len(payload) != 2:
        raise NoiseProtocolError("invalid parameter payload")
    if payload[0] != PARAMS_VERSION:
        raise NoiseProtocolError("unsupported parameter version")
    if (payload[1] & ~PARAM_FLAGS_KNOWN) != 0:
        raise NoiseProtocolError("reserved parameter flag set")
    return (payload[1] & PARAM_FLAG_BINARY_CIPHERTEXT) != 0


def _is_valid_capabilities(value: Any) -> bool:
    if value is None:
        return True
    if not isinstance(value, dict):
        return False
    binary_cap = value.get("binaryCiphertext")
    return binary_cap is None or isinstance(binary_cap, bool)


def _is_valid_protected_envelope(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and type(value.get("v")) is int
        and isinstance(value.get("message"), str)
        and len(value["message"]) > 0
    )


class ProtectedCodec:
    """符合 SecureChannelCodec 协议的 Noise_NK ProtectedRecord 双向编解码器。"""

    mode: RelaySecurityMode = "protected_noise_nk"

    def __init__(
        self,
        sender: CipherState,
        receiver: CipherState,
        *,
        binary_ciphertext: bool = True,
    ) -> None:
        self._sender = sender
        self._receiver = receiver
        self._binary_ciphertext = binary_ciphertext
        self._send_lock = threading.Lock()
        self._recv_lock = threading.Lock()

    @property
    def binary_ciphertext(self) -> bool:
        """返回当前会话是否协商使用原生二进制帧传输密文记录。"""
        return self._binary_ciphertext

    def encrypt(self, data: str | bytes) -> tuple[bool, bytes | str]:
        """加密业务帧，返回 (is_binary_frame, wire_payload)。"""
        if isinstance(data, str):
            kind: FrameKind = "text"
            raw = data.encode("utf-8")
        elif isinstance(data, (bytes, bytearray, memoryview)):
            kind = "binary"
            raw = bytes(data)
        else:
            raise NoiseProtocolError("unsupported plaintext frame type")

        with self._send_lock:
            wire = encode_protected_record(kind, raw, self._sender)

        if self._binary_ciphertext:
            return True, wire
        return False, base64.b64encode(wire).decode("ascii")

    def decrypt(self, is_binary: bool, data: str | bytes) -> str | bytes:
        """解密认证来自对端的线缆帧（同时兼容二进制密文帧与旧端 Base64 文本密文帧）。"""
        if is_binary:
            if not isinstance(data, (bytes, bytearray, memoryview)):
                raise NoiseProtocolError("binary frame did not contain bytes")
            record = bytes(data)
        else:
            text = data.decode("utf-8") if isinstance(data, (bytes, bytearray)) else data
            if not isinstance(text, str):
                raise NoiseProtocolError("text frame did not contain string")
            if text.lstrip().startswith("{"):
                raise NoiseProtocolError("Received plaintext frame on encrypted channel")
            record = _decode_base64_payload(text)

        with self._recv_lock:
            kind, payload = decode_protected_record(record, self._receiver)

        if kind == "text":
            try:
                return payload.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise NoiseProtocolError("invalid UTF-8 in decrypted text frame") from exc
        return payload

    def outbound_wire_byte_length(self, data: str | bytes) -> int:
        """计算业务帧加密后的精确线缆字节长度。"""
        plaintext_len = len(data.encode("utf-8")) if isinstance(data, str) else len(data)
        wire_len = protected_record_byte_length(plaintext_len)
        if self._binary_ciphertext:
            return wire_len
        return 4 * ((wire_len + 2) // 3)

    def clear(self) -> None:
        """安全擦除双向密码状态中的会话密钥。"""
        with self._send_lock:
            self._sender.clear()
        with self._recv_lock:
            self._receiver.clear()


@dataclass
class DaemonHandshakeResult:
    """守护进程完成 Noise_NK 握手后的结果封装（含幂等重发所需的完整文本记录）。"""

    codec: ProtectedCodec
    hello_text: str
    ready_text: str
    binary_ciphertext: bool


def accept_daemon_handshake(
    hello_text: str,
    daemon_private_key: bytes,
    *,
    require_protected_mode: bool = True,
    ephemeral_private_key: bytes | None = None,
) -> DaemonHandshakeResult:
    """守护进程处理客户端 e2ee_hello 文本帧并完成 Noise_NK 响应握手。

    安全红线：
    - 若缺少 protected 字段且 require_protected_mode=True，固定以 1008 拒绝；
    - 若携带了 protected 字段但格式损坏、版本不支持或认证失败，绝不降级至 legacy，直接拒绝。
    """
    if not isinstance(hello_text, str):
        raise SecureChannelRejectedError(
            "Invalid hello message",
            PROTECTED_MODE_REQUIRED_CLOSE_CODE,
            "Invalid hello message",
        )
    try:
        parsed = json.loads(hello_text)
    except json.JSONDecodeError as exc:
        raise SecureChannelRejectedError(
            "Invalid hello message",
            PROTECTED_MODE_REQUIRED_CLOSE_CODE,
            "Invalid hello message",
        ) from exc

    if (
        not isinstance(parsed, dict)
        or parsed.get("type") != "e2ee_hello"
        or not isinstance(parsed.get("key"), str)
        or not parsed["key"].strip()
        or not _is_valid_capabilities(parsed.get("capabilities"))
    ):
        raise SecureChannelRejectedError(
            "Invalid hello message",
            PROTECTED_MODE_REQUIRED_CLOSE_CODE,
            "Invalid hello message",
        )

    # 校验外层路由公钥规范性（与 Relay 节点校验标准一致）
    try:
        validate_x25519_public_key_b64(parsed["key"])
    except NoiseProtocolError as exc:
        raise SecureChannelRejectedError(
            str(exc),
            PROTECTED_MODE_REQUIRED_CLOSE_CODE,
            "Invalid handshake key",
        ) from exc

    if "protected" not in parsed:
        if require_protected_mode:
            raise SecureChannelRejectedError(
                "client offered only legacy endpoint security",
                PROTECTED_MODE_REQUIRED_CLOSE_CODE,
                PROTECTED_MODE_REQUIRED_CLOSE_REASON,
            )
        raise SecureChannelRejectedError(
            "legacy endpoint security is not enabled in Noise_NK responder",
            PROTECTED_MODE_REQUIRED_CLOSE_CODE,
            PROTECTED_MODE_REQUIRED_CLOSE_REASON,
        )

    # 只要 protected 字段出现，就绝对禁止任何形式降级
    protected = parsed["protected"]
    if not _is_valid_protected_envelope(protected):
        raise SecureChannelRejectedError(
            "malformed protected hello envelope",
            PROTECTED_MODE_REQUIRED_CLOSE_CODE,
            "malformed protected hello envelope",
        )
    if protected["v"] != PROTECTED_ENVELOPE_VERSION:
        raise SecureChannelRejectedError(
            "unsupported protected envelope version",
            PROTECTED_MODE_REQUIRED_CLOSE_CODE,
            "unsupported protected envelope version",
        )

    try:
        msg1 = _decode_base64_payload(protected["message"])
        responder = NoiseNKResponder(
            daemon_private_key,
            prologue=NOISE_PROLOGUE,
            ephemeral_private_key=ephemeral_private_key,
        )
        offered_binary = _decode_params(responder.read_message(msg1))
        selected_binary = offered_binary
        msg2 = responder.write_message(_encode_params(selected_binary))
        send_cipher, recv_cipher = responder.split()
    except NoiseProtocolError as exc:
        raise SecureChannelRejectedError(
            str(exc),
            PROTECTED_MODE_REQUIRED_CLOSE_CODE,
            str(exc),
        ) from exc

    ready_envelope = {
        "type": "e2ee_ready",
        "protected": {
            "v": PROTECTED_ENVELOPE_VERSION,
            "message": base64.b64encode(msg2).decode("ascii"),
        },
    }
    ready_text = json.dumps(ready_envelope, separators=(",", ":"))
    codec = ProtectedCodec(send_cipher, recv_cipher, binary_ciphertext=selected_binary)
    return DaemonHandshakeResult(
        codec=codec,
        hello_text=hello_text,
        ready_text=ready_text,
        binary_ciphertext=selected_binary,
    )


def create_client_hello(
    daemon_public_key: bytes,
    *,
    binary_ciphertext: bool = True,
    ephemeral_private_key: bytes | None = None,
) -> tuple[NoiseNKInitiator, str]:
    """客户端构造 Noise_NK 首条握手消息 e2ee_hello，返回 (initiator, hello_json_text)。"""
    if len(daemon_public_key) != DH_BYTES:
        raise NoiseProtocolError("daemon public key must be 32 bytes")
    initiator = NoiseNKInitiator(
        daemon_public_key,
        prologue=NOISE_PROLOGUE,
        ephemeral_private_key=ephemeral_private_key,
    )
    initiator._offered_binary_ciphertext = bool(binary_ciphertext)
    msg1 = initiator.write_message(_encode_params(binary_ciphertext))
    # 外层 key 单独生成以与 Noise 临时私钥彻底隔离，同时满足 Relay 公钥规范校验
    _, outer_pub = generate_x25519_keypair()
    hello_envelope = {
        "type": "e2ee_hello",
        "key": base64.b64encode(outer_pub).decode("ascii"),
        "capabilities": {"binaryCiphertext": bool(binary_ciphertext)},
        "protected": {
            "v": PROTECTED_ENVELOPE_VERSION,
            "message": base64.b64encode(msg1).decode("ascii"),
        },
    }
    return initiator, json.dumps(hello_envelope, separators=(",", ":"))


def complete_client_handshake(initiator: NoiseNKInitiator, ready_text: str) -> ProtectedCodec:
    """客户端消费守护进程返回的 e2ee_ready 文本帧，完成 Noise_NK 握手并生成 ProtectedCodec。"""
    if not isinstance(ready_text, str):
        raise NoiseProtocolError("malformed ready envelope")
    try:
        parsed = json.loads(ready_text)
    except json.JSONDecodeError as exc:
        raise NoiseProtocolError("malformed ready envelope") from exc

    if (
        not isinstance(parsed, dict)
        or parsed.get("type") != "e2ee_ready"
        or not _is_valid_capabilities(parsed.get("capabilities"))
        or "protected" not in parsed
        or not _is_valid_protected_envelope(parsed["protected"])
    ):
        raise NoiseProtocolError("malformed ready envelope")

    protected = parsed["protected"]
    if protected["v"] != PROTECTED_ENVELOPE_VERSION:
        raise NoiseProtocolError("unsupported protected envelope version")

    msg2 = _decode_base64_payload(protected["message"])
    selected_binary = _decode_params(initiator.read_message(msg2))
    offered_binary = getattr(initiator, "_offered_binary_ciphertext", True)
    if selected_binary and not offered_binary:
        raise NoiseProtocolError("daemon selected an unoffered parameter")

    send_cipher, recv_cipher = initiator.split()
    return ProtectedCodec(send_cipher, recv_cipher, binary_ciphertext=selected_binary)
