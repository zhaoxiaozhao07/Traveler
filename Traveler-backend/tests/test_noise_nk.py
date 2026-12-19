"""Noise_NK_25519_ChaChaPoly_SHA256、ProtectedRecord 与跨语言互操作单元测试。"""

from __future__ import annotations

import base64
import json
import subprocess
import tracemalloc
from pathlib import Path

import pytest

from app.transport.noise_nk import (
    CLIENT_HANDSHAKE_FAILED_CLOSE_CODE,
    CLIENT_RECORD_FAILURE_CLOSE_CODE,
    DAEMON_RECORD_FAILURE_CLOSE_CODE,
    LOW_ORDER_X25519_PUBLIC_KEYS,
    MAX_CHUNK_DATA_BYTES,
    MAX_NONCE,
    NOISE_PROLOGUE,
    NOISE_PROTOCOL_NAME,
    PROTECTED_MODE_REQUIRED_CLOSE_CODE,
    PROTECTED_MODE_REQUIRED_CLOSE_REASON,
    REHANDSHAKE_MISMATCH_CLOSE_REASON,
    REHANDSHAKE_REJECTION_CODE,
    CipherState,
    DaemonHandshakeResult,
    NoiseNKInitiator,
    NoiseNKResponder,
    NoiseProtocolError,
    ProtectedCodec,
    SecureChannelRejectedError,
    accept_daemon_handshake,
    complete_client_handshake,
    create_client_hello,
    decode_protected_record,
    encode_protected_record,
    generate_x25519_keypair,
    protected_record_byte_length,
    validate_x25519_public_key_b64,
    x25519_public_from_private,
)

FIXTURE_PATH = (
    Path(__file__).resolve().parents[1]
    / "references"
    / "paseo"
    / "packages"
    / "relay"
    / "src"
    / "noise"
    / "fixtures"
    / "nk-25519-chachapoly-sha256.json"
)


def _frame_of(length: int) -> bytes:
    """生成确定性字节序列用于多块加解密校验。"""
    return bytes((i * 7 + 3) & 0xFF for i in range(length))


def _cipher_pair() -> tuple[CipherState, CipherState]:
    key = bytes(range(1, 33))
    sender = CipherState()
    receiver = CipherState()
    sender.initialize_key(key)
    receiver.initialize_key(key)
    return sender, receiver


def _reencrypt_chunk(sender: CipherState, plaintext: bytes) -> bytes:
    ct = sender.encrypt_with_ad(b"", plaintext)
    return len(ct).to_bytes(2, "big") + ct


def _chunk_plaintext(kind: int, flags: int, total: int, data: bytes) -> bytes:
    return bytes((kind, flags)) + total.to_bytes(4, "big") + data


# =============================================================================
# 1. 官方 Noise_NK 标准测试向量校验
# =============================================================================


def test_official_noise_nk_vectors() -> None:
    """加载并逐字节验证 paseo 参考仓中的全部 Noise_NK_25519_ChaChaPoly_SHA256 标准向量。"""
    assert FIXTURE_PATH.exists(), f"缺少标准向量文件: {FIXTURE_PATH}"
    data = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    vectors = data["vectors"]
    assert len(vectors) >= 2

    for vector in vectors:
        assert vector["name"].encode("ascii") == NOISE_PROTOCOL_NAME
        resp_static_sk = bytes.fromhex(vector["resp_static"])
        resp_static_pk = x25519_public_from_private(resp_static_sk)
        assert resp_static_pk.hex() == vector["init_remote_static"]

        initiator = NoiseNKInitiator(
            bytes.fromhex(vector["init_remote_static"]),
            prologue=bytes.fromhex(vector["init_prologue"]),
            ephemeral_private_key=bytes.fromhex(vector["init_ephemeral"]),
        )
        responder = NoiseNKResponder(
            resp_static_sk,
            prologue=bytes.fromhex(vector["resp_prologue"]),
            ephemeral_private_key=bytes.fromhex(vector["resp_ephemeral"]),
        )

        messages = vector["messages"]
        m1, m2, *transport = messages

        wire_m1 = initiator.write_message(bytes.fromhex(m1["payload"]))
        assert wire_m1.hex() == m1["ciphertext"]
        assert responder.read_message(wire_m1).hex() == m1["payload"]

        wire_m2 = responder.write_message(bytes.fromhex(m2["payload"]))
        assert wire_m2.hex() == m2["ciphertext"]
        assert initiator.read_message(wire_m2).hex() == m2["payload"]

        assert initiator.is_complete() is True
        assert responder.is_complete() is True
        if "handshake_hash" in vector:
            assert initiator.handshake_hash().hex() == vector["handshake_hash"]
            assert responder.handshake_hash().hex() == vector["handshake_hash"]

        init_send, init_recv = initiator.split()
        resp_send, resp_recv = responder.split()

        for idx, msg in enumerate(transport):
            from_initiator = (idx % 2) == 0
            sender = init_send if from_initiator else resp_send
            receiver = resp_recv if from_initiator else init_recv
            payload = bytes.fromhex(msg["payload"])
            ct = sender.encrypt_with_ad(b"", payload)
            assert ct.hex() == msg["ciphertext"]
            assert receiver.decrypt_with_ad(b"", ct) == payload


