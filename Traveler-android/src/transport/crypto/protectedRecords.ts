/**
 * Noise 传输期认证分块记录（ProtectedRecord）与 HTTP-over-WS "TR" 二进制流式分块帧编解码。
 * 100% 字节级对齐 Traveler-backend/app/transport/noise_nk.py 与 asgi_tunnel.py。
 */

import {
  CipherState,
  NOISE_MAX_MESSAGE_BYTES,
  NOISE_TAG_BYTES,
  NoiseProtocolError,
  bytesToUtf8,
  decodeBase64,
  encodeBase64,
  utf8ToBytes,
} from './primitives';

export type FrameKind = 'text' | 'binary';

const KIND_TEXT = 0x00;
const KIND_BINARY = 0x01;
const FLAG_FIRST = 0x01;
const FLAG_FINAL = 0x02;
const PROTECTED_HEADER_BYTES = 6;
const LENGTH_PREFIX_BYTES = 2;
const EMPTY_AD = new Uint8Array(0);

/** 单块最大业务明文载荷字节数：65535 - 16(Tag) - 6(Header) = 65513 */
export const MAX_CHUNK_DATA_BYTES =
  NOISE_MAX_MESSAGE_BYTES - NOISE_TAG_BYTES - PROTECTED_HEADER_BYTES;
export const MAX_FRAME_BYTES = 0xffffffff;
export const CHUNK_OVERHEAD_BYTES =
  LENGTH_PREFIX_BYTES + PROTECTED_HEADER_BYTES + NOISE_TAG_BYTES;

/**
 * 计算指定明文帧字节数在 ProtectedRecord 中对应的认证分块数。
 */
export function chunkCount(frameBytes: number): number {
  if (!Number.isInteger(frameBytes) || frameBytes < 0) {
    throw new NoiseProtocolError('negative frame length');
  }
  if (frameBytes === 0) {
    return 1;
  }
  return Math.ceil(frameBytes / MAX_CHUNK_DATA_BYTES);
}

/**
 * 预验算指定明文帧字节数封装为线缆 ProtectedRecord 后的精确字节长度（用于防 OOM 校验）。
 */
export function protectedRecordByteLength(frameBytes: number): number {
  if (!Number.isInteger(frameBytes) || frameBytes < 0) {
    throw new NoiseProtocolError('negative frame length');
  }
  return frameBytes + chunkCount(frameBytes) * CHUNK_OVERHEAD_BYTES;
}

function writeU16BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 8) & 0xff;
  target[offset + 1] = value & 0xff;
}

function readU16BE(source: Uint8Array, offset: number): number {
  return (source[offset] << 8) | source[offset + 1];
}

function writeU32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function readU32BE(source: Uint8Array, offset: number): number {
  return (
    ((source[offset] << 24) >>> 0) +
    (source[offset + 1] << 16) +
    (source[offset + 2] << 8) +
    source[offset + 3]
  );
}

/**
 * 将单条应用层帧按 65513 字节上限分块并加密为一条完整的线缆 ProtectedRecord。
 */
export function encodeProtectedRecord(
  kind: FrameKind,
  frame: Uint8Array,
  sender: CipherState,
): Uint8Array {
  if (!sender.hasKey()) {
    throw new NoiseProtocolError('cipher key cleared or uninitialized');
  }
  const kindByte =
    kind === 'text' ? KIND_TEXT : kind === 'binary' ? KIND_BINARY : -1;
  if (kindByte < 0) {
    throw new NoiseProtocolError('invalid frame kind');
  }
  const totalLen = frame.byteLength;
  if (totalLen > MAX_FRAME_BYTES) {
    throw new NoiseProtocolError('frame too large');
  }

  const chunks = chunkCount(totalLen);
  const out = new Uint8Array(protectedRecordByteLength(totalLen));
  let offset = 0;

  for (let index = 0; index < chunks; index += 1) {
    const start = index * MAX_CHUNK_DATA_BYTES;
    const end = Math.min(totalLen, start + MAX_CHUNK_DATA_BYTES);
    const slice = frame.subarray(start, end);
    const flags =
      (index === 0 ? FLAG_FIRST : 0) | (index === chunks - 1 ? FLAG_FINAL : 0);

    const plaintext = new Uint8Array(PROTECTED_HEADER_BYTES + slice.byteLength);
    plaintext[0] = kindByte;
    plaintext[1] = flags;
    writeU32BE(plaintext, 2, totalLen);
    plaintext.set(slice, PROTECTED_HEADER_BYTES);

    const ciphertext = sender.encryptWithAd(EMPTY_AD, plaintext);
    writeU16BE(out, offset, ciphertext.byteLength);
    out.set(ciphertext, offset + LENGTH_PREFIX_BYTES);
    offset += LENGTH_PREFIX_BYTES + ciphertext.byteLength;
  }

  return out;
}

