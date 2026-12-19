/**
 * 基于 @noble/curves、@noble/ciphers、@noble/hashes 的纯 TypeScript
 * Noise_NK_25519_ChaChaPoly_SHA256 端到端加密协议实现。
 * 100% 字节级对齐 Traveler-backend/app/transport/noise_nk.py 与 paseo/packages/relay/src/noise/。
 */

import { x25519 } from '@noble/curves/ed25519';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha2';
import {
  CipherState,
  DH_BYTES,
  NOISE_MAX_MESSAGE_BYTES,
  NOISE_PROLOGUE_TEXT,
  NOISE_PROTOCOL_NAME,
  NOISE_TAG_BYTES,
  NoiseProtocolError,
  PARAMS_VERSION,
  PARAM_FLAGS_KNOWN,
  PARAM_FLAG_BINARY_CIPHERTEXT,
  PROTECTED_ENVELOPE_VERSION,
  bytesToHex,
  concatBytes,
  decodeBase64,
  decodeStrictStandardBase64,
  encodeBase64,
  hexToBytes,
  utf8ToBytes,
} from './primitives';
import { ProtectedCodec } from './protectedRecords';

export {
  CipherState,
  DH_BYTES,
  NOISE_MAX_MESSAGE_BYTES,
  NOISE_PROLOGUE_TEXT,
  NOISE_PROTOCOL_NAME,
  NOISE_TAG_BYTES,
  NoiseProtocolError,
  PROTECTED_ENVELOPE_VERSION,
  bytesToHex,
  bytesToUtf8,
  concatBytes,
  decodeBase64,
  decodeStrictStandardBase64,
  encodeBase64,
  hexToBytes,
  utf8ToBytes,
} from './primitives';

export const NOISE_PROLOGUE = utf8ToBytes(NOISE_PROLOGUE_TEXT);

/** Curve25519 有限域素数 p = 2^255 - 19 */
export const X25519_FIELD_PRIME = (1n << 255n) - 19n;

/**
 * X25519 全部 7 个低阶/非规范公钥黑名单（与 paseo-relay 及 noise_nk.py 逐字节一致）。
 */
export const LOW_ORDER_X25519_PUBLIC_KEY_HEXES: readonly string[] = [
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
] as const;

const LOW_ORDER_HEX_SET = new Set<string>(LOW_ORDER_X25519_PUBLIC_KEY_HEXES);

export interface X25519KeyPair {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
}

/**
 * 生成一对随机 32 字节 X25519 原始密钥对（依赖 react-native-get-random-values / Node crypto）。
 */
export function generateX25519KeyPair(): X25519KeyPair {
  const privateKey = x25519.utils.randomSecretKey();
  const publicKey = x25519.getPublicKey(privateKey);
  return { privateKey, publicKey };
}

/**
 * 从 32 字节原始 X25519 私钥推导对应的 32 字节公钥。
 */
export function x25519PublicFromPrivate(privateKey: Uint8Array): Uint8Array {
  if (!(privateKey instanceof Uint8Array) || privateKey.byteLength !== DH_BYTES) {
    throw new NoiseProtocolError('local static secret key must be 32 bytes');
  }
  return x25519.getPublicKey(privateKey);
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    acc |= bytes[i];
  }
  return acc === 0;
}

function x25519Dh(localPrivateKey: Uint8Array, remotePublicKey: Uint8Array): Uint8Array {
  if (
    localPrivateKey.byteLength !== DH_BYTES ||
    remotePublicKey.byteLength !== DH_BYTES
  ) {
    throw new NoiseProtocolError('invalid DH key length');
  }
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(localPrivateKey, remotePublicKey);
  } catch {
    throw new NoiseProtocolError('invalid DH public key');
  }
  if (isAllZero(shared)) {
    throw new NoiseProtocolError('invalid DH public key');
  }
  return shared;
}

/**
 * 将 32 字节按小端无符号 256-bit 整数解析为 bigint。
 */
function littleEndianBytesToBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = bytes.byteLength - 1; i >= 0; i -= 1) {
    result = (result << 8n) | BigInt(bytes[i]);
  }
  return result;
}

/**
 * 按 5 步严格校验标准带填充 Base64 编码的规范 X25519 公钥：
 * 1. 非空字符串且严格标准 Base64 解码成功；
 * 2. 原始字节长度精确为 32；
 * 3. 重新标准 Base64 编码后与原字符串逐字符一致；
 * 4. 按 256-bit 小端整数解析严格小于有限域素数 p = 2^255 - 19；
 * 5. 不命中 7 个已知低阶/非规范公钥黑名单。
 */