# =============================================================================
# 2. 本机 Node.js 跨语言逐字节互操作测试
# =============================================================================

_NODE_NOISE_INTEROP_SCRIPT = r"""
import crypto from "node:crypto";
import fs from "node:fs";

const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function x25519PublicKey(privBytes) {
  const priv = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, Buffer.from(privBytes)]),
    format: "der",
    type: "pkcs8",
  });
  const spki = crypto.createPublicKey(priv).export({ format: "der", type: "spki" });
  return new Uint8Array(spki.subarray(spki.length - 32));
}

function x25519Dh(privBytes, pubBytes) {
  const priv = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, Buffer.from(privBytes)]),
    format: "der",
    type: "pkcs8",
  });
  const pub = crypto.createPublicKey({
    key: Buffer.concat([SPKI_X25519_PREFIX, Buffer.from(pubBytes)]),
    format: "der",
    type: "spki",
  });
  return new Uint8Array(crypto.diffieHellman({ privateKey: priv, publicKey: pub }));
}

function sha256(buf) {
  return new Uint8Array(crypto.createHash("sha256").update(buf).digest());
}

function hmacSha256(key, data) {
  return new Uint8Array(crypto.createHmac("sha256", key).update(data).digest());
}

function hkdf2(ck, ikm) {
  const tempKey = hmacSha256(ck, ikm);
  const o1 = hmacSha256(tempKey, Uint8Array.from([0x01]));
  const o2 = hmacSha256(tempKey, Buffer.concat([o1, Uint8Array.from([0x02])]));
  return [o1, o2];
}

function encodeNonce(n) {
  const b = Buffer.alloc(12);
  b.writeBigUInt64LE(n, 4);
  return b;
}

class CipherState {
  constructor() { this.k = null; this.n = 0n; }
  init(k) { this.k = k; this.n = 0n; }
  encrypt(ad, pt) {
    if (!this.k) return Buffer.from(pt);
    const nonce = encodeNonce(this.n++);
    const cipher = crypto.createCipheriv("chacha20-poly1305", this.k, nonce, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(ad));
    const c = Buffer.concat([cipher.update(pt), cipher.final()]);
    return Buffer.concat([c, cipher.getAuthTag()]);
  }
  decrypt(ad, ct) {
    if (!this.k) return Buffer.from(ct);
    const buf = Buffer.from(ct);
    const body = buf.subarray(0, buf.length - 16);
    const tag = buf.subarray(buf.length - 16);
    const nonce = encodeNonce(this.n);
    const decipher = crypto.createDecipheriv("chacha20-poly1305", this.k, nonce, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(ad));
    decipher.setAuthTag(tag);
    const p = Buffer.concat([decipher.update(body), decipher.final()]);
    this.n += 1n;
    return p;
  }
}

class SymmetricState {
  constructor(name) {
    const raw = Buffer.from(name, "ascii");
    this.h = raw.length <= 32 ? Buffer.concat([raw, Buffer.alloc(32 - raw.length)]) : Buffer.from(sha256(raw));
    this.ck = Buffer.from(this.h);
    this.cipher = new CipherState();
  }
  mixKey(ikm) {
    const [ck, k] = hkdf2(this.ck, ikm);
    this.ck = Buffer.from(ck);
    this.cipher.init(k);
  }
  mixHash(data) {
    this.h = Buffer.from(sha256(Buffer.concat([this.h, Buffer.from(data)])));
  }
  encryptAndHash(pt) {
    const ct = this.cipher.encrypt(this.h, pt);
    this.mixHash(ct);
    return ct;
  }
  decryptAndHash(ct) {
    const pt = this.cipher.decrypt(this.h, ct);
    this.mixHash(ct);
    return pt;
  }
  split() {
    const [k1, k2] = hkdf2(this.ck, Buffer.alloc(0));
    const c1 = new CipherState(); const c2 = new CipherState();
    c1.init(k1); c2.init(k2);
    return [c1, c2];
  }
}

const MAX_CHUNK = 65513;

function encodeProtectedRecord(kind, frameBytes, sender) {
  const buf = Buffer.from(frameBytes);
  const chunks = Math.max(1, Math.ceil(buf.length / MAX_CHUNK));
  const parts = [];
  for (let i = 0; i < chunks; i++) {
    const start = i * MAX_CHUNK;
    const slice = buf.subarray(start, Math.min(buf.length, start + MAX_CHUNK));
    const header = Buffer.alloc(6);
    header[0] = kind === "text" ? 0x00 : 0x01;
    header[1] = (i === 0 ? 0x01 : 0) | (i === chunks - 1 ? 0x02 : 0);
    header.writeUInt32BE(buf.length, 2);
    const ct = sender.encrypt(Buffer.alloc(0), Buffer.concat([header, slice]));
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(ct.length, 0);
    parts.push(lenBuf, ct);
  }
  return Buffer.concat(parts);
}

function decodeProtectedRecord(recordBuf, receiver) {
  const rec = Buffer.from(recordBuf);
  let offset = 0;
  let kind = null;
  let total = 0;
  const chunks = [];
  while (offset < rec.length) {
    const ctLen = rec.readUInt16BE(offset);
    offset += 2;
    const pt = receiver.decrypt(Buffer.alloc(0), rec.subarray(offset, offset + ctLen));
    offset += ctLen;
    kind = pt[0] === 0x00 ? "text" : "binary";
    total = pt.readUInt32BE(2);
    chunks.push(pt.subarray(6));
  }
  const assembled = Buffer.concat(chunks);
  if (assembled.length !== total) throw new Error("length mismatch");
  return { kind, data: assembled };
}

const input = JSON.parse(fs.readFileSync(0, "utf8"));

// 首先在 Node.js 侧自验全部官方测试向量，确认参考实现无误
const fixture = JSON.parse(fs.readFileSync(input.fixturePath, "utf8"));
for (const vec of fixture.vectors) {
  const rsPub = x25519PublicKey(Buffer.from(vec.resp_static, "hex"));
  if (Buffer.from(rsPub).toString("hex") !== vec.init_remote_static) {
    throw new Error("Node x25519 public key mismatch");
  }
  const initS = new SymmetricState("Noise_NK_25519_ChaChaPoly_SHA256");
  initS.mixHash(Buffer.from(vec.init_prologue, "hex"));
  initS.mixHash(Buffer.from(vec.init_remote_static, "hex"));
  const iePriv = Buffer.from(vec.init_ephemeral, "hex");
  const iePub = x25519PublicKey(iePriv);
  initS.mixHash(iePub);
  initS.mixKey(x25519Dh(iePriv, rsPub));
  const msg1 = Buffer.concat([iePub, initS.encryptAndHash(Buffer.from(vec.messages[0].payload, "hex"))]);
  if (msg1.toString("hex") !== vec.messages[0].ciphertext) {
    throw new Error("Node msg1 mismatch vector");
  }
}

// 作为 Daemon Responder 消费 Python 发来的 e2ee_hello 并生成 e2ee_ready + 加解密多条 ProtectedRecord
const daemonPriv = Buffer.from(input.daemonPrivHex, "hex");
const daemonPub = x25519PublicKey(daemonPriv);
const daemonEph = Buffer.from(input.daemonEphHex, "hex");
const daemonEphPub = x25519PublicKey(daemonEph);

const hello = JSON.parse(input.helloText);
const msg1 = Buffer.from(hello.protected.message, "base64");
const sym = new SymmetricState("Noise_NK_25519_ChaChaPoly_SHA256");
sym.mixHash(Buffer.from("paseo-relay-e2ee/1", "ascii"));
sym.mixHash(daemonPub);
const re = msg1.subarray(0, 32);
sym.mixHash(re);
sym.mixKey(x25519Dh(daemonPriv, re));
const offeredParams = sym.decryptAndHash(msg1.subarray(32));

sym.mixHash(daemonEphPub);
sym.mixKey(x25519Dh(daemonEph, re));
const msg2 = Buffer.concat([daemonEphPub, sym.encryptAndHash(offeredParams)]);
const readyText = JSON.stringify({
  type: "e2ee_ready",
  protected: { v: 1, message: msg2.toString("base64") },
});
const [c1, c2] = sym.split(); // responder: send=c2, receive=c1

const decodedFromPython = input.clientRecordsB64.map((b64) => {
  const dec = decodeProtectedRecord(Buffer.from(b64, "base64"), c1);
  return {
    kind: dec.kind,
    dataB64: dec.data.toString("base64"),
  };
});

const serverRecordsB64 = input.serverPayloads.map((item) => {
  const raw = Buffer.from(item.dataB64, "base64");
  const rec = encodeProtectedRecord(item.kind, raw, c2);
  return rec.toString("base64");
});

process.stdout.write(JSON.stringify({
  readyText,
  handshakeHashHex: sym.h.toString("hex"),
  decodedFromPython,
  serverRecordsB64,
}));
"""