export interface DecodedProtectedFrame {
  kind: FrameKind;
  data: Uint8Array;
}

/**
 * 逐块解密验签并重组一条线缆 ProtectedRecord；
 * 分配目标缓冲区前强制通过 protectedRecordByteLength 验算，防范伪造超大 totalLength 耗尽内存。
 */
export function decodeProtectedRecord(
  record: Uint8Array,
  receiver: CipherState,
): DecodedProtectedFrame {
  if (!receiver.hasKey()) {
    throw new NoiseProtocolError('cipher key cleared or uninitialized');
  }
  const recordLen = record.byteLength;
  if (recordLen === 0) {
    throw new NoiseProtocolError('empty record');
  }

  let offset = 0;
  let frameKind: FrameKind | null = null;
  let totalLength = 0;
  let expectedChunks = 0;
  let assembled: Uint8Array | null = null;
  let written = 0;
  let index = 0;

  while (offset < recordLen) {
    if (assembled !== null && index >= expectedChunks) {
      throw new NoiseProtocolError('unexpected chunk after final');
    }
    if (recordLen - offset < LENGTH_PREFIX_BYTES) {
      throw new NoiseProtocolError('record truncated');
    }

    const ctLen = readU16BE(record, offset);
    const ctStart = offset + LENGTH_PREFIX_BYTES;
    if (
      ctLen < NOISE_TAG_BYTES + PROTECTED_HEADER_BYTES ||
      ctLen > NOISE_MAX_MESSAGE_BYTES
    ) {
      throw new NoiseProtocolError('invalid chunk length');
    }
    if (recordLen - ctStart < ctLen) {
      throw new NoiseProtocolError('record truncated');
    }

    const plaintext = receiver.decryptWithAd(
      EMPTY_AD,
      record.subarray(ctStart, ctStart + ctLen),
    );
    offset = ctStart + ctLen;

    const kindByte = plaintext[0];
    const flags = plaintext[1];
    const chunkTotalLen = readU32BE(plaintext, 2);

    if ((flags & ~(FLAG_FIRST | FLAG_FINAL)) !== 0) {
      throw new NoiseProtocolError('reserved flag set');
    }

    let chunkKind: FrameKind;
    if (kindByte === KIND_TEXT) {
      chunkKind = 'text';
    } else if (kindByte === KIND_BINARY) {
      chunkKind = 'binary';
    } else {
      throw new NoiseProtocolError('invalid frame kind');
    }

    const isFirst = (flags & FLAG_FIRST) !== 0;
    const isFinal = (flags & FLAG_FINAL) !== 0;
    const chunkData = plaintext.subarray(PROTECTED_HEADER_BYTES);

    if (assembled === null) {
      if (!isFirst) {
        throw new NoiseProtocolError('record does not start with FIRST');
      }
      if (protectedRecordByteLength(chunkTotalLen) !== recordLen) {
        throw new NoiseProtocolError('record length mismatch');
      }
      frameKind = chunkKind;
      totalLength = chunkTotalLen;
      expectedChunks = chunkCount(chunkTotalLen);
      assembled = new Uint8Array(chunkTotalLen);
    } else {
      if (isFirst) {
        throw new NoiseProtocolError('FIRST repeated inside record');
      }
      if (chunkKind !== frameKind) {
        throw new NoiseProtocolError('frame kind changed inside record');
      }
      if (chunkTotalLen !== totalLength) {
        throw new NoiseProtocolError('frame length changed inside record');
      }
    }

    const isLastExpected = index === expectedChunks - 1;
    if (isFinal !== isLastExpected) {
      throw new NoiseProtocolError('FINAL flag mismatch');
    }
    const expectedDataLen = isLastExpected
      ? totalLength - index * MAX_CHUNK_DATA_BYTES
      : MAX_CHUNK_DATA_BYTES;
    if (chunkData.byteLength !== expectedDataLen) {
      throw new NoiseProtocolError('chunk size mismatch');
    }

    assembled.set(chunkData, written);
    written += chunkData.byteLength;
    index += 1;
  }

  if (assembled === null || frameKind === null) {
    throw new NoiseProtocolError('empty record');
  }
  if (index !== expectedChunks || written !== totalLength) {
    throw new NoiseProtocolError('record incomplete');
  }

  return { kind: frameKind, data: assembled };
}

