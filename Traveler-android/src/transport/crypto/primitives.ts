/**
 * Noise_NK 与 ProtectedRecord 共享的底层加密原语、常量及跨运行时 Base64/UTF-8 编解码工具。
 * 零外部 DOM/Node 依赖，同时兼容 React Native Hermes 与 Node/Vitest。
 */

import { chacha20poly1305 } from '@noble/ciphers/chacha';

export const NOISE_PROTOCOL_NAME = 'Noise_NK_25519_ChaChaPoly_SHA256';
export const NOISE_PROLOGUE_TEXT = 'paseo-relay-e2ee/1';
export const DH_BYTES = 32;
export const NOISE_TAG_BYTES = 16;
export const NOISE_MAX_MESSAGE_BYTES = 65535;
export const MAX_NONCE = (1n << 64n) - 1n;

export const PROTECTED_ENVELOPE_VERSION = 1;
export const PARAMS_VERSION = 0x01;
export const PARAM_FLAG_BINARY_CIPHERTEXT = 0x01;
export const PARAM_FLAGS_KNOWN = PARAM_FLAG_BINARY_CIPHERTEXT;

export const PROTECTED_MODE_REQUIRED_CLOSE_CODE = 1008;
export const PROTECTED_MODE_REQUIRED_CLOSE_REASON = 'protected endpoint security required';
export const CLIENT_HANDSHAKE_FAILED_CLOSE_CODE = 4002;
export const CLIENT_RECORD_FAILURE_CLOSE_CODE = 4003;

/**
 * Noise 握手、密钥派生、防重放或认证分块记录校验失败异常。
 */
export class NoiseProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoiseProtocolError';
  }
}

// =============================================================================
// 纯 JS UTF-8 / Hex / Base64 编解码（100% 兼容 Hermes 与 Node）
// =============================================================================

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

/**
 * 将字节序列编码为标准带 '=' 填充的 Base64 字符串。
 */
export function encodeBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) {
    return '';
  }
  const parts: string[] = [];
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const triplet = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    parts.push(
      BASE64_ALPHABET[(triplet >> 18) & 0x3f],
      BASE64_ALPHABET[(triplet >> 12) & 0x3f],
      BASE64_ALPHABET[(triplet >> 6) & 0x3f],
      BASE64_ALPHABET[triplet & 0x3f],
    );
  }
  const rem = len - i;
  if (rem === 1) {
    const val = bytes[i];
    parts.push(
      BASE64_ALPHABET[(val >> 2) & 0x3f],
      BASE64_ALPHABET[(val << 4) & 0x3f],
      '=',
      '=',
    );
  } else if (rem === 2) {
    const val = (bytes[i] << 8) | bytes[i + 1];
    parts.push(
      BASE64_ALPHABET[(val >> 10) & 0x3f],
      BASE64_ALPHABET[(val >> 4) & 0x3f],
      BASE64_ALPHABET[(val << 2) & 0x3f],
      '=',
    );
  }
  return parts.join('');
}

/**
 * 严格解码标准带 '=' 填充 Base64（拒绝非法字符、非 4 倍数长度、URL-safe 字符与非零尾位）。
 */
export function decodeStrictStandardBase64(encoded: string): Uint8Array {
  if (typeof encoded !== 'string' || encoded.length === 0 || encoded.length % 4 !== 0) {
    throw new NoiseProtocolError('invalid base64 encoding');
  }
  const len = encoded.length;
  let padding = 0;
  if (encoded.charCodeAt(len - 1) === 61 /* '=' */) {
    padding += 1;
    if (encoded.charCodeAt(len - 2) === 61 /* '=' */) {
      padding += 1;
    }
  }
  const outLen = (len / 4) * 3 - padding;
  const out = new Uint8Array(outLen);
  let outPos = 0;

  for (let i = 0; i < len; i += 4) {
    const isLast = i + 4 === len;
    const c0 = encoded.charCodeAt(i);
    const c1 = encoded.charCodeAt(i + 1);
    const c2 = encoded.charCodeAt(i + 2);
    const c3 = encoded.charCodeAt(i + 3);

    const v0 = c0 < 128 ? BASE64_LOOKUP[c0] : -1;
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1] : -1;
    if (v0 < 0 || v1 < 0) {
      throw new NoiseProtocolError('invalid base64 character');
    }

    if (isLast && padding === 2) {
      if (c2 !== 61 || c3 !== 61) {
        throw new NoiseProtocolError('invalid base64 padding');
      }
      if ((v1 & 0x0f) !== 0) {
        throw new NoiseProtocolError('non-canonical base64 trailing bits');
      }
      out[outPos] = (v0 << 2) | (v1 >> 4);
      outPos += 1;
      break;
    }

    const v2 = c2 < 128 ? BASE64_LOOKUP[c2] : -1;
    if (v2 < 0) {
      throw new NoiseProtocolError('invalid base64 character');
    }

    if (isLast && padding === 1) {
      if (c3 !== 61) {
        throw new NoiseProtocolError('invalid base64 padding');
      }
      if ((v2 & 0x03) !== 0) {
        throw new NoiseProtocolError('non-canonical base64 trailing bits');
      }
      out[outPos] = (v0 << 2) | (v1 >> 4);
      out[outPos + 1] = ((v1 & 0x0f) << 4) | (v2 >> 2);
      outPos += 2;
      break;
    }

    const v3 = c3 < 128 ? BASE64_LOOKUP[c3] : -1;
    if (v3 < 0) {
      throw new NoiseProtocolError('invalid base64 character');
    }
    out[outPos] = (v0 << 2) | (v1 >> 4);
    out[outPos + 1] = ((v1 & 0x0f) << 4) | (v2 >> 2);
    out[outPos + 2] = ((v2 & 0x03) << 6) | v3;
    outPos += 3;
  }

  return out;
}