def test_cross_language_node_js_byte_exact_interop() -> None:
    """使用本机 Node.js 独立参考实现与 Python noise_nk 进行双向握手与多块 ProtectedRecord 逐字节互操作校验。"""
    daemon_priv = bytes.fromhex("4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893")
    daemon_pub = x25519_public_from_private(daemon_priv)
    client_eph = bytes.fromhex("893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a")
    daemon_eph = bytes.fromhex("bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b")

    # Python 客户端发起握手
    py_initiator, hello_text = create_client_hello(
        daemon_pub,
        binary_ciphertext=True,
        ephemeral_private_key=client_eph,
    )
    # 同时在 Python 本地跑一次相同确定性临时密钥的 Daemon 握手，用于逐字节比对 readyText 与密文
    py_daemon_res = accept_daemon_handshake(
        hello_text,
        daemon_priv,
        require_protected_mode=True,
        ephemeral_private_key=daemon_eph,
    )
    py_client_codec = complete_client_handshake(py_initiator, py_daemon_res.ready_text)

    # Python 客户端加密 3 条不同尺寸的业务帧（0 字节、中文 JSON、跨 2 块二进制 > 65513B）
    client_text_msg = json.dumps({"type": "chat", "text": "你好，Traveler 中转隧道！"}, ensure_ascii=False)
    client_empty_msg = b""
    client_large_bin = _frame_of(MAX_CHUNK_DATA_BYTES * 2 + 37)

    is_bin1, wire_c1 = py_client_codec.encrypt(client_text_msg)
    is_bin2, wire_c2 = py_client_codec.encrypt(client_empty_msg)
    is_bin3, wire_c3 = py_client_codec.encrypt(client_large_bin)
    assert (is_bin1, is_bin2, is_bin3) == (True, True, True)
    assert isinstance(wire_c1, bytes) and isinstance(wire_c2, bytes) and isinstance(wire_c3, bytes)

    server_text = "来自 Node.js 守护进程的响应消息"
    server_large_bin = _frame_of(MAX_CHUNK_DATA_BYTES + 512)

    node_payload = {
        "fixturePath": str(FIXTURE_PATH),
        "daemonPrivHex": daemon_priv.hex(),
        "daemonEphHex": daemon_eph.hex(),
        "helloText": hello_text,
        "clientRecordsB64": [
            base64.b64encode(wire_c1).decode("ascii"),
            base64.b64encode(wire_c2).decode("ascii"),
            base64.b64encode(wire_c3).decode("ascii"),
        ],
        "serverPayloads": [
            {"kind": "text", "dataB64": base64.b64encode(server_text.encode("utf-8")).decode("ascii")},
            {"kind": "binary", "dataB64": base64.b64encode(server_large_bin).decode("ascii")},
        ],
    }

    proc = subprocess.run(
        ["node", "--input-type=module", "-e", _NODE_NOISE_INTEROP_SCRIPT],
        input=json.dumps(node_payload),
        text=True,
        capture_output=True,
        check=False,
        timeout=15,
    )
    assert proc.returncode == 0, f"Node.js 互操作脚本失败: {proc.stderr}"
    node_out = json.loads(proc.stdout)

    # 1. 守护进程生成的 e2ee_ready 必须与 Python 确定性输出逐字节完全一致
    assert node_out["readyText"] == py_daemon_res.ready_text

    # 2. Node.js 正确解密 Python 发出的 3 条记录（含多块二进制）
    decoded_py = node_out["decodedFromPython"]
    assert decoded_py[0]["kind"] == "text"
    assert base64.b64decode(decoded_py[0]["dataB64"]).decode("utf-8") == client_text_msg
    assert decoded_py[1]["kind"] == "binary"
    assert base64.b64decode(decoded_py[1]["dataB64"]) == client_empty_msg
    assert decoded_py[2]["kind"] == "binary"
    assert base64.b64decode(decoded_py[2]["dataB64"]) == client_large_bin

    # 3. Node.js 加密发回的 2 条记录既能被 Python 客户端解密，又与 Python 守护进程确定性密文逐字节一致
    node_s1 = base64.b64decode(node_out["serverRecordsB64"][0])
    node_s2 = base64.b64decode(node_out["serverRecordsB64"][1])
    _, py_s1 = py_daemon_res.codec.encrypt(server_text)
    _, py_s2 = py_daemon_res.codec.encrypt(server_large_bin)
    assert node_s1 == py_s1
    assert node_s2 == py_s2

    assert py_client_codec.decrypt(True, node_s1) == server_text
    assert py_client_codec.decrypt(True, node_s2) == server_large_bin