/**
 * Noise_NK ProtectedRecord 双向会话编解码器（对齐后端 noise_nk.py 的 ProtectedCodec）。
 */
export class ProtectedCodec {
  public readonly mode = 'protected_noise_nk' as const;
  private readonly sender: CipherState;
  private readonly receiver: CipherState;
  public readonly binaryCiphertext: boolean;

  constructor(
    sender: CipherState,
    receiver: CipherState,
    options?: { binaryCiphertext?: boolean },
  ) {
    this.sender = sender;
    this.receiver = receiver;
    this.binaryCiphertext = options?.binaryCiphertext ?? true;
  }

  /**
   * 加密应用层文本或二进制帧，返回 { isBinary, payload }。
   */
  encrypt(data: string | Uint8Array): {
    isBinary: boolean;
    payload: Uint8Array | string;
  } {
    const kind: FrameKind = typeof data === 'string' ? 'text' : 'binary';
    const raw = typeof data === 'string' ? utf8ToBytes(data) : data;
    const wire = encodeProtectedRecord(kind, raw, this.sender);
    if (this.binaryCiphertext) {
      return { isBinary: true, payload: wire };
    }
    return { isBinary: false, payload: encodeBase64(wire) };
  }

  /**
   * 解密并校验来自对端的线缆帧（同时兼容二进制密文帧与 Base64 文本密文帧）。
   */
  decrypt(
    isBinary: boolean,
    data: string | Uint8Array,
  ): { kind: FrameKind; text?: string; data: Uint8Array } {
    let record: Uint8Array;
    if (isBinary) {
      if (!(data instanceof Uint8Array)) {
        throw new NoiseProtocolError('binary frame did not contain bytes');
      }
      record = data;
    } else {
      const text = typeof data === 'string' ? data : bytesToUtf8(data);
      if (text.trimStart().startsWith('{')) {
        throw new NoiseProtocolError('Received plaintext frame on encrypted channel');
      }
      record = decodeBase64(text);
    }

    const decoded = decodeProtectedRecord(record, this.receiver);
    if (decoded.kind === 'text') {
      return {
        kind: 'text',
        text: bytesToUtf8(decoded.data),
        data: decoded.data,
      };
    }
    return {
      kind: 'binary',
      data: decoded.data,
    };
  }

  outboundWireByteLength(data: string | Uint8Array): number {
    const plaintextLen =
      typeof data === 'string' ? utf8ToBytes(data).byteLength : data.byteLength;
    const wireLen = protectedRecordByteLength(plaintextLen);
    if (this.binaryCiphertext) {
      return wireLen;
    }
    return 4 * Math.ceil(wireLen / 3);
  }

  /**
   * 安全擦除双向密码状态中的会话密钥。
   */
  clear(): void {
    this.sender.clear();
    this.receiver.clear();
  }
}

// =============================================================================
// HTTP-over-WS "TR" 原生二进制流式分块帧编解码（对齐 asgi_tunnel.py）
// =============================================================================

export const TUNNEL_MAGIC_0 = 0x54; // 'T'
export const TUNNEL_MAGIC_1 = 0x52; // 'R'
export const STREAM_KIND_REQ_CHUNK = 0x01;
export const STREAM_KIND_RES_CHUNK = 0x02;
export const CHUNK_FLAG_EOF = 0x01;
export const CHUNK_FLAG_ABORT = 0x02;
export const SINGLE_FRAME_THRESHOLD_BYTES = 256 * 1024;
export const STREAM_CHUNK_SIZE = 256 * 1024;
export const MAX_TUNNEL_REQ_ID_BYTES = 64;

export type TunnelStreamKind =
  | typeof STREAM_KIND_REQ_CHUNK
  | typeof STREAM_KIND_RES_CHUNK;

