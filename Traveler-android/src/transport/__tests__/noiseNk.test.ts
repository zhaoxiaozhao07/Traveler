import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CipherState,
  LOW_ORDER_X25519_PUBLIC_KEY_HEXES,
  NoiseNKInitiator,
  NoiseNKResponder,
  NoiseProtocolError,
  X25519_FIELD_PRIME,
  acceptDaemonHandshake,
  bytesToHex,
  completeClientHandshake,
  createClientHello,
  encodeBase64,
  generateX25519KeyPair,
  hexToBytes,
  validateX25519PublicKeyB64,
} from '@/transport/crypto/noiseNk';
import {
  MAX_CHUNK_DATA_BYTES,
  decodeProtectedRecord,
  encodeProtectedRecord,
  protectedRecordByteLength,
} from '@/transport/crypto/protectedRecords';

interface NoiseVectorMessage {
  payload: string;
  ciphertext: string;
}

interface NoiseVector {
  name: string;
  init_prologue: string;
  init_ephemeral: string;
  init_remote_static: string;
  resp_prologue: string;
  resp_static: string;
  resp_ephemeral: string;
  messages: NoiseVectorMessage[];
  handshake_hash?: string;
}

function loadPaseoVectors(): NoiseVector[] {
  const fixturePath = path.resolve(
    __dirname,
    '../../../../Traveler-backend/references/paseo/packages/relay/src/noise/fixtures/nk-25519-chachapoly-sha256.json',
  );
  const raw = JSON.parse(fs.readFileSync(fixturePath, 'utf-8')) as {
    vectors: NoiseVector[];
  };
  return raw.vectors;
}