# =============================================================================
# 3. ProtectedRecord 分块、防重放、防篡改与防爆内存校验
# =============================================================================


@pytest.mark.parametrize(
    ("kind", "length"),
    [
        ("text", 0),
        ("binary", 0),
        ("binary", 100),
        ("text", MAX_CHUNK_DATA_BYTES),
        ("binary", MAX_CHUNK_DATA_BYTES + 1),
        ("text", MAX_CHUNK_DATA_BYTES * 3),
        ("binary", MAX_CHUNK_DATA_BYTES * 3 + 17),
    ],
)
def test_protected_record_round_trips(kind: str, length: int) -> None:
    """验证 0 字节、单块边界与多块 ProtectedRecord 编解码往返及精确长度计算。"""
    sender, receiver = _cipher_pair()
    frame = _frame_of(length)
    record = encode_protected_record(kind, frame, sender)  # type: ignore[arg-type]
    assert len(record) == protected_record_byte_length(length)
    decoded_kind, decoded_data = decode_protected_record(record, receiver)
    assert decoded_kind == kind
    assert decoded_data == frame
    assert receiver.nonce() == sender.nonce()


def test_protected_record_rejects_replay_tampering_and_framing_attacks() -> None:
    """验证重放、篡改 Tag、记录拼接、拆分截断、尾随字节与元数据不一致全部被拦截。"""
    # 1. 重放同一记录
    sender, receiver = _cipher_pair()
    rec = encode_protected_record("text", b"once-only", sender)
    assert decode_protected_record(rec, receiver) == ("text", b"once-only")
    with pytest.raises(NoiseProtocolError, match="authentication failed"):
        decode_protected_record(rec, receiver)

    # 2. 篡改 Tag 或密文不推进接收计数器
    sender, receiver = _cipher_pair()
    rec = encode_protected_record("binary", _frame_of(MAX_CHUNK_DATA_BYTES + 5), sender)
    tampered = bytearray(rec)
    tampered[12] ^= 0x01
    with pytest.raises(NoiseProtocolError, match="authentication failed"):
        decode_protected_record(bytes(tampered), receiver)
    assert receiver.nonce() == 0

    # 3. 拼接两条合法记录
    sender, receiver = _cipher_pair()
    a = encode_protected_record("text", _frame_of(10), sender)
    b = encode_protected_record("text", _frame_of(10), sender)
    with pytest.raises(NoiseProtocolError):
        decode_protected_record(a + b, receiver)

    # 4. 截断多块记录（缺失末块）
    sender, receiver = _cipher_pair()
    multi = encode_protected_record("binary", _frame_of(MAX_CHUNK_DATA_BYTES * 2), sender)
    first_chunk_len = 2 + int.from_bytes(multi[:2], "big")
    with pytest.raises(NoiseProtocolError, match="record length mismatch"):
        decode_protected_record(multi[:first_chunk_len], receiver)

    # 5. 空记录与尾随字节
    sender, receiver = _cipher_pair()
    with pytest.raises(NoiseProtocolError, match="empty record"):
        decode_protected_record(b"", receiver)
    valid_rec = encode_protected_record("text", b"abc", sender)
    with pytest.raises(NoiseProtocolError):
        decode_protected_record(valid_rec + b"\x00", receiver)

    # 6. 精确整块后伪造额外 0 字节 FINAL 块
    sender, receiver = _cipher_pair()
    forged_extra_final = _reencrypt_chunk(
        sender, _chunk_plaintext(0x00, 0x01, MAX_CHUNK_DATA_BYTES, _frame_of(MAX_CHUNK_DATA_BYTES))
    ) + _reencrypt_chunk(sender, _chunk_plaintext(0x00, 0x02, MAX_CHUNK_DATA_BYTES, b""))
    with pytest.raises(NoiseProtocolError):
        decode_protected_record(forged_extra_final, receiver)

    # 7. 保留 flag / 非法 kind / 块间 kind 或 totalLength 变更
    bad_cases = [
        [_chunk_plaintext(0x00, 0x01 | 0x02 | 0x04, 1, b"\x01")],
        [_chunk_plaintext(0x02, 0x03, 1, b"\x01")],
        [
            _chunk_plaintext(0x00, 0x01, MAX_CHUNK_DATA_BYTES + 1, _frame_of(MAX_CHUNK_DATA_BYTES)),
            _chunk_plaintext(0x01, 0x02, MAX_CHUNK_DATA_BYTES + 1, b"\x01"),
        ],
        [
            _chunk_plaintext(0x00, 0x01, MAX_CHUNK_DATA_BYTES + 1, _frame_of(MAX_CHUNK_DATA_BYTES)),
            _chunk_plaintext(0x00, 0x02, MAX_CHUNK_DATA_BYTES + 2, b"\x01\x02"),
        ],
    ]
    for chunks in bad_cases:
        s_bad, r_bad = _cipher_pair()
        wire = b"".join(_reencrypt_chunk(s_bad, pt) for pt in chunks)
        with pytest.raises(NoiseProtocolError):
            decode_protected_record(wire, r_bad)


