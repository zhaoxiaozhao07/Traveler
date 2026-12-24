/**
 * Relay 中转模式传输引擎（RelayTransportClient）：
 * - 连接 ${relayEndpoint}/ws?serverId=${sid}&role=client&v=2（可选 &relaySecret=...）；
 * - 完整执行 Noise_NK_25519_ChaChaPoly_SHA256 握手（每 1000ms 重发相同 helloText，15s 超时）；
 * - 启用 ProtectedCodec 认证分块收发，并在加密通道内完成二次 auth 令牌门禁（10s 超时）；
 * - 实现 HTTP-over-WS 单帧请求与 "TR" 魔数 256 KiB 原生二进制流式分块上传/下载与 http_abort 取消；
 * - 具备 5s 通道重连等待窗口、指数退避重连及全量中文诊断错误映射。
 */

import type { WsConnectionStatus, WsServerFrame } from '@/api/types';
import { generateUuid } from '@/lib/utils';
import {
  NoiseNKInitiator,
  completeClientHandshake,
  createClientHello,
  validateX25519PublicKeyB64,
} from '@/transport/crypto/noiseNk';
import {
  CLIENT_HANDSHAKE_FAILED_CLOSE_CODE,
  CLIENT_RECORD_FAILURE_CLOSE_CODE,
  bytesToUtf8,
  concatBytes,
  decodeBase64,
  utf8ToBytes,
} from '@/transport/crypto/primitives';
import {
  CHUNK_FLAG_ABORT,
  CHUNK_FLAG_EOF,
  ProtectedCodec,
  STREAM_CHUNK_SIZE,
  STREAM_KIND_REQ_CHUNK,
  STREAM_KIND_RES_CHUNK,
  decodeTunnelChunk,
  encodeTunnelChunk,
  isTunnelBinaryChunk,
} from '@/transport/crypto/protectedRecords';
import {
  createAtomicFileWriter,
  readFileChunk,
  requireFileSize,
  type AtomicFileWriter,
} from '@/transport/fileAdapter';
import { normalizeRelayEndpoint } from '@/transport/pairing';
import {
  TransportError,
  appendQueryToPath,
  parseApiErrorFromText,
  resolveRequestTimeoutMs,
  truncateUtf8Bytes,
  type HostProfile,
  type HostProfileSecrets,
  type TransportClient,
  type TransportDownloadOptions,
  type TransportDownloadResult,
  type TransportErrorCode,
  type TransportRequestOptions,
  type TransportUploadOptions,
  type WebSocketConstructor,
  type WebSocketLike,
} from '@/transport/types';

const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;
const HANDSHAKE_RETRY_MS = 1000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const AUTH_TIMEOUT_MS = 10_000;
const READY_WAIT_WINDOW_MS = 5_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_TIMEOUT_MS = 60_000;
const WS_CONNECTING = 0;
const WS_OPEN = 1;

type RelaySessionPhase =
  | 'idle'
  | 'connecting_ws'
  | 'handshaking'
  | 'authenticating'
  | 'ready';

export interface RelayTransportClientOptions {
  profile: HostProfile;
  secrets?: HostProfileSecrets;
  WebSocketImpl?: WebSocketConstructor;
  onAuthInvalid?: (reason: string) => void;
}