export function validateX25519PublicKeyB64(encoded: string): Uint8Array {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    throw new NoiseProtocolError('invalid handshake public key encoding');
  }
  let raw: Uint8Array;
  try {
    raw = decodeStrictStandardBase64(encoded);
  } catch {
    throw new NoiseProtocolError('invalid handshake public key encoding');
  }
  if (raw.byteLength !== DH_BYTES) {
    throw new NoiseProtocolError('invalid handshake public key length');
  }
  if (encodeBase64(raw) !== encoded) {
    throw new NoiseProtocolError('non-canonical handshake public key base64');
  }
  const coordinate = littleEndianBytesToBigInt(raw);
  if (coordinate >= X25519_FIELD_PRIME) {
    throw new NoiseProtocolError('non-canonical X25519 coordinate');
  }
  if (LOW_ORDER_HEX_SET.has(bytesToHex(raw))) {
    throw new NoiseProtocolError('low-order X25519 public key rejected');
  }
  return raw;
}

// =============================================================================
// Noise §4.3 HKDF2 与 §5.2 SymmetricState
// =============================================================================

const EMPTY_BYTES = new Uint8Array(0);
const HKDF_INFO_1 = new Uint8Array([0x01]);
const HKDF_INFO_2 = new Uint8Array([0x02]);

function hkdf2(
  chainingKey: Uint8Array,
  inputKeyMaterial: Uint8Array,
): [Uint8Array, Uint8Array] {
  const tempKey = hmac(sha256, chainingKey, inputKeyMaterial);
  try {
    const output1 = hmac(sha256, tempKey, HKDF_INFO_1);
    const output2 = hmac(sha256, tempKey, concatBytes(output1, HKDF_INFO_2));
    return [output1, output2];
  } finally {
    tempKey.fill(0);
  }
}

/**
 * Noise §5.2 对称状态机（SHA-256，HASHLEN = 32）。
 */
export class SymmetricState {
  public readonly cipher = new CipherState();
  private ck: Uint8Array;
  private h: Uint8Array;

  constructor(protocolName: string | Uint8Array = NOISE_PROTOCOL_NAME) {
    const rawName =
      typeof protocolName === 'string'
        ? utf8ToBytes(protocolName)
        : new Uint8Array(protocolName);
    if (rawName.byteLength <= DH_BYTES) {
      this.h = new Uint8Array(DH_BYTES);
      this.h.set(rawName);
    } else {
      this.h = sha256(rawName);
    }
    this.ck = this.h.slice();
    this.cipher.initializeKey(null);
  }

  mixKey(inputKeyMaterial: Uint8Array): void {
    const [nextCk, tempK] = hkdf2(this.ck, inputKeyMaterial);
    this.ck.fill(0);
    this.ck = nextCk;
    this.cipher.initializeKey(tempK);
    tempK.fill(0);
  }

  mixHash(data: Uint8Array): void {
    this.h = sha256(concatBytes(this.h, data));
  }

  handshakeHash(): Uint8Array {
    return this.h.slice();
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf2(this.ck, EMPTY_BYTES);
    const c1 = new CipherState();
    const c2 = new CipherState();
    c1.initializeKey(k1);
    c2.initializeKey(k2);
    k1.fill(0);
    k2.fill(0);
    this.ck.fill(0);
    this.cipher.clear();
    return [c1, c2];
  }
}

// =============================================================================
// Noise_NK_25519_ChaChaPoly_SHA256 握手状态机（Initiator / Responder）
// =============================================================================

type NoiseToken = 'e' | 'es' | 'ee';
const NK_MESSAGES: ReadonlyArray<ReadonlyArray<NoiseToken>> = [
  ['e', 'es'],
  ['e', 'ee'],
];

abstract class NoiseNKHandshakeBase {
  protected readonly initiator: boolean;
  protected readonly symmetric = new SymmetricState(NOISE_PROTOCOL_NAME);
  protected sPriv: Uint8Array | null = null;
  protected sPub: Uint8Array | null = null;
  protected rs: Uint8Array | null = null;
  protected ePriv: Uint8Array | null = null;
  protected ePub: Uint8Array | null = null;
  protected re: Uint8Array | null = null;
  protected messageIndex = 0;
  protected finished = false;