def test_protected_record_forged_total_length_rejected_before_allocation() -> None:
    """验证首块伪造超大 totalLength 时在分配缓冲区之前即被拦截，不会触发 OOM。"""
    sender, receiver = _cipher_pair()
    claimed_huge = 512 * 1024 * 1024  # 512 MiB
    forged = _reencrypt_chunk(sender, _chunk_plaintext(0x01, 0x01, claimed_huge, b"\x42"))

    tracemalloc.start()
    try:
        before_current, _ = tracemalloc.get_traced_memory()
        with pytest.raises(NoiseProtocolError, match="record length mismatch"):
            decode_protected_record(forged, receiver)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert peak - before_current < 1024 * 1024


# =============================================================================
# 4. CipherState 计数器溢出与密钥擦除、X25519 低阶点黑名单校验
# =============================================================================


def test_cipher_state_nonce_exhaustion_and_clear() -> None:
    """验证 CipherState 在 2^64-1 处严格阻断回绕、验签失败不递增以及 clear 擦除状态。"""
    key = bytes(range(1, 33))
    sender = CipherState()
    receiver = CipherState()
    sender.initialize_key(key, nonce=MAX_NONCE - 1)
    receiver.initialize_key(key, nonce=MAX_NONCE - 1)

    last_ct = sender.encrypt_with_ad(b"", b"last")
    assert sender.nonce() == MAX_NONCE
    with pytest.raises(NoiseProtocolError, match="nonce exhausted"):
        sender.encrypt_with_ad(b"", b"overflow")

    bad_ct = bytearray(last_ct)
    bad_ct[0] ^= 0xFF
    with pytest.raises(NoiseProtocolError, match="authentication failed"):
        receiver.decrypt_with_ad(b"", bytes(bad_ct))
    assert receiver.nonce() == MAX_NONCE - 1

    assert receiver.decrypt_with_ad(b"", last_ct) == b"last"
    assert receiver.nonce() == MAX_NONCE
    with pytest.raises(NoiseProtocolError, match="nonce exhausted"):
        receiver.decrypt_with_ad(b"", last_ct)

    sender.clear()
    assert sender.has_key() is False
    assert sender.nonce() == MAX_NONCE
    # 密钥擦除后严禁退化为明文透传，所有加密/解密入口必须抛 NoiseProtocolError
    with pytest.raises(NoiseProtocolError, match="cleared"):
        sender.encrypt_with_ad(b"", b"must-not-leak")
    with pytest.raises(NoiseProtocolError, match="cleared"):
        sender.decrypt_with_ad(b"", b"must-not-accept")
    with pytest.raises(NoiseProtocolError, match="cleared"):
        encode_protected_record("text", b"must-not-leak", sender)
    with pytest.raises(NoiseProtocolError, match="cleared"):
        decode_protected_record(b"\x00\x16" + b"\x00" * 22, sender)

    # 未装载密钥的 CipherState 同样不可直接用于 ProtectedRecord
    uninit = CipherState()
    with pytest.raises(NoiseProtocolError, match="uninitialized"):
        encode_protected_record("text", b"plain", uninit)
    with pytest.raises(NoiseProtocolError, match="uninitialized"):
        decode_protected_record(b"\x00\x16" + b"\x00" * 22, uninit)