interface PendingTunnelEntry {
  reqId: string;
  mode: 'json' | 'file';
  destFileUri?: string;
  timeoutTimer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
  // 流式响应状态
  streamStarted: boolean;
  status: number;
  headers: Record<string, string>;
  jsonChunks: Uint8Array[];
  fileWriter: AtomicFileWriter | null;
  writeChain: Promise<void>;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

function getDefaultWebSocketCtor(): WebSocketConstructor {
  const ctor = globalThis.WebSocket as unknown as WebSocketConstructor | undefined;
  if (!ctor) {
    throw new TransportError('NETWORK_ERROR', '当前运行环境缺少 WebSocket 实现');
  }
  return ctor;
}

function normalizeIncomingWsData(
  raw: unknown,
): { isBinary: true; data: Uint8Array } | { isBinary: false; data: string } | null {
  if (typeof raw === 'string') {
    return { isBinary: false, data: raw };
  }
  if (raw instanceof ArrayBuffer) {
    return { isBinary: true, data: new Uint8Array(raw) };
  }
  if (ArrayBuffer.isView(raw)) {
    return {
      isBinary: true,
      data: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    };
  }
  if (Array.isArray(raw)) {
    const parts: Uint8Array[] = [];
    for (const item of raw) {
      if (item instanceof ArrayBuffer) {
        parts.push(new Uint8Array(item));
      } else if (ArrayBuffer.isView(item)) {
        parts.push(new Uint8Array(item.buffer, item.byteOffset, item.byteLength));
      }
    }
    if (parts.length > 0) {
      return { isBinary: true, data: concatBytes(...parts) };
    }
  }
  return null;
}

function escapeMultipartQuoted(value: string): string {
  return value.replace(/[\r\n"]/g, '_');
}

function getHeaderCaseInsensitive(
  headers: Record<string, string>,
  targetKey: string,
): string {
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return '';
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 将 Relay / 握手 / 认证关闭码与错误细节映射为清晰的中文诊断异常。
 */
export function diagnoseRelayFailure(params: {
  closeCode?: number;
  closeReason?: string;
  socketErrorMessage?: string;
  phase: RelaySessionPhase;
  handshakeElapsedMs?: number;
  hasConnectedOnce?: boolean;
}): TransportError {
  const {
    closeCode,
    closeReason = '',
    socketErrorMessage = '',
    phase,
    handshakeElapsedMs,
    hasConnectedOnce = false,
  } = params;
  const reasonLower = closeReason.toLowerCase();
  const errLower = socketErrorMessage.toLowerCase();

  if (
    errLower.includes('401') ||
    (errLower.includes('unauthorized') && phase === 'connecting_ws')
  ) {
    return new TransportError(
      'RELAY_SECRET_INVALID',
      'Relay 节点接入密钥错误 (401)',
      { closeCode, status: 401 },
    );
  }

  if (closeCode === 1009) {
    return new TransportError(
      'MESSAGE_TOO_BIG',
      '单帧数据超过中转节点允许的体积上限 (1009)，请使用分块上传',
      { closeCode: 1009 },
    );
  }

  if (closeCode === 1012) {
    // 仅在首次建连（尚未验证过公钥匹配）且远小于 15s attach 超时即被断开时判定为公钥不匹配；
    // 若此前已成功连通过，后续重连期遇到 1012 多为后端守护进程重启/闪断，应保持自动重连而非锁死断开态。
    if (
      !hasConnectedOnce &&
      phase === 'handshaking' &&
      typeof handshakeElapsedMs === 'number' &&
      handshakeElapsedMs < 10_000
    ) {
      return new TransportError(
        'HANDSHAKE_FAILED',
        '静态公钥不匹配，握手失败（后端拒绝了安全握手）',
        { closeCode: 1012 },
      );
    }
    return new TransportError(
      'DAEMON_OFFLINE',
      '后端守护进程当前未在线 (1012)',
      { closeCode: 1012 },
    );
  }

  if (closeCode === 1013) {
    return new TransportError(
      'RELAY_BUSY',
      'Relay 中转服务暂不可用或处于背压限流状态 (1013)',
      { closeCode: 1013 },
    );
  }

  if (closeCode === CLIENT_HANDSHAKE_FAILED_CLOSE_CODE) {
    return new TransportError(
      'HANDSHAKE_FAILED',
      closeReason || '静态公钥不匹配，握手失败',
      { closeCode },
    );
  }

  if (closeCode === CLIENT_RECORD_FAILURE_CLOSE_CODE || closeCode === 1011) {
    return new TransportError(
      'RECORD_FAILURE',
      '端到端加密通道数据校验失败，连接已安全关闭',
      { closeCode },
    );
  }

  if (closeCode === 1008) {
    if (
      reasonLower.includes('invalid handshake') ||
      reasonLower.includes('authentication failed') ||
      reasonLower.includes('handshake') ||
      reasonLower.includes('identity rotated')
    ) {
      return new TransportError(
        'HANDSHAKE_FAILED',
        '静态公钥不匹配，握手失败',
        { closeCode: 1008 },
      );
    }
    if (reasonLower.includes('protected endpoint')) {
      return new TransportError(
        'HANDSHAKE_FAILED',
        '服务端要求启用 Noise_NK 受保护加密模式',
        { closeCode: 1008 },
      );
    }
    return new TransportError(
      'AUTH_INVALID',
      '访问令牌无效或缺失 (401/1008)',
      { closeCode: 1008, status: 401 },
    );
  }

  if (phase === 'connecting_ws') {
    return new TransportError(
      'RELAY_UNREACHABLE',
      'Relay 服务器不可达，请检查中转地址与网络连接',
      { closeCode },
    );
  }

  if (phase === 'handshaking') {
    return new TransportError(
      'HANDSHAKE_FAILED',
      '静态公钥不匹配或后端未响应握手',
      { closeCode },
    );
  }

  if (phase === 'authenticating') {
    return new TransportError(
      'AUTH_INVALID',
      '访问令牌无效或缺失 (401/1008)',
      { closeCode, status: 401 },
    );
  }

  return new TransportError(
    'DISCONNECTED',
    `中转加密通道已断开${closeCode ? ` (${closeCode})` : ''}`,
    { closeCode },
  );
}

export class RelayTransportClient implements TransportClient {
  public readonly mode = 'relay' as const;

  private readonly relayEndpoint: string;
  private readonly serverId: string;
  private readonly daemonPublicKeyBytes: Uint8Array;
  private readonly authToken: string;
  private readonly relayAuthSecret: string;
  private readonly wsCtor: WebSocketConstructor;
  private readonly onAuthInvalid?: (reason: string) => void;

  private socket: WebSocketLike | null = null;
  private phase: RelaySessionPhase = 'idle';
  private status: WsConnectionStatus = 'disconnected';
  private shouldStayConnected = false;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;
  private lastSocketErrorMessage = '';
  private lastFatalError: TransportError | null = null;

  private handshakeInitiator: NoiseNKInitiator | null = null;
  private helloText = '';
  private handshakeStartedAt = 0;
  private codec: ProtectedCodec | null = null;

  private handshakeRetryTimer: ReturnType<typeof setInterval> | null = null;
  private handshakeTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private authTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS;
  private lastPongAt = 0;
  private activeCardId = '';

  private readonly pendingRequests = new Map<string, PendingTunnelEntry>();
  /**
   * 通道就绪等待队列：
   * - failOnTransient=true（供 connect() 使用）：单次握手失败立即 reject，供连接测试即时报错；
   * - failOnTransient=false（供 waitForChannelReady 5s 窗口使用）：瞬态重连不提前击穿，仅致命错或主动断连才 reject。
   */
  private readyWaiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    failOnTransient: boolean;
  }> = [];

  private readonly statusListeners = new Set<(status: WsConnectionStatus) => void>();
  private readonly frameListeners = new Set<(frame: WsServerFrame) => void>();
  private readonly openListeners = new Set<(info: { isReconnect: boolean }) => void>();

  constructor(options: RelayTransportClientOptions) {
    this.relayEndpoint = normalizeRelayEndpoint(options.profile.relayEndpoint ?? '');
    this.serverId = (options.profile.relayServerId ?? '').trim();
    if (!this.serverId) {
      throw new TransportError('NOT_CONFIGURED', 'Relay 档案缺少有效的 Server ID');
    }
    const pkB64 = (options.profile.daemonPublicKeyB64 ?? '').trim();
    try {
      this.daemonPublicKeyBytes = validateX25519PublicKeyB64(pkB64);
    } catch (err) {
      throw new TransportError(
        'HANDSHAKE_FAILED',
        '后端静态公钥格式无效或属于弱公钥',
        { cause: err },
      );
    }
    this.authToken = (options.secrets?.authToken ?? '').trim();
    this.relayAuthSecret = (options.secrets?.relayAuthSecret ?? '').trim();
    this.wsCtor = options.WebSocketImpl ?? getDefaultWebSocketCtor();
    this.onAuthInvalid = options.onAuthInvalid;
  }

  public getStatus(): WsConnectionStatus {
    return this.status;
  }

  public subscribeStatus(cb: (status: WsConnectionStatus) => void): () => void {
    this.statusListeners.add(cb);
    cb(this.status);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  public subscribeFrame(cb: (frame: WsServerFrame) => void): () => void {
    this.frameListeners.add(cb);
    return () => {
      this.frameListeners.delete(cb);
    };
  }

  public subscribeAuthenticatedOpen(
    cb: (info: { isReconnect: boolean }) => void,
  ): () => void {
    this.openListeners.add(cb);
    return () => {
      this.openListeners.delete(cb);
    };
  }

  public setHeartbeatIntervalMs(intervalMs: number): void {
    const normalized = Math.max(5_000, Math.floor(intervalMs));
    if (this.heartbeatIntervalMs === normalized) {
      return;
    }
    this.heartbeatIntervalMs = normalized;
    if (this.phase === 'ready') {
      this.startHeartbeat();
    }
  }

  public pingNow(): void {
    if (this.phase === 'ready') {
      this.sendEncryptedJson({ type: 'ping' });
    }
  }

  public sendPresence(cardId: string | null): void {
    this.activeCardId = cardId ?? '';
    if (this.phase === 'ready') {
      this.sendEncryptedJson({ type: 'presence', card_id: this.activeCardId });
    }
  }

  public connect(): Promise<void> {
    this.shouldStayConnected = true;
    this.lastFatalError = null;
    if (this.phase === 'ready' && this.socket && this.socket.readyState === WS_OPEN) {
      return Promise.resolve();
    }
    const waiterPromise = new Promise<void>((resolve, reject) => {
      this.readyWaiters.push({ resolve, reject, failOnTransient: true });
    });
    if (
      !this.socket ||
      (this.socket.readyState !== WS_CONNECTING && this.socket.readyState !== WS_OPEN)
    ) {
      this.clearReconnectTimer();
      this.openSocket();
    }
    return waiterPromise;
  }

  public disconnect(): void {
    this.shouldStayConnected = false;
    this.clearReconnectTimer();
    this.teardownSession(
      1000,
      'Client disconnect',
      new TransportError('DISCONNECTED', '中转连接已主动断开'),
    );
    this.setStatus('disconnected');
  }

  public reconnectNow(): void {
    this.reconnectAttempt = 0;
    this.lastFatalError = null;
    this.clearReconnectTimer();
    this.teardownSession(
      1000,
      'Client reconnect',
      new TransportError('DISCONNECTED', '中转连接正在重建'),
    );
    this.shouldStayConnected = true;
    this.openSocket();
  }

  // ===========================================================================
  // HTTP-over-WS 统一请求能力（单帧 JSON / 二进制下载 / 256KiB 流式分块上传）
  // ===========================================================================

  public async requestJson<T>(
    path: string,
    options: TransportRequestOptions = {},
  ): Promise<T> {
    const fullPath = appendQueryToPath(path, options.query);
    const method = options.method ?? 'GET';
    const timeoutMs = resolveRequestTimeoutMs(fullPath, options.timeoutMs, method);

    await this.waitForChannelReady(READY_WAIT_WINDOW_MS, options.signal);

    const reqId = `req_${generateUuid().replace(/-/g, '').slice(0, 16)}`;
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(options.headers ?? {}),
    };

    let bodyEncoding: 'none' | 'utf8' = 'none';
    let body = '';
    if (options.body !== undefined && options.body !== null) {
      bodyEncoding = 'utf8';
      if (typeof options.body === 'string') {
        body = options.body;
      } else {
        body = JSON.stringify(options.body);
        if (!getHeaderCaseInsensitive(headers, 'content-type')) {
          headers['content-type'] = 'application/json';
        }
      }
    }

    const resultPromise = this.registerPendingRequest<T>({
      reqId,
      mode: 'json',
      timeoutMs,
      signal: options.signal,
    });

    try {
      const bodyBytes = bodyEncoding === 'utf8' ? utf8ToBytes(body) : null;
      if (bodyBytes && bodyBytes.byteLength > STREAM_CHUNK_SIZE) {
        // 请求体超过 256 KiB 时按 Relay 规范切换模式二：http_request_start + "TR" 原生二进制分块流
        this.sendEncryptedJson({
          type: 'http_request_start',
          req_id: reqId,
          method,
          path: fullPath,
          headers,
          total_bytes: bodyBytes.byteLength,
        });
        for (let offset = 0; offset < bodyBytes.byteLength; offset += STREAM_CHUNK_SIZE) {
          if (options.signal?.aborted) {
            throw new TransportError('ABORTED', '请求已取消');
          }
          const end = Math.min(offset + STREAM_CHUNK_SIZE, bodyBytes.byteLength);
          const slice = bodyBytes.subarray(offset, end);
          const isLast = end >= bodyBytes.byteLength;
          this.sendEncryptedBinary(
            encodeTunnelChunk(
              STREAM_KIND_REQ_CHUNK,
              isLast ? CHUNK_FLAG_EOF : 0,
              reqId,
              slice,
            ),
          );
          if (!isLast) {
            await yieldTick();
          }
        }
      } else {
        this.sendEncryptedJson({
          type: 'http_request',
          req_id: reqId,
          method,
          path: fullPath,
          headers,
          body_encoding: bodyEncoding,
          body,
        });
      }
    } catch (err) {
      if (err instanceof TransportError && err.code === 'ABORTED') {
        try {
          this.sendEncryptedJson({ type: 'http_abort', req_id: reqId });
        } catch {
          // 忽略发送中止帧异常
        }
      }
      this.failPendingRequest(
        reqId,
        err instanceof Error
          ? err
          : new TransportError('NETWORK_ERROR', '发送加密请求失败', { cause: err }),
      );
    }

    return resultPromise;
  }

  public async downloadToFile(
    path: string,
    destFileUri: string,
    options: TransportDownloadOptions = {},
  ): Promise<TransportDownloadResult> {
    const timeoutMs = resolveRequestTimeoutMs(path, options.timeoutMs ?? 120_000, 'GET');
    await this.waitForChannelReady(READY_WAIT_WINDOW_MS, options.signal);

    const reqId = `dl_${generateUuid().replace(/-/g, '').slice(0, 16)}`;
    const resultPromise = this.registerPendingRequest<TransportDownloadResult>({
      reqId,
      mode: 'file',
      destFileUri,
      timeoutMs,
      signal: options.signal,
    });

    try {
      this.sendEncryptedJson({
        type: 'http_request',
        req_id: reqId,
        method: 'GET',
        path,
        headers: { accept: '*/*' },
        body_encoding: 'none',
        body: '',
      });
    } catch (err) {
      this.failPendingRequest(
        reqId,
        err instanceof Error
          ? err
          : new TransportError('NETWORK_ERROR', '发起加密媒体下载失败', { cause: err }),
      );
    }

    return resultPromise;
  }

  public async uploadMultipart<T>(
    path: string,
    options: TransportUploadOptions,
  ): Promise<T> {
    const method = options.method ?? 'POST';
    const timeoutMs = resolveRequestTimeoutMs(path, options.timeoutMs ?? 180_000);
    await this.waitForChannelReady(READY_WAIT_WINDOW_MS, options.signal);

    if (options.signal?.aborted) {
      throw new TransportError('ABORTED', '上传已取消');
    }

    const reqId = `up_${generateUuid().replace(/-/g, '').slice(0, 16)}`;
    const boundary = `----TravelerBoundary${generateUuid().replace(/-/g, '')}`;

    // 预先构建分段清单并精确计算 total_bytes（不将大文件一次性加载入内存）
    type UploadSegment =
      | { kind: 'bytes'; data: Uint8Array }
      | { kind: 'file'; fileUri: string; sizeBytes: number };

    const segments: UploadSegment[] = [];
    let totalBytes = 0;

    const pushText = (text: string) => {
      const encoded = utf8ToBytes(text);
      segments.push({ kind: 'bytes', data: encoded });
      totalBytes += encoded.byteLength;
    };

    if (options.fields) {
      for (const [key, value] of Object.entries(options.fields)) {
        pushText(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="${escapeMultipartQuoted(key)}"\r\n\r\n` +
            `${value}\r\n`,
        );
      }
    }

    for (const part of options.files) {
      const mimeType = part.mimeType || 'application/octet-stream';
      pushText(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${escapeMultipartQuoted(part.fieldName)}"; ` +
          `filename="${escapeMultipartQuoted(part.fileName)}"\r\n` +
          `Content-Type: ${mimeType}\r\n\r\n`,
      );
      if (part.bytes) {
        segments.push({ kind: 'bytes', data: part.bytes });
        totalBytes += part.bytes.byteLength;
      } else if (part.fileUri) {
        const sizeBytes = await requireFileSize(part.fileUri);
        segments.push({ kind: 'file', fileUri: part.fileUri, sizeBytes });
        totalBytes += sizeBytes;
      } else {
        throw new TransportError('PROTOCOL_ERROR', `上传文件 ${part.fileName} 缺少有效数据源`);
      }
      pushText('\r\n');
    }

    pushText(`--${boundary}--\r\n`);

    const responsePromise = this.registerPendingRequest<T>({
      reqId,
      mode: 'json',
      timeoutMs,
      signal: options.signal,
    });
    const pendingEntry = this.pendingRequests.get(reqId);

    try {
      this.sendEncryptedJson({
        type: 'http_request_start',
        req_id: reqId,
        method,
        path,
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': String(totalBytes),
          accept: 'application/json',
        },
        total_bytes: totalBytes,
      });

      options.onProgress?.(0, totalBytes);

      // 使用 256 KiB 缓冲 + 单块前瞻（lookahead）精确在末帧置 EOF，避免多发空帧
      const staging = new Uint8Array(STREAM_CHUNK_SIZE);
      let stagingLen = 0;
      let lookahead: Uint8Array | null = null;
      let sentBytes = 0;

      const emitChunk = async (chunk: Uint8Array) => {
        if (pendingEntry?.settled) {
          return;
        }
        if (options.signal?.aborted) {
          throw new TransportError('ABORTED', '文件上传已取消');
        }
        if (this.phase !== 'ready' || !this.codec) {
          throw new TransportError('DISCONNECTED', '上传过程中中转通道断开');
        }
        if (lookahead !== null) {
          this.sendEncryptedBinary(
            encodeTunnelChunk(STREAM_KIND_REQ_CHUNK, 0, reqId, lookahead),
          );
          sentBytes += lookahead.byteLength;
          options.onProgress?.(sentBytes, totalBytes);
          await yieldTick();
        }
        lookahead = chunk;
      };

      const feedBytes = async (data: Uint8Array) => {
        let pos = 0;
        while (pos < data.byteLength) {
          if (pendingEntry?.settled) {
            return;
          }
          const space = STREAM_CHUNK_SIZE - stagingLen;
          const take = Math.min(space, data.byteLength - pos);
          staging.set(data.subarray(pos, pos + take), stagingLen);
          stagingLen += take;
          pos += take;
          if (stagingLen === STREAM_CHUNK_SIZE) {
            const fullChunk = staging.slice(0, STREAM_CHUNK_SIZE);
            stagingLen = 0;
            await emitChunk(fullChunk);
          }
        }
      };

      for (const seg of segments) {
        if (pendingEntry?.settled) {
          break;
        }
        if (seg.kind === 'bytes') {
          await feedBytes(seg.data);
        } else {
          let offset = 0;
          while (offset < seg.sizeBytes) {
            if (pendingEntry?.settled) {
              break;
            }
            if (options.signal?.aborted) {
              throw new TransportError('ABORTED', '文件上传已取消');
            }
            const len = Math.min(STREAM_CHUNK_SIZE, seg.sizeBytes - offset);
            const slice = await readFileChunk(seg.fileUri, offset, len);
            if (slice.byteLength === 0) {
              break;
            }
            await feedBytes(slice);
            offset += slice.byteLength;
          }
        }
      }

      if (!pendingEntry?.settled) {
        if (stagingLen > 0) {
          await emitChunk(staging.slice(0, stagingLen));
          stagingLen = 0;
        }
        const finalPayload = lookahead ?? new Uint8Array(0);
        this.sendEncryptedBinary(
          encodeTunnelChunk(STREAM_KIND_REQ_CHUNK, CHUNK_FLAG_EOF, reqId, finalPayload),
        );
        sentBytes += finalPayload.byteLength;
        options.onProgress?.(sentBytes, totalBytes);
      }
    } catch (err) {
      if (this.phase === 'ready' && this.codec && !pendingEntry?.settled) {
        try {
          this.sendEncryptedJson({ type: 'http_abort', req_id: reqId });
        } catch {
          // 忽略发送中止帧异常
        }
      }
      this.failPendingRequest(
        reqId,
        err instanceof Error
          ? err
          : new TransportError('NETWORK_ERROR', '流式分块上传失败', { cause: err }),
      );
    }

    return responsePromise;
  }

  // ===========================================================================
  // 通道建连、Noise_NK 握手、二次 Auth 门禁与加解密收发
  // ===========================================================================

  private buildRelayWsUrl(): string {
    const params: Array<[string, string]> = [
      ['serverId', this.serverId],
      ['role', 'client'],
      ['v', '2'],
    ];
    if (this.relayAuthSecret) {
      params.push(['relaySecret', this.relayAuthSecret]);
    }
    const qs = params
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    return `${this.relayEndpoint}/ws?${qs}`;
  }

  private async waitForChannelReady(
    windowMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.phase === 'ready' && this.socket && this.socket.readyState === WS_OPEN) {
      return;
    }
    if (signal?.aborted) {
      throw new TransportError('ABORTED', '请求已取消');
    }
    if (
      this.lastFatalError &&
      (this.lastFatalError.code === 'AUTH_INVALID' ||
        this.lastFatalError.code === 'RELAY_SECRET_INVALID' ||
        this.lastFatalError.code === 'HANDSHAKE_FAILED')
    ) {
      throw this.lastFatalError;
    }

    if (!this.shouldStayConnected) {
      this.shouldStayConnected = true;
    }
    if (!this.socket || (this.socket.readyState !== WS_CONNECTING && this.socket.readyState !== WS_OPEN)) {
      this.clearReconnectTimer();
      this.openSocket();
    }

    return new Promise<void>((resolve, reject) => {
      let finished = false;
      const waiter = {
        failOnTransient: false,
        resolve: () => {
          if (finished) {
            return;
          }
          finished = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (err: Error) => {
          if (finished) {
            return;
          }
          finished = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      };

      const onAbort = () => {
        this.removeReadyWaiter(waiter);
        waiter.reject(new TransportError('ABORTED', '等待中转通道就绪时请求已取消'));
      };

      const timer = setTimeout(() => {
        this.removeReadyWaiter(waiter);
        waiter.reject(
          this.lastFatalError ??
            new TransportError(
              'DISCONNECTED',
              '中转加密通道尚未就绪，请检查网络连接或后端在线状态',
            ),
        );
      }, windowMs);

      signal?.addEventListener('abort', onAbort, { once: true });
      this.readyWaiters.push(waiter);
    });
  }

  private removeReadyWaiter(target: {
    resolve: () => void;
    reject: (err: Error) => void;
    failOnTransient: boolean;
  }): void {
    const idx = this.readyWaiters.indexOf(target);
    if (idx >= 0) {
      this.readyWaiters.splice(idx, 1);
    }
  }

  private openSocket(): void {
    const isReconnect = this.hasConnectedOnce;
    this.phase = 'connecting_ws';
    this.lastSocketErrorMessage = '';
    this.setStatus(isReconnect ? 'reconnecting' : 'connecting');

    let ws: WebSocketLike;
    try {
      ws = new this.wsCtor(this.buildRelayWsUrl());
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      const wrapped = new TransportError(
        'RELAY_UNREACHABLE',
        '无法建立 Relay WebSocket 连接',
        { cause: err },
      );
      this.lastFatalError = wrapped;
      this.rejectReadyWaiters(wrapped, { transientOnly: true });
      this.scheduleReconnect();
      return;
    }

    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws) {
        return;
      }
      this.startNoiseHandshake(ws);
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) {
        return;
      }
      this.handleSocketMessage(ws, event.data);
    };

    ws.onerror = (event) => {
      if (this.socket !== ws) {
        return;
      }
      const msg = extractSocketErrorText(event);
      if (msg) {
        this.lastSocketErrorMessage = msg;
      }
    };

    ws.onclose = (event) => {
      if (this.socket !== ws) {
        return;
      }
      const prevPhase = this.phase;
      const code = typeof event?.code === 'number' ? event.code : 1006;
      const reason = typeof event?.reason === 'string' ? event.reason : '';

      const diagnosed = diagnoseRelayFailure({
        closeCode: code,
        closeReason: reason,
        socketErrorMessage: this.lastSocketErrorMessage,
        phase: prevPhase,
        handshakeElapsedMs:
          prevPhase === 'handshaking' && this.handshakeStartedAt > 0
            ? Date.now() - this.handshakeStartedAt
            : undefined,
        hasConnectedOnce: this.hasConnectedOnce,
      });

      this.cleanupSessionStateOnly(diagnosed);

      const nonRetryCodes: TransportErrorCode[] = [
        'AUTH_INVALID',
        'RELAY_SECRET_INVALID',
        'HANDSHAKE_FAILED',
      ];

      if (!this.shouldStayConnected || nonRetryCodes.includes(diagnosed.code)) {
        this.shouldStayConnected = false;
        this.lastFatalError = diagnosed;
        this.setStatus('disconnected');
        this.rejectReadyWaiters(diagnosed);
        if (diagnosed.code === 'AUTH_INVALID') {
          this.onAuthInvalid?.(diagnosed.message);
        }
        return;
      }

      // 瞬态断连（如 1012 Daemon 重启、1006 弱网闪断）：仅通知 connect() 单次等待者，
      // 保留 waitForChannelReady(5000) 等待窗口以便通道自动恢复后无缝放行请求。
      this.lastFatalError = diagnosed;
      this.rejectReadyWaiters(diagnosed, { transientOnly: true });
      this.scheduleReconnect();
    };
  }

  private startNoiseHandshake(ws: WebSocketLike): void {
    this.phase = 'handshaking';
    this.handshakeStartedAt = Date.now();
    try {
      const { initiator, helloText } = createClientHello(this.daemonPublicKeyBytes, {
        binaryCiphertext: true,
      });
      this.handshakeInitiator = initiator;
      this.helloText = helloText;
    } catch (err) {
      const fatal = new TransportError(
        'HANDSHAKE_FAILED',
        '构造 Noise_NK 握手报文失败',
        { cause: err },
      );
      this.failAndCloseSocket(ws, CLIENT_HANDSHAKE_FAILED_CLOSE_CODE, fatal);
      return;
    }

    const sendHello = () => {
      if (this.socket !== ws || this.phase !== 'handshaking') {
        this.clearHandshakeTimers();
        return;
      }
      try {
        ws.send(this.helloText);
      } catch {
        // 交由 onclose 统一恢复
      }
    };

    sendHello();
    this.handshakeRetryTimer = setInterval(sendHello, HANDSHAKE_RETRY_MS);
    this.handshakeTimeoutTimer = setTimeout(() => {
      if (this.socket !== ws || this.phase !== 'handshaking') {
        return;
      }
      const timeoutErr = new TransportError(
        'DAEMON_OFFLINE',
        'Noise_NK 握手超时（15 秒内未收到后端响应）',
        { closeCode: CLIENT_HANDSHAKE_FAILED_CLOSE_CODE },
      );
      this.failAndCloseSocket(ws, CLIENT_HANDSHAKE_FAILED_CLOSE_CODE, timeoutErr);
    }, HANDSHAKE_TIMEOUT_MS);
  }

  private handleSocketMessage(ws: WebSocketLike, raw: unknown): void {
    const normalized = normalizeIncomingWsData(raw);
    if (!normalized) {
      return;
    }

    if (this.phase === 'handshaking') {
      if (normalized.isBinary) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(normalized.data);
      } catch {
        return;
      }
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        (parsed as Record<string, unknown>).type !== 'e2ee_ready'
      ) {
        return;
      }

      this.clearHandshakeTimers();
      if (!this.handshakeInitiator) {
        return;
      }

      try {
        const codec = completeClientHandshake(
          this.handshakeInitiator,
          normalized.data,
        );
        this.handshakeInitiator = null;
        this.codec = codec;
      } catch (err) {
        const fatal = new TransportError(
          'HANDSHAKE_FAILED',
          '静态公钥不匹配，握手失败',
          { closeCode: CLIENT_HANDSHAKE_FAILED_CLOSE_CODE, cause: err },
        );
        this.failAndCloseSocket(ws, CLIENT_HANDSHAKE_FAILED_CLOSE_CODE, fatal);
        return;
      }

      this.startChannelAuth(ws);
      return;
    }