  constructor(params: {
    initiator: boolean;
    prologue: Uint8Array;
    localStaticPrivateKey?: Uint8Array | null;
    remoteStaticPublicKey?: Uint8Array | null;
    ephemeralPrivateKey?: Uint8Array | null;
  }) {
    this.initiator = params.initiator;

    if (params.localStaticPrivateKey) {
      if (params.localStaticPrivateKey.byteLength !== DH_BYTES) {
        throw new NoiseProtocolError('local static secret key must be 32 bytes');
      }
      this.sPriv = new Uint8Array(params.localStaticPrivateKey);
      this.sPub = x25519PublicFromPrivate(this.sPriv);
    }

    if (params.remoteStaticPublicKey) {
      if (params.remoteStaticPublicKey.byteLength !== DH_BYTES) {
        throw new NoiseProtocolError('remote static key must be 32 bytes');
      }
      this.rs = new Uint8Array(params.remoteStaticPublicKey);
    }

    if (params.ephemeralPrivateKey) {
      if (params.ephemeralPrivateKey.byteLength !== DH_BYTES) {
        throw new NoiseProtocolError('ephemeral secret key must be 32 bytes');
      }
      this.ePriv = new Uint8Array(params.ephemeralPrivateKey);
      this.ePub = x25519PublicFromPrivate(this.ePriv);
    }

    this.symmetric.mixHash(params.prologue);
    // 预消息 "<- s"：混入响应方（守护进程）静态公钥
    const preMessageStatic = this.initiator ? this.rs : this.sPub;
    if (!preMessageStatic) {
      throw new NoiseProtocolError('missing responder static key');
    }
    this.symmetric.mixHash(preMessageStatic);
  }

  private nextTokens(expectedWriterIsInitiator: boolean): ReadonlyArray<NoiseToken> {
    if (this.isComplete() || this.finished) {
      throw new NoiseProtocolError('handshake complete');
    }
    const writerIsInitiator = this.messageIndex % 2 === 0;
    if (writerIsInitiator !== expectedWriterIsInitiator) {
      throw new NoiseProtocolError('handshake message out of turn');
    }
    return NK_MESSAGES[this.messageIndex];
  }

  private mixDh(localPriv: Uint8Array | null, remotePub: Uint8Array | null): void {
    if (!localPriv || !remotePub) {
      throw new NoiseProtocolError('missing DH key');
    }
    const shared = x25519Dh(localPriv, remotePub);
    try {
      this.symmetric.mixKey(shared);
    } finally {
      shared.fill(0);
    }
  }

  writeMessage(payload: Uint8Array = EMPTY_BYTES): Uint8Array {
    const tokens = this.nextTokens(this.initiator);
    const parts: Uint8Array[] = [];
    for (const token of tokens) {
      if (token === 'e') {
        if (!this.ePriv || !this.ePub) {
          const pair = generateX25519KeyPair();
          this.ePriv = pair.privateKey;
          this.ePub = pair.publicKey;
        }
        parts.push(this.ePub);
        this.symmetric.mixHash(this.ePub);
      } else if (token === 'es') {
        const localPriv = this.initiator ? this.ePriv : this.sPriv;
        const remotePub = this.initiator ? this.rs : this.re;
        this.mixDh(localPriv, remotePub);
      } else if (token === 'ee') {
        this.mixDh(this.ePriv, this.re);
      }
    }
    parts.push(this.symmetric.encryptAndHash(payload));
    const message = concatBytes(...parts);
    if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) {
      throw new NoiseProtocolError('handshake message too large');
    }
    this.messageIndex += 1;
    return message;
  }

  readMessage(message: Uint8Array): Uint8Array {
    if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) {
      throw new NoiseProtocolError('handshake message too large');
    }
    const tokens = this.nextTokens(!this.initiator);
    let offset = 0;
    for (const token of tokens) {
      if (token === 'e') {
        if (message.byteLength < offset + DH_BYTES) {
          throw new NoiseProtocolError('handshake message truncated');
        }
        this.re = message.slice(offset, offset + DH_BYTES);
        offset += DH_BYTES;
        this.symmetric.mixHash(this.re);
      } else if (token === 'es') {
        const localPriv = this.initiator ? this.ePriv : this.sPriv;
        const remotePub = this.initiator ? this.rs : this.re;
        this.mixDh(localPriv, remotePub);
      } else if (token === 'ee') {
        this.mixDh(this.ePriv, this.re);
      }
    }
    const payload = this.symmetric.decryptAndHash(message.subarray(offset));
    this.messageIndex += 1;
    return payload;
  }

  isComplete(): boolean {
    return this.messageIndex >= NK_MESSAGES.length;
  }

  handshakeHash(): Uint8Array {
    return this.symmetric.handshakeHash();
  }

  /**
   * 派生按本端收发方向排布的传输密钥状态 { send, receive }。
   */
  split(): { send: CipherState; receive: CipherState } {
    if (!this.isComplete()) {
      throw new NoiseProtocolError('handshake incomplete');
    }
    if (this.finished) {
      throw new NoiseProtocolError('handshake already split');
    }
    this.finished = true;
    const [c1, c2] = this.symmetric.split();
    if (this.ePriv) {
      this.ePriv.fill(0);
      this.ePriv = null;
    }
    if (this.sPriv) {
      this.sPriv.fill(0);
      this.sPriv = null;
    }
    return this.initiator
      ? { send: c1, receive: c2 }
      : { send: c2, receive: c1 };
  }
}