def test_validate_x25519_public_key_rejects_low_order_and_non_canonical() -> None:
    """验证全部 7 个 X25519 低阶点、非规范大坐标及畸形 Base64 全部被严格拦截。"""
    # 合法随机公钥应通过
    _, valid_pub = generate_x25519_keypair()
    valid_b64 = base64.b64encode(valid_pub).decode("ascii")
    assert validate_x25519_public_key_b64(valid_b64) == valid_pub

    # 全部 7 个低阶点黑名单必须被拒绝（其中 2 个同时属于 >= 2^255-19 非规范坐标，先触发有限域校验）
    assert len(LOW_ORDER_X25519_PUBLIC_KEYS) == 7
    for bad_raw in LOW_ORDER_X25519_PUBLIC_KEYS:
        bad_b64 = base64.b64encode(bad_raw).decode("ascii")
        with pytest.raises(NoiseProtocolError, match="low-order|non-canonical X25519"):
            validate_x25519_public_key_b64(bad_b64)

    # >= 2^255 - 19 与高位 bit255=1 的非规范坐标必须被拒绝
    p_bytes = ((1 << 255) - 19).to_bytes(32, "little")
    high_bit_bytes = bytearray(valid_pub)
    high_bit_bytes[31] |= 0x80
    for non_canonical in (p_bytes, bytes(high_bit_bytes)):
        with pytest.raises(NoiseProtocolError, match="non-canonical X25519"):
            validate_x25519_public_key_b64(base64.b64encode(non_canonical).decode("ascii"))

    # 缺失 '=' 填充、URL-safe、非零尾位、长度错误必须被拒绝
    unpadded = valid_b64.rstrip("=")
    # 改动 44 字符 Base64 倒数第 2 个字符的低 2 位构造非零尾位
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    last_char = valid_b64[-2]
    idx = alphabet.index(last_char)
    non_zero_tail = valid_b64[:-2] + alphabet[idx ^ 0x01] + "="
    url_safe = base64.urlsafe_b64encode(bytes([0xFB] * 31 + [0x10])).decode("ascii")

    for malformed in ("", unpadded, non_zero_tail, url_safe, "AAAA", "not-base64!!!"):
        with pytest.raises(NoiseProtocolError):
            validate_x25519_public_key_b64(malformed)