export interface DecodedTunnelChunk {
  streamKind: TunnelStreamKind;
  flags: number;
  isEof: boolean;
  isAbort: boolean;
  reqId: string;
  data: Uint8Array;
}

/**
 * 判断二进制帧是否以 "TR" 魔数开头。
 */
export function isTunnelBinaryChunk(raw: Uint8Array): boolean {
  return (
    raw.byteLength >= 6 &&
    raw[0] === TUNNEL_MAGIC_0 &&
    raw[1] === TUNNEL_MAGIC_1
  );
}

/**
 * 将单块请求体或响应体编码为以 "TR" 开头的隧道二进制分块帧。
 */
export function encodeTunnelChunk(
  streamKind: number,
  flags: number,
  reqId: string,
  data: Uint8Array,
): Uint8Array {
  if (
    streamKind !== STREAM_KIND_REQ_CHUNK &&
    streamKind !== STREAM_KIND_RES_CHUNK
  ) {
    throw new Error(`非法的隧道流类型: ${streamKind}`);
  }
  if ((flags & ~(CHUNK_FLAG_EOF | CHUNK_FLAG_ABORT)) !== 0) {
    throw new Error(`包含未定义的隧道分块标志位: ${flags}`);
  }
  if (!reqId || typeof reqId !== 'string') {
    throw new Error('reqId 不能为空');
  }
  const reqIdBytes = new Uint8Array(reqId.length);
  for (let i = 0; i < reqId.length; i += 1) {
    const code = reqId.charCodeAt(i);
    if (code > 0x7f) {
      throw new Error('reqId 必须为纯 ASCII 字符串');
    }
    reqIdBytes[i] = code;
  }
  if (reqIdBytes.byteLength < 1 || reqIdBytes.byteLength > MAX_TUNNEL_REQ_ID_BYTES) {
    throw new Error(`reqId 字节长度必须在 1..${MAX_TUNNEL_REQ_ID_BYTES} 范围内`);
  }

  const out = new Uint8Array(5 + reqIdBytes.byteLength + data.byteLength);
  out[0] = TUNNEL_MAGIC_0;
  out[1] = TUNNEL_MAGIC_1;
  out[2] = streamKind;
  out[3] = flags;
  out[4] = reqIdBytes.byteLength;
  out.set(reqIdBytes, 5);
  out.set(data, 5 + reqIdBytes.byteLength);
  return out;
}

/**
 * 解包以 "TR" 魔数开头的隧道二进制分块帧。
 */
export function decodeTunnelChunk(raw: Uint8Array): DecodedTunnelChunk {
  if (
    !(raw instanceof Uint8Array) ||
    raw.byteLength < 6 ||
    raw[0] !== TUNNEL_MAGIC_0 ||
    raw[1] !== TUNNEL_MAGIC_1
  ) {
    throw new Error('非法的隧道分块帧魔数或长度不足');
  }

  const streamKind = raw[2];
  const flags = raw[3];
  const reqIdLen = raw[4];

  if (
    streamKind !== STREAM_KIND_REQ_CHUNK &&
    streamKind !== STREAM_KIND_RES_CHUNK
  ) {
    throw new Error(`非法的隧道流类型: ${streamKind}`);
  }
  if ((flags & ~(CHUNK_FLAG_EOF | CHUNK_FLAG_ABORT)) !== 0) {
    throw new Error(`包含未定义的隧道分块标志位: ${flags}`);
  }
  if (reqIdLen < 1 || reqIdLen > MAX_TUNNEL_REQ_ID_BYTES) {
    throw new Error(`非法的 req_id 长度: ${reqIdLen}`);
  }
  if (raw.byteLength < 5 + reqIdLen) {
    throw new Error('隧道分块帧在 req_id 区域截断');
  }

  let reqId = '';
  for (let i = 0; i < reqIdLen; i += 1) {
    const byte = raw[5 + i];
    if (byte > 0x7f) {
      throw new Error('req_id 包含非法非 ASCII 字节');
    }
    reqId += String.fromCharCode(byte);
  }

  return {
    streamKind,
    flags,
    isEof: (flags & CHUNK_FLAG_EOF) !== 0,
    isAbort: (flags & CHUNK_FLAG_ABORT) !== 0,
    reqId,
    data: raw.subarray(5 + reqIdLen),
  };
}