describe('Noise_NK_25519_ChaChaPoly_SHA256 协议向量与安全校验', () => {
  it('100% 字节级通过 paseo 官方 Noise_NK 测试向量', () => {
    const vectors = loadPaseoVectors();
    expect(vectors.length).toBeGreaterThanOrEqual(2);

    for (const vec of vectors) {
      const initiator = new NoiseNKInitiator(hexToBytes(vec.init_remote_static), {
        prologue: hexToBytes(vec.init_prologue),
        ephemeralPrivateKey: hexToBytes(vec.init_ephemeral),
      });
      const responder = new NoiseNKResponder(hexToBytes(vec.resp_static), {
        prologue: hexToBytes(vec.resp_prologue),
        ephemeralPrivateKey: hexToBytes(vec.resp_ephemeral),
      });

      // 消息 0: Initiator -> Responder
      const m0 = vec.messages[0];
      const ct0 = initiator.writeMessage(hexToBytes(m0.payload));
      expect(bytesToHex(ct0)).toBe(m0.ciphertext);
      const pt0 = responder.readMessage(ct0);
      expect(bytesToHex(pt0)).toBe(m0.payload);

      // 消息 1: Responder -> Initiator
      const m1 = vec.messages[1];
      const ct1 = responder.writeMessage(hexToBytes(m1.payload));
      expect(bytesToHex(ct1)).toBe(m1.ciphertext);
      const pt1 = initiator.readMessage(ct1);
      expect(bytesToHex(pt1)).toBe(m1.payload);

      expect(initiator.isComplete()).toBe(true);
      expect(responder.isComplete()).toBe(true);
      expect(bytesToHex(initiator.handshakeHash())).toBe(
        bytesToHex(responder.handshakeHash()),
      );
      if (vec.handshake_hash) {
        expect(bytesToHex(initiator.handshakeHash())).toBe(vec.handshake_hash);
      }

      const initKeys = initiator.split();
      const respKeys = responder.split();

      // 后续传输消息（偶数 Initiator -> Responder，奇数 Responder -> Initiator）
      for (let i = 2; i < vec.messages.length; i += 1) {
        const msg = vec.messages[i];
        const sender = i % 2 === 0 ? initKeys.send : respKeys.send;
        const receiver = i % 2 === 0 ? respKeys.receive : initKeys.receive;
        const ct = sender.encryptWithAd(new Uint8Array(0), hexToBytes(msg.payload));
        expect(bytesToHex(ct)).toBe(msg.ciphertext);
        const pt = receiver.decryptWithAd(new Uint8Array(0), ct);
        expect(bytesToHex(pt)).toBe(msg.payload);
      }
    }
  });

  it('拦截全部 7 个 X25519 低阶点、超有限域素数坐标及非规范 Base64 公钥', () => {
    expect(LOW_ORDER_X25519_PUBLIC_KEY_HEXES).toHaveLength(7);
    for (const hex of LOW_ORDER_X25519_PUBLIC_KEY_HEXES) {
      const b64 = encodeBase64(hexToBytes(hex));
      expect(() => validateX25519PublicKeyB64(b64)).toThrow(NoiseProtocolError);
    }

    // 构造精确等于 p = 2^255 - 19 的 32 字节小端坐标（必须被拒绝）
    const pBytes = new Uint8Array(32);
    let val = X25519_FIELD_PRIME;
    for (let i = 0; i < 32; i += 1) {
      pBytes[i] = Number(val & 0xffn);
      val >>= 8n;
    }
    expect(() => validateX25519PublicKeyB64(encodeBase64(pBytes))).toThrow(
      NoiseProtocolError,
    );

    // 合法密钥但缺 '=' 填充或 URL-safe 变体必须被严格拒绝
    const validPair = generateX25519KeyPair();
    const validB64 = encodeBase64(validPair.publicKey);
    expect(validateX25519PublicKeyB64(validB64)).toEqual(validPair.publicKey);
    expect(() => validateX25519PublicKeyB64(validB64.replace(/=+$/, ''))).toThrow(
      NoiseProtocolError,
    );
    expect(() => validateX25519PublicKeyB64('')).toThrow(NoiseProtocolError);
  });

  it('客户端与服务端高层握手、双向加解密与错误公钥拒绝', () => {
    const daemonKeys = generateX25519KeyPair();
    const { initiator, helloText } = createClientHello(daemonKeys.publicKey);
    const daemonRes = acceptDaemonHandshake(helloText, daemonKeys.privateKey);
    const clientCodec = completeClientHandshake(initiator, daemonRes.readyText);

    // Client -> Daemon 文本帧
    const textWire = clientCodec.encrypt('{"type":"auth","token":"demo"}');
    expect(textWire.isBinary).toBe(true);
    const decodedAtDaemon = daemonRes.codec.decrypt(
      textWire.isBinary,
      textWire.payload,
    );
    expect(decodedAtDaemon.kind).toBe('text');
    expect(decodedAtDaemon.text).toBe('{"type":"auth","token":"demo"}');

    // Daemon -> Client 二进制帧
    const binPayload = new Uint8Array([0x54, 0x52, 0x02, 0x01, 0x01, 0x61, 0xde, 0xad]);
    const binWire = daemonRes.codec.encrypt(binPayload);
    const decodedAtClient = clientCodec.decrypt(binWire.isBinary, binWire.payload);
    expect(decodedAtClient.kind).toBe('binary');
    expect(decodedAtClient.data).toEqual(binPayload);

    // 使用错误的守护进程公钥发起握手必须认证失败
    const wrongDaemon = generateX25519KeyPair();
    const wrongHello = createClientHello(wrongDaemon.publicKey);
    expect(() =>
      acceptDaemonHandshake(wrongHello.helloText, daemonKeys.privateKey),
    ).toThrow(NoiseProtocolError);
  });

  it('ProtectedRecord 大包分块（>130KB）、防伪造 totalLength OOM 校验与篡改 Tag 拒绝', () => {
    const key = new Uint8Array(32).fill(0x42);
    const sender = new CipherState();
    const receiver = new CipherState();
    sender.initializeKey(key);
    receiver.initializeKey(key);

    // 1. 160KB 大包跨 3 个 65513B 分块往返字节级一致
    const bigSize = MAX_CHUNK_DATA_BYTES * 2 + 30_000;
    const bigData = new Uint8Array(bigSize);
    for (let i = 0; i < bigSize; i += 1) {
      bigData[i] = (i * 31 + 7) & 0xff;
    }
    const wire = encodeProtectedRecord('binary', bigData, sender);
    expect(wire.byteLength).toBe(protectedRecordByteLength(bigSize));
    expect(sender.nonce()).toBe(3n);

    const decoded = decodeProtectedRecord(wire, receiver);
    expect(decoded.kind).toBe('binary');
    expect(decoded.data).toEqual(bigData);
    expect(receiver.nonce()).toBe(3n);

    // 2. 空帧往返
    const emptyWire = encodeProtectedRecord('text', new Uint8Array(0), sender);
    const emptyDecoded = decodeProtectedRecord(emptyWire, receiver);
    expect(emptyDecoded.kind).toBe('text');
    expect(emptyDecoded.data.byteLength).toBe(0);

    // 3. 篡改任意密文/Tag 字节必须拒绝，且不得推进接收 nonce
    const nonceBeforeTamper = receiver.nonce();
    const validWire = encodeProtectedRecord('text', new Uint8Array([1, 2, 3]), sender);
    const tampered = validWire.slice();
    tampered[tampered.byteLength - 1] ^= 0xff;
    expect(() => decodeProtectedRecord(tampered, receiver)).toThrow(
      NoiseProtocolError,
    );
    expect(receiver.nonce()).toBe(nonceBeforeTamper);

    // 用未篡改的原帧仍可正常按原 nonce 解密成功
    const recovered = decodeProtectedRecord(validWire, receiver);
    expect(recovered.data).toEqual(new Uint8Array([1, 2, 3]));

    // 4. 伪造超大 totalLength（如宣称 1GB 但线缆仅几十字节）在分配内存前即被拒绝
    const forgedSender = new CipherState();
    const forgedReceiver = new CipherState();
    forgedSender.initializeKey(key);
    forgedReceiver.initializeKey(key);
    const forgedPlaintext = new Uint8Array(6 + 4);
    forgedPlaintext[0] = 0x01; // binary
    forgedPlaintext[1] = 0x03; // FIRST | FINAL
    // 宣称 0x40000000 (1 GiB)
    forgedPlaintext[2] = 0x40;
    forgedPlaintext[3] = 0x00;
    forgedPlaintext[4] = 0x00;
    forgedPlaintext[5] = 0x00;
    const forgedCt = forgedSender.encryptWithAd(new Uint8Array(0), forgedPlaintext);
    const forgedWire = new Uint8Array(2 + forgedCt.byteLength);
    forgedWire[0] = (forgedCt.byteLength >>> 8) & 0xff;
    forgedWire[1] = forgedCt.byteLength & 0xff;
    forgedWire.set(forgedCt, 2);

    expect(() => decodeProtectedRecord(forgedWire, forgedReceiver)).toThrow(
      /record length mismatch/,
    );

    // 5. clear() 后严禁明文降级或继续加解密
    sender.clear();
    expect(() => encodeProtectedRecord('text', new Uint8Array([1]), sender)).toThrow(
      NoiseProtocolError,
    );
  });
});