export interface NoiseNKInitiatorOptions {
  prologue?: Uint8Array;
  ephemeralPrivateKey?: Uint8Array | null;
}

/**
 * Noise_NK 发起方（客户端侧），已知守护进程静态公钥 rs。
 */
export class NoiseNKInitiator extends NoiseNKHandshakeBase {
  public offeredBinaryCiphertext = true;

  constructor(
    remoteStaticPublicKey: Uint8Array,
    options?: NoiseNKInitiatorOptions,
  ) {
    super({
      initiator: true,
      prologue: options?.prologue ?? NOISE_PROLOGUE,
      remoteStaticPublicKey,
      ephemeralPrivateKey: options?.ephemeralPrivateKey ?? null,
    });
  }
}

export interface NoiseNKResponderOptions {
  prologue?: Uint8Array;
  ephemeralPrivateKey?: Uint8Array | null;
}

/**
 * Noise_NK 响应方（守护进程侧），持有本地静态私钥 s。
 */
export class NoiseNKResponder extends NoiseNKHandshakeBase {
  constructor(
    localStaticPrivateKey: Uint8Array,
    options?: NoiseNKResponderOptions,
  ) {
    super({
      initiator: false,
      prologue: options?.prologue ?? NOISE_PROLOGUE,
      localStaticPrivateKey,
      ephemeralPrivateKey: options?.ephemeralPrivateKey ?? null,
    });
  }
}

// =============================================================================
// 高层 e2ee_hello / e2ee_ready 握手报文封装（对齐 noise_nk.py）
// =============================================================================

function encodeParams(binaryCiphertext: boolean): Uint8Array {
  return new Uint8Array([
    PARAMS_VERSION,
    binaryCiphertext ? PARAM_FLAG_BINARY_CIPHERTEXT : 0x00,
  ]);
}