    // 已进入加密态（authenticating / ready）：忽略服务端重发的重复明文 e2ee_ready
    if (!normalized.isBinary && normalized.data.trimStart().startsWith('{')) {
      try {
        const maybeHandshake = JSON.parse(normalized.data) as { type?: unknown };
        if (maybeHandshake?.type === 'e2ee_ready') {
          return;
        }
      } catch {
        // 交由下方解密路径拒绝明文注入
      }
    }

    if (!this.codec) {
      return;
    }

    let decrypted: { kind: 'text' | 'binary'; text?: string; data: Uint8Array };
    try {
      decrypted = this.codec.decrypt(normalized.isBinary, normalized.data);
    } catch (err) {
      const fatal = new TransportError(
        'RECORD_FAILURE',
        '端到端加密通道密文验签失败，连接已安全关闭',
        { closeCode: CLIENT_RECORD_FAILURE_CLOSE_CODE, cause: err },
      );
      this.failAndCloseSocket(ws, CLIENT_RECORD_FAILURE_CLOSE_CODE, fatal);
      return;
    }

    // 任意成功通过 ChaCha20-Poly1305 验签解密的入站帧均证明后端通道存活，
    // 同步刷新活性时间戳，防止长对话高吞吐流式/分块下载期间因 pong 排队延迟触发假心跳超时断连。
    if (this.phase === 'ready') {
      this.lastPongAt = Date.now();
    }