# =============================================================================
# 5. 高层握手安全策略、不降级与 ProtectedCodec 契约校验
# =============================================================================


def test_handshake_policies_and_no_downgrade() -> None:
    """验证缺少 protected 返回 1008、损坏 protected 绝不降级以及合法握手双向加解密。"""
    assert PROTECTED_MODE_REQUIRED_CLOSE_CODE == 1008
    assert PROTECTED_MODE_REQUIRED_CLOSE_REASON == "protected endpoint security required"
    assert REHANDSHAKE_REJECTION_CODE == 1008
    assert REHANDSHAKE_MISMATCH_CLOSE_REASON == "E2EE re-handshake transcript mismatch"
    assert DAEMON_RECORD_FAILURE_CLOSE_CODE == 1011
    assert CLIENT_HANDSHAKE_FAILED_CLOSE_CODE == 4002
    assert CLIENT_RECORD_FAILURE_CLOSE_CODE == 4003

    daemon_sk, daemon_pk = generate_x25519_keypair()
    _, client_outer_pk = generate_x25519_keypair()
    outer_key_b64 = base64.b64encode(client_outer_pk).decode("ascii")

    # 1. 缺少 protected 且 require_protected_mode=True -> 1008 精准拒绝
    legacy_hello = json.dumps({"type": "e2ee_hello", "key": outer_key_b64})
    with pytest.raises(SecureChannelRejectedError) as exc_info:
        accept_daemon_handshake(legacy_hello, daemon_sk, require_protected_mode=True)
    assert exc_info.value.close_code == PROTECTED_MODE_REQUIRED_CLOSE_CODE
    assert exc_info.value.close_reason == PROTECTED_MODE_REQUIRED_CLOSE_REASON

    # 2. 存在 protected 但格式损坏/版本错/验签失败 -> 绝不降级（即便 require_protected_mode=False）
    _, valid_hello_text = create_client_hello(daemon_pk)
    valid_hello_obj = json.loads(valid_hello_text)
    corrupted_msg = bytearray(base64.b64decode(valid_hello_obj["protected"]["message"]))
    corrupted_msg[-1] ^= 0x01

    other_sk, _ = generate_x25519_keypair()
    malformed_hellos = [
        json.dumps({**valid_hello_obj, "protected": None}),
        json.dumps({**valid_hello_obj, "protected": "broken"}),
        json.dumps({**valid_hello_obj, "protected": {"v": 2, "message": valid_hello_obj["protected"]["message"]}}),
        json.dumps({**valid_hello_obj, "protected": {"v": True, "message": valid_hello_obj["protected"]["message"]}}),
        json.dumps({**valid_hello_obj, "protected": {"v": 1, "message": ""}}),
        json.dumps({**valid_hello_obj, "protected": {"v": 1, "message": base64.b64encode(bytes(corrupted_msg)).decode("ascii")}}),
    ]
    for bad_hello in malformed_hellos:
        for req_mode in (True, False):
            with pytest.raises(SecureChannelRejectedError) as rej:
                accept_daemon_handshake(bad_hello, daemon_sk, require_protected_mode=req_mode)
            assert rej.value.close_code == 1008

    # 用错误的守护进程私钥解合法 hello 也必须拒绝
    with pytest.raises(SecureChannelRejectedError):
        accept_daemon_handshake(valid_hello_text, other_sk, require_protected_mode=False)

    # 3. 完整成功握手（二进制与非二进制回退两种模式）
    for binary_mode in (True, False):
        initiator, hello_text = create_client_hello(daemon_pk, binary_ciphertext=binary_mode)
        res = accept_daemon_handshake(hello_text, daemon_sk, require_protected_mode=True)
        assert isinstance(res, DaemonHandshakeResult)
        assert res.hello_text == hello_text
        assert res.binary_ciphertext is binary_mode
        assert isinstance(res.codec, ProtectedCodec)
        assert res.codec.mode == "protected_noise_nk"
        assert callable(res.codec.encrypt)
        assert callable(res.codec.decrypt)
        assert callable(res.codec.clear)

        client_codec = complete_client_handshake(initiator, res.ready_text)
        assert client_codec.binary_ciphertext is binary_mode

        c_is_bin, c_wire = client_codec.encrypt("你好世界")
        assert c_is_bin is binary_mode
        assert res.codec.decrypt(c_is_bin, c_wire) == "你好世界"

        d_is_bin, d_wire = res.codec.encrypt(b"\x00\x01\x02\xff")
        assert d_is_bin is binary_mode
        assert client_codec.decrypt(d_is_bin, d_wire) == b"\x00\x01\x02\xff"

        # 反射攻击（客户端把自身加密的帧交回自身解密）必须失败
        with pytest.raises(NoiseProtocolError):
            client_codec.decrypt(c_is_bin, c_wire)

        # 通道打开后收到未加密明文 JSON 必须拒绝
        with pytest.raises(NoiseProtocolError, match="plaintext"):
            res.codec.decrypt(False, '{"type":"ping"}')

        res.codec.clear()
        client_codec.clear()
        # 擦除密钥后 ProtectedCodec 不得再加密输出明文或解密接受数据
        with pytest.raises(NoiseProtocolError, match="cleared"):
            client_codec.encrypt("after-clear")
        with pytest.raises(NoiseProtocolError, match="cleared"):
            res.codec.decrypt(c_is_bin, c_wire)