/**
 * 兼容解码 Base64 载荷（自动去除首尾空白、兼容 URL-safe 变体与缺省 '=' 填充）。
 */
export function decodeBase64(encoded: string): Uint8Array {
  if (typeof encoded !== 'string') {
    throw new NoiseProtocolError('base64 payload must be a string');
  }
  const cleaned = encoded.trim();
  if (!cleaned) {
    return new Uint8Array(0);
  }
  const standard = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const mod = standard.length % 4;
  if (mod === 1) {
    throw new NoiseProtocolError('invalid base64 payload');
  }
  const padded = mod === 0 ? standard : standard + '='.repeat(4 - mod);
  return decodeStrictStandardBase64(padded);
}

/**
 * 将字符串编码为 UTF-8 字节数组。
 */
export function utf8ToBytes(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text);
  }
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(
        0xe0 | (cp >> 12),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * 严格解码 UTF-8 字节数组（fatal 校验非法字节序列，对齐后端 decode('utf-8')）。
 */
export function bytesToUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new NoiseProtocolError('invalid UTF-8 sequence');
    }
  }
  // 无 TextDecoder 时的纯 JS 严格 UTF-8 解码回退
  const chars: string[] = [];
  let i = 0;
  while (i < bytes.byteLength) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      chars.push(String.fromCharCode(b0));
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i + 1 >= bytes.byteLength) {
        throw new NoiseProtocolError('invalid UTF-8 sequence');
      }
      const b1 = bytes[i + 1];
      if ((b1 & 0xc0) !== 0x80) {
        throw new NoiseProtocolError('invalid UTF-8 sequence');
      }
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) {
        throw new NoiseProtocolError('overlong UTF-8 sequence');
      }
      chars.push(String.fromCharCode(cp));
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 2 >= bytes.byteLength) {
        throw new NoiseProtocolError('invalid UTF-8 sequence');
      }
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        throw new NoiseProtocolError('invalid UTF-8 sequence');
      }
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw new NoiseProtocolError('invalid UTF-8 code point');
      }
      chars.push(String.fromCharCode(cp));
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 3 >= bytes.byteLength) {
        throw new NoiseProtocolError('invalid UTF-8 sequence');
      }
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new NoiseProtocolError('invalid UTF-8 sequence');
      }
      const cp =
        ((b0 & 0x07) << 18) |
        ((b1 & 0x3f) << 12) |
        ((b2 & 0x3f) << 6) |
        (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) {
        throw new NoiseProtocolError('invalid UTF-8 code point');
      }
      const adj = cp - 0x10000;
      chars.push(
        String.fromCharCode(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff)),
      );
      i += 4;
    } else {
      throw new NoiseProtocolError('invalid UTF-8 leading byte');
    }
  }
  return chars.join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const cleaned = hex.trim();
  if (cleaned.length % 2 !== 0) {
    throw new NoiseProtocolError('invalid hex string length');
  }
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new NoiseProtocolError('invalid hex character');
    }
    out[i] = byte;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += 1) {
    parts.push(bytes[i].toString(16).padStart(2, '0'));
  }
  return parts.join('');
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) {
    total += p.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

// =============================================================================
// Noise §5.1 CipherState (ChaCha20-Poly1305)
// =============================================================================

function encodeNoiseNonce(n: bigint): Uint8Array {
  const nonce = new Uint8Array(12);
  let value = n;
  for (let i = 4; i < 12; i += 1) {
    nonce[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return nonce;
}

/**
 * Noise §5.1 ChaChaPoly 密码状态，维护 64-bit 单调递增防重放计数器。
 * 100% 对齐 Traveler-backend/app/transport/noise_nk.py 的 CipherState。
 */
export class CipherState {
  private k: Uint8Array | null = null;
  private n = 0n;

  initializeKey(key: Uint8Array | null, nonce = 0n): void {
    if (this.k !== null) {
      this.k.fill(0);
      this.k = null;
    }
    if (nonce < 0n || nonce > MAX_NONCE) {
      throw new NoiseProtocolError('invalid initial nonce');
    }
    if (key !== null) {
      if (key.byteLength !== DH_BYTES) {
        throw new NoiseProtocolError('cipher key must be 32 bytes');
      }
      this.k = new Uint8Array(key);
    }
    this.n = nonce;
  }

  hasKey(): boolean {
    return this.k !== null;
  }

  nonce(): bigint {
    return this.n;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.k === null) {
      if (this.n >= MAX_NONCE) {
        throw new NoiseProtocolError('cipher key cleared');
      }
      return plaintext.slice();
    }
    if (this.n >= MAX_NONCE) {
      throw new NoiseProtocolError('nonce exhausted');
    }
    const nonce = encodeNoiseNonce(this.n);
    this.n += 1n;
    return chacha20poly1305(this.k, nonce, ad).encrypt(plaintext);
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.k === null) {
      if (this.n >= MAX_NONCE) {
        throw new NoiseProtocolError('cipher key cleared');
      }
      return ciphertext.slice();
    }
    if (this.n >= MAX_NONCE) {
      throw new NoiseProtocolError('nonce exhausted');
    }
    const nonce = encodeNoiseNonce(this.n);
    let plaintext: Uint8Array;
    try {
      plaintext = chacha20poly1305(this.k, nonce, ad).decrypt(ciphertext);
    } catch {
      throw new NoiseProtocolError('authentication failed');
    }
    // 严格遵守规范：仅在 Poly1305 验签成功后推进接收计数器
    this.n += 1n;
    return plaintext;
  }

  clear(): void {
    if (this.k !== null) {
      this.k.fill(0);
      this.k = null;
    }
    this.n = MAX_NONCE;
  }
}