    if (decrypted.kind === 'binary') {
      this.handleDecryptedBinaryFrame(decrypted.data);
      return;
    }

    if (decrypted.text !== undefined) {
      this.handleDecryptedTextFrame(ws, decrypted.text);
    }
  }

  private startChannelAuth(ws: WebSocketLike): void {
    this.phase = 'authenticating';
    try {
      this.sendEncryptedJson({ type: 'auth', token: this.authToken });
    } catch (err) {
      const fatal = new TransportError('AUTH_INVALID', '发送通道认证请求失败', {
        cause: err,
      });
      this.failAndCloseSocket(ws, CLIENT_RECORD_FAILURE_CLOSE_CODE, fatal);
      return;
    }

    this.authTimeoutTimer = setTimeout(() => {
      if (this.socket !== ws || this.phase !== 'authenticating') {
        return;
      }
      const err = new TransportError(
        'AUTH_INVALID',
        '通道认证超时（10 秒内未收到 auth_ok）',
        { closeCode: 1008 },
      );
      this.failAndCloseSocket(ws, 1008, err);
    }, AUTH_TIMEOUT_MS);
  }

  private handleDecryptedTextFrame(ws: WebSocketLike, text: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const kind = msg.kind;
    if (kind === 'control') {
      const eventType = msg.event_type;
      if (eventType === 'auth_ok') {
        if (this.phase === 'authenticating') {
          this.clearAuthTimer();
          this.phase = 'ready';
          const wasReconnect = this.hasConnectedOnce;
          this.hasConnectedOnce = true;
          this.reconnectAttempt = 0;
          this.lastFatalError = null;
          this.lastPongAt = Date.now();
          this.setStatus('connected');
          this.startHeartbeat();
          this.resolveReadyWaiters();

          if (this.activeCardId) {
            this.sendEncryptedJson({
              type: 'presence',
              card_id: this.activeCardId,
            });
          }

          for (const listener of this.openListeners) {
            try {
              listener({ isReconnect: wasReconnect });
            } catch {
              // 隔离订阅者异常
            }
          }
        }
        return;
      }

      if (eventType === 'auth_error') {
        this.clearAuthTimer();
        const detail =
          typeof msg.detail === 'string' && msg.detail.trim()
            ? msg.detail.trim()
            : '访问令牌无效或缺失 (401/1008)';
        const authErr = new TransportError('AUTH_INVALID', detail, {
          closeCode: 1008,
          status: 401,
        });
        this.shouldStayConnected = false;
        this.lastFatalError = authErr;
        this.onAuthInvalid?.(detail);
        this.failAndCloseSocket(ws, 1008, authErr);
        return;
      }

      if (eventType === 'pong') {
        this.lastPongAt = Date.now();
      }
    }

    if (kind === 'http_response') {
      this.handleHttpSingleResponse(msg);
      return;
    }

    if (kind === 'http_response_start') {
      this.handleHttpResponseStart(msg);
      return;
    }

    // 仅在完成认证后向业务层派发控制/瞬态/同步帧
    if (this.phase === 'ready') {
      const frame = msg as unknown as WsServerFrame;
      for (const listener of this.frameListeners) {
        try {
          listener(frame);
        } catch {
          // 隔离订阅者异常
        }
      }
    }
  }

  private handleHttpSingleResponse(msg: Record<string, unknown>): void {
    const reqId = typeof msg.req_id === 'string' ? msg.req_id : '';
    const entry = this.pendingRequests.get(reqId);
    if (!entry || entry.settled) {
      return;
    }

    const status = typeof msg.status === 'number' ? msg.status : 500;
    const headers =
      typeof msg.headers === 'object' && msg.headers !== null
        ? (msg.headers as Record<string, string>)
        : {};
    const contentType = getHeaderCaseInsensitive(headers, 'content-type');
    const bodyEncoding =
      typeof msg.body_encoding === 'string' ? msg.body_encoding : 'utf8';
    const rawBody = typeof msg.body === 'string' ? msg.body : '';

    if (status < 200 || status >= 300) {
      let errText = rawBody;
      if (bodyEncoding === 'base64' && rawBody) {
        try {
          errText = bytesToUtf8(decodeBase64(rawBody));
        } catch {
          errText = '';
        }
      }
      const apiErr = parseApiErrorFromText(status, contentType, errText);
      if (status === 401) {
        this.onAuthInvalid?.(apiErr.message);
      }
      this.failPendingRequest(reqId, apiErr);
      return;
    }

    if (entry.mode === 'file') {
      let bytes: Uint8Array;
      try {
        if (bodyEncoding === 'base64') {
          bytes = decodeBase64(rawBody);
        } else if (bodyEncoding === 'none') {
          bytes = new Uint8Array(0);
        } else {
          bytes = utf8ToBytes(rawBody);
        }
      } catch (err) {
        this.failPendingRequest(
          reqId,
          new TransportError('PROTOCOL_ERROR', '解码响应媒体数据失败', { cause: err }),
        );
        return;
      }

      const destUri = entry.destFileUri ?? '';
      entry.settled = true;
      this.cleanupPendingEntryTimers(entry);
      this.pendingRequests.delete(reqId);

      void (async () => {
        const writer = await createAtomicFileWriter(destUri);
        try {
          await writer.append(bytes);
          const sizeBytes = await writer.commit();
          entry.resolve({
            mimeType: contentType || 'application/octet-stream',
            sizeBytes,
          } satisfies TransportDownloadResult);
        } catch (err) {
          await writer.abort();
          entry.reject(
            new TransportError('NETWORK_ERROR', '写入本地媒体缓存失败', {
              cause: err,
            }),
          );
        }
      })();
      return;
    }

    // JSON 模式解析
    if (status === 204 || bodyEncoding === 'none' || !rawBody) {
      this.resolvePendingRequest(reqId, undefined);
      return;
    }

    let text = rawBody;
    if (bodyEncoding === 'base64') {
      try {
        text = bytesToUtf8(decodeBase64(rawBody));
      } catch (err) {
        this.failPendingRequest(
          reqId,
          new TransportError('PROTOCOL_ERROR', '解码响应正文失败', { cause: err }),
        );
        return;
      }
    }

    try {
      const parsed = JSON.parse(text);
      this.resolvePendingRequest(reqId, parsed);
    } catch {
      this.resolvePendingRequest(reqId, text);
    }
  }

  private handleHttpResponseStart(msg: Record<string, unknown>): void {
    const reqId = typeof msg.req_id === 'string' ? msg.req_id : '';
    const entry = this.pendingRequests.get(reqId);
    if (!entry || entry.settled) {
      return;
    }

    entry.streamStarted = true;
    entry.status = typeof msg.status === 'number' ? msg.status : 500;
    entry.headers =
      typeof msg.headers === 'object' && msg.headers !== null
        ? (msg.headers as Record<string, string>)
        : {};

    if (entry.mode === 'file' && entry.status >= 200 && entry.status < 300) {
      const destUri = entry.destFileUri ?? '';
      entry.writeChain = entry.writeChain
        .then(async () => {
          const created = await createAtomicFileWriter(destUri);
          if (entry.settled) {
            await created.abort();
            return;
          }
          entry.fileWriter = created;
        })
        .catch((err) => {
          this.failPendingRequest(
            reqId,
            new TransportError('NETWORK_ERROR', '创建本地媒体临时文件失败', {
              cause: err,
            }),
          );
        });
    }
  }

  private handleDecryptedBinaryFrame(raw: Uint8Array): void {
    if (!isTunnelBinaryChunk(raw)) {
      return;
    }
    let chunk: ReturnType<typeof decodeTunnelChunk>;
    try {
      chunk = decodeTunnelChunk(raw);
    } catch {
      return;
    }
    if (chunk.streamKind !== STREAM_KIND_RES_CHUNK) {
      return;
    }
    const entry = this.pendingRequests.get(chunk.reqId);
    if (!entry || entry.settled) {
      return;
    }

    if (chunk.isAbort) {
      this.failPendingRequest(
        chunk.reqId,
        new TransportError('ABORTED', '服务端中止了流式响应传输'),
      );
      return;
    }

    const piece = chunk.data.slice();

    // 当为文件下载且状态码为 2xx 时，严格按串行 Promise 链增量写入临时文件
    if (entry.mode === 'file' && entry.status >= 200 && entry.status < 300) {
      if (piece.byteLength > 0) {
        entry.writeChain = entry.writeChain
          .then(async () => {
            if (entry.settled || !entry.fileWriter) {
              return;
            }
            await entry.fileWriter.append(piece);
          })
          .catch((err) => {
            this.failPendingRequest(
              chunk.reqId,
              new TransportError('NETWORK_ERROR', '写入流式媒体分块失败', {
                cause: err,
              }),
            );
          });
      }

      if (chunk.isEof) {
        entry.writeChain = entry.writeChain
          .then(async () => {
            if (entry.settled) {
              return;
            }
            const writer = entry.fileWriter;
            entry.fileWriter = null;
            const sizeBytes = writer ? await writer.commit() : 0;
            const contentType =
              getHeaderCaseInsensitive(entry.headers, 'content-type') ||
              'application/octet-stream';
            this.resolvePendingRequest(chunk.reqId, {
              mimeType: contentType,
              sizeBytes,
            } satisfies TransportDownloadResult);
          })
          .catch((err) => {
            this.failPendingRequest(
              chunk.reqId,
              new TransportError('NETWORK_ERROR', '提交媒体缓存落盘失败', {
                cause: err,
              }),
            );
          });
      }
      return;
    }

    // 超 256KiB 的 JSON 响应或非 2xx 错误流：收集分块待 EOF 后拼装解码
    if (piece.byteLength > 0) {
      entry.jsonChunks.push(piece);
    }

    if (chunk.isEof) {
      const merged = concatBytes(...entry.jsonChunks);
      entry.jsonChunks.length = 0;
      const contentType = getHeaderCaseInsensitive(entry.headers, 'content-type');
      let text = '';
      try {
        text = bytesToUtf8(merged);
      } catch {
        text = '';
      }

      if (entry.status < 200 || entry.status >= 300) {
        const apiErr = parseApiErrorFromText(entry.status, contentType, text);
        if (entry.status === 401) {
          this.onAuthInvalid?.(apiErr.message);
        }
        this.failPendingRequest(chunk.reqId, apiErr);
        return;
      }

      if (!text) {
        this.resolvePendingRequest(chunk.reqId, undefined);
        return;
      }

      try {
        this.resolvePendingRequest(chunk.reqId, JSON.parse(text));
      } catch {
        this.resolvePendingRequest(chunk.reqId, text);
      }
    }
  }

  private registerPendingRequest<T>(params: {
    reqId: string;
    mode: 'json' | 'file';
    destFileUri?: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (params.signal?.aborted) {
        reject(new TransportError('ABORTED', '请求已取消'));
        return;
      }

      const timeoutTimer = setTimeout(() => {
        if (this.phase === 'ready' && this.codec) {
          try {
            this.sendEncryptedJson({ type: 'http_abort', req_id: params.reqId });
          } catch {
            // 忽略中止帧发送异常
          }
        }
        this.failPendingRequest(
          params.reqId,
          new TransportError(
            'TIMEOUT',
            `请求超时（超过 ${Math.round(params.timeoutMs / 1000)} 秒）`,
          ),
        );
      }, params.timeoutMs);

      const onAbort = () => {
        if (this.phase === 'ready' && this.codec) {
          try {
            this.sendEncryptedJson({ type: 'http_abort', req_id: params.reqId });
          } catch {
            // 忽略中止帧发送异常
          }
        }
        this.failPendingRequest(
          params.reqId,
          new TransportError('ABORTED', '请求已取消'),
        );
      };

      params.signal?.addEventListener('abort', onAbort, { once: true });

      const entry: PendingTunnelEntry = {
        reqId: params.reqId,
        mode: params.mode,
        destFileUri: params.destFileUri,
        timeoutTimer,
        signal: params.signal,
        onAbort,
        settled: false,
        streamStarted: false,
        status: 0,
        headers: {},
        jsonChunks: [],
        fileWriter: null,
        writeChain: Promise.resolve(),
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      this.pendingRequests.set(params.reqId, entry);
    });
  }

  private resolvePendingRequest(reqId: string, value: unknown): void {
    const entry = this.pendingRequests.get(reqId);
    if (!entry || entry.settled) {
      return;
    }
    entry.settled = true;
    this.pendingRequests.delete(reqId);
    this.cleanupPendingEntryTimers(entry);
    entry.resolve(value);
  }

  private failPendingRequest(reqId: string, err: Error): void {
    const entry = this.pendingRequests.get(reqId);
    if (!entry || entry.settled) {
      return;
    }
    entry.settled = true;
    this.pendingRequests.delete(reqId);
    this.cleanupPendingEntryTimers(entry);
    const writer = entry.fileWriter;
    entry.fileWriter = null;
    if (writer) {
      void writer.abort().catch(() => {});
    }
    entry.reject(err);
  }

  private cleanupPendingEntryTimers(entry: PendingTunnelEntry): void {
    clearTimeout(entry.timeoutTimer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
  }

  private failAllPendingRequests(err: Error): void {
    const ids = Array.from(this.pendingRequests.keys());
    for (const reqId of ids) {
      this.failPendingRequest(reqId, err);
    }
  }

  private sendEncryptedJson(payload: Record<string, unknown>): void {
    if (!this.codec || !this.socket || this.socket.readyState !== WS_OPEN) {
      throw new TransportError('DISCONNECTED', '加密通道未就绪');
    }
    const { payload: wire } = this.codec.encrypt(JSON.stringify(payload));
    this.socket.send(wire);
  }

  private sendEncryptedBinary(bytes: Uint8Array): void {
    if (!this.codec || !this.socket || this.socket.readyState !== WS_OPEN) {
      throw new TransportError('DISCONNECTED', '加密通道未就绪');
    }
    const { payload: wire } = this.codec.encrypt(bytes);
    this.socket.send(wire);
  }

  private failAndCloseSocket(
    ws: WebSocketLike,
    closeCode: number,
    err: TransportError,
  ): void {
    this.lastFatalError = err;
    if (
      err.code === 'AUTH_INVALID' ||
      err.code === 'HANDSHAKE_FAILED' ||
      err.code === 'RELAY_SECRET_INVALID'
    ) {
      this.shouldStayConnected = false;
    }
    this.teardownSession(
      closeCode,
      truncateUtf8Bytes(err.message, 120),
      err,
      { transientOnly: this.shouldStayConnected },
    );
    if (!this.shouldStayConnected) {
      this.setStatus('disconnected');
    } else {
      this.scheduleReconnect();
    }
  }

  private teardownSession(
    closeCode: number,
    closeReason: string,
    err: Error,
    options?: { transientOnly?: boolean },
  ): void {
    const ws = this.socket;
    this.cleanupSessionStateOnly(err);
    this.rejectReadyWaiters(err, options);
    if (ws) {
      this.detachSocket(ws);
      try {
        if (ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING) {
          const safeReason = truncateUtf8Bytes(closeReason, 120);
          ws.close(closeCode, safeReason);
        }
      } catch {
        // 忽略关闭异常
      }
    }
  }

  private cleanupSessionStateOnly(err: Error): void {
    this.socket = null;
    this.phase = 'idle';
    this.handshakeInitiator = null;
    this.helloText = '';
    this.handshakeStartedAt = 0;
    this.clearHandshakeTimers();
    this.clearAuthTimer();
    this.stopHeartbeat();
    if (this.codec) {
      this.codec.clear();
      this.codec = null;
    }
    this.failAllPendingRequests(err);
  }

  private detachSocket(ws: WebSocketLike): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
  }

  private clearHandshakeTimers(): void {
    if (this.handshakeRetryTimer !== null) {
      clearInterval(this.handshakeRetryTimer);
      this.handshakeRetryTimer = null;
    }
    if (this.handshakeTimeoutTimer !== null) {
      clearTimeout(this.handshakeTimeoutTimer);
      this.handshakeTimeoutTimer = null;
    }
  }

  private clearAuthTimer(): void {
    if (this.authTimeoutTimer !== null) {
      clearTimeout(this.authTimeoutTimer);
      this.authTimeoutTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const delay =
      RECONNECT_BACKOFF_MS[
        Math.min(this.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)
      ];
    this.reconnectAttempt += 1;
    this.setStatus('reconnecting');

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldStayConnected) {
        this.openSocket();
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.phase !== 'ready' || !this.socket || this.socket.readyState !== WS_OPEN) {
        return;
      }
      const timeoutThreshold = Math.max(
        HEARTBEAT_TIMEOUT_MS,
        this.heartbeatIntervalMs * 2 + 10_000,
      );
      if (this.lastPongAt > 0 && Date.now() - this.lastPongAt > timeoutThreshold) {
        try {
          this.socket.close(4000, 'Heartbeat timeout');
        } catch {
          // 忽略关闭异常
        }
        return;
      }
      try {
        this.sendEncryptedJson({ type: 'ping' });
      } catch {
        // 交由 onclose 恢复
      }
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private setStatus(next: WsConnectionStatus): void {
    if (this.status === next) {
      return;
    }
    this.status = next;
    for (const listener of this.statusListeners) {
      try {
        listener(next);
      } catch {
        // 隔离订阅者异常
      }
    }
  }

  private resolveReadyWaiters(): void {
    if (this.readyWaiters.length === 0) {
      return;
    }
    const list = this.readyWaiters.splice(0);
    for (const item of list) {
      item.resolve();
    }
  }

  private rejectReadyWaiters(
    err: Error,
    options?: { transientOnly?: boolean },
  ): void {
    if (this.readyWaiters.length === 0) {
      return;
    }
    if (options?.transientOnly) {
      const toReject: Array<{
        resolve: () => void;
        reject: (err: Error) => void;
        failOnTransient: boolean;
      }> = [];
      const toKeep: Array<{
        resolve: () => void;
        reject: (err: Error) => void;
        failOnTransient: boolean;
      }> = [];
      for (const item of this.readyWaiters) {
        if (item.failOnTransient) {
          toReject.push(item);
        } else {
          toKeep.push(item);
        }
      }
      this.readyWaiters = toKeep;
      for (const item of toReject) {
        item.reject(err);
      }
      return;
    }
    const list = this.readyWaiters.splice(0);
    for (const item of list) {
      item.reject(err);
    }
  }
}

function extractSocketErrorText(event: unknown): string {
  if (!event || typeof event !== 'object') {
    return '';
  }
  const rec = event as Record<string, unknown>;
  if (typeof rec.message === 'string') {
    return rec.message;
  }
  if (rec.error && typeof rec.error === 'object') {
    const inner = rec.error as Record<string, unknown>;
    if (typeof inner.message === 'string') {
      return inner.message;
    }
  }
  return '';
}