def test_handshake_replay_to_fresh_responder_and_state_machine_guards() -> None:
    """验证重放历史 hello 无法复用旧会话密钥，以及握手失序调用与低阶临时公钥均被拒绝。"""
    daemon_sk, daemon_pk = generate_x25519_keypair()
    init1, hello1 = create_client_hello(daemon_pk)
    res1 = accept_daemon_handshake(hello1, daemon_sk)
    client1 = complete_client_handshake(init1, res1.ready_text)
    is_bin, secret_record = client1.encrypt("top-secret")
    assert res1.codec.decrypt(is_bin, secret_record) == "top-secret"

    # 攻击者将历史 hello1 和 secret_record 重放给新守护进程通道（新通道会生成新的临时密钥 e）
    res2 = accept_daemon_handshake(hello1, daemon_sk)
    assert res2.ready_text != res1.ready_text
    with pytest.raises(NoiseProtocolError, match="authentication failed"):
        res2.codec.decrypt(is_bin, secret_record)

    # 低阶全零临时公钥写入 msg1 必须被 responder 拦截
    responder = NoiseNKResponder(daemon_sk, prologue=NOISE_PROLOGUE)
    with pytest.raises(NoiseProtocolError, match="invalid DH public key"):
        responder.read_message(b"\x00" * (32 + 16))

    # 失序调用与重复 split 防护
    i2 = NoiseNKInitiator(daemon_pk, prologue=NOISE_PROLOGUE)
    r2 = NoiseNKResponder(daemon_sk, prologue=NOISE_PROLOGUE)
    with pytest.raises(NoiseProtocolError, match="out of turn"):
        r2.write_message(b"")
    with pytest.raises(NoiseProtocolError, match="incomplete"):
        i2.split()
    m1 = i2.write_message(b"")
    r2.read_message(m1)
    with pytest.raises(NoiseProtocolError, match="out of turn"):
        i2.write_message(b"")
    m2 = r2.write_message(b"")
    i2.read_message(m2)
    i2.split()
    with pytest.raises(NoiseProtocolError, match="already split"):
        i2.split()