function decodeParams(payload: Uint8Array): boolean {
  if (payload.byteLength !== 2) {
    throw new NoiseProtocolError('invalid parameter payload');
  }
  if (payload[0] !== PARAMS_VERSION) {
    throw new NoiseProtocolError('unsupported parameter version');
  }
  if ((payload[1] & ~PARAM_FLAGS_KNOWN) !== 0) {
    throw new NoiseProtocolError('reserved parameter flag set');
  }
  return (payload[1] & PARAM_FLAG_BINARY_CIPHERTEXT) !== 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidCapabilities(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  if (!isPlainObject(value)) {
    return false;
  }
  const binCap = value.binaryCiphertext;
  return binCap === undefined || typeof binCap === 'boolean';
}

function isValidProtectedEnvelope(
  value: unknown,
): value is { v: number; message: string } {
  return (
    isPlainObject(value) &&
    typeof value.v === 'number' &&
    Number.isInteger(value.v) &&
    typeof value.message === 'string' &&
    value.message.length > 0
  );
}

export interface ClientHelloOptions {
  binaryCiphertext?: boolean;
  ephemeralPrivateKey?: Uint8Array | null;
}

export interface ClientHelloResult {
  initiator: NoiseNKInitiator;
  helloText: string;
}

/**
 * 客户端构造 Noise_NK 首条握手消息 e2ee_hello（JSON 文本帧）。
 * 外层 key 单独生成独立 X25519 公钥，满足 Relay 公钥规范校验且与 Noise 临时私钥彻底隔离。
 */
export function createClientHello(
  daemonPublicKey: Uint8Array | string,
  options?: ClientHelloOptions,
): ClientHelloResult {
  const pubBytes =
    typeof daemonPublicKey === 'string'
      ? validateX25519PublicKeyB64(daemonPublicKey)
      : daemonPublicKey;

  if (pubBytes.byteLength !== DH_BYTES) {
    throw new NoiseProtocolError('daemon public key must be 32 bytes');
  }

  const binaryCiphertext = options?.binaryCiphertext ?? true;
  const initiator = new NoiseNKInitiator(pubBytes, {
    prologue: NOISE_PROLOGUE,
    ephemeralPrivateKey: options?.ephemeralPrivateKey ?? null,
  });
  initiator.offeredBinaryCiphertext = binaryCiphertext;

  const msg1 = initiator.writeMessage(encodeParams(binaryCiphertext));
  const outerPair = generateX25519KeyPair();
  outerPair.privateKey.fill(0);

  const helloEnvelope = {
    type: 'e2ee_hello',
    key: encodeBase64(outerPair.publicKey),
    capabilities: { binaryCiphertext },
    protected: {
      v: PROTECTED_ENVELOPE_VERSION,
      message: encodeBase64(msg1),
    },
  };

  return {
    initiator,
    helloText: JSON.stringify(helloEnvelope),
  };
}

/**
 * 客户端消费守护进程返回的 e2ee_ready 文本帧，完成 Noise_NK 握手并返回 ProtectedCodec。
 */
export function completeClientHandshake(
  initiator: NoiseNKInitiator,
  readyText: string,
): ProtectedCodec {
  if (typeof readyText !== 'string') {
    throw new NoiseProtocolError('malformed ready envelope');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readyText);
  } catch {
    throw new NoiseProtocolError('malformed ready envelope');
  }

  if (
    !isPlainObject(parsed) ||
    parsed.type !== 'e2ee_ready' ||
    !isValidCapabilities(parsed.capabilities) ||
    !('protected' in parsed) ||
    !isValidProtectedEnvelope(parsed.protected)
  ) {
    throw new NoiseProtocolError('malformed ready envelope');
  }

  if (parsed.protected.v !== PROTECTED_ENVELOPE_VERSION) {
    throw new NoiseProtocolError('unsupported protected envelope version');
  }

  const msg2 = decodeBase64(parsed.protected.message);
  const selectedBinary = decodeParams(initiator.readMessage(msg2));
  if (selectedBinary && !initiator.offeredBinaryCiphertext) {
    throw new NoiseProtocolError('daemon selected an unoffered parameter');
  }

  const { send, receive } = initiator.split();
  return new ProtectedCodec(send, receive, { binaryCiphertext: selectedBinary });
}

/**
 * 守护进程侧响应 e2ee_hello 并生成 e2ee_ready（主要用于跨端单元测试与本地闭环仿真）。
 */
export function acceptDaemonHandshake(
  helloText: string,
  daemonPrivateKey: Uint8Array,
  options?: { ephemeralPrivateKey?: Uint8Array | null },
): {
  codec: ProtectedCodec;
  helloText: string;
  readyText: string;
  binaryCiphertext: boolean;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(helloText);
  } catch {
    throw new NoiseProtocolError('Invalid hello message');
  }

  if (
    !isPlainObject(parsed) ||
    parsed.type !== 'e2ee_hello' ||
    typeof parsed.key !== 'string' ||
    !parsed.key.trim() ||
    !isValidCapabilities(parsed.capabilities) ||
    !isValidProtectedEnvelope(parsed.protected)
  ) {
    throw new NoiseProtocolError('Invalid hello message');
  }

  validateX25519PublicKeyB64(parsed.key);

  if (parsed.protected.v !== PROTECTED_ENVELOPE_VERSION) {
    throw new NoiseProtocolError('unsupported protected envelope version');
  }

  const msg1 = decodeBase64(parsed.protected.message);
  const responder = new NoiseNKResponder(daemonPrivateKey, {
    prologue: NOISE_PROLOGUE,
    ephemeralPrivateKey: options?.ephemeralPrivateKey ?? null,
  });
  const offeredBinary = decodeParams(responder.readMessage(msg1));
  const msg2 = responder.writeMessage(encodeParams(offeredBinary));
  const { send, receive } = responder.split();

  const readyText = JSON.stringify({
    type: 'e2ee_ready',
    protected: {
      v: PROTECTED_ENVELOPE_VERSION,
      message: encodeBase64(msg2),
    },
  });

  return {
    codec: new ProtectedCodec(send, receive, { binaryCiphertext: offeredBinary }),
    helloText,
    readyText,
    binaryCiphertext: offeredBinary,
  };
}
