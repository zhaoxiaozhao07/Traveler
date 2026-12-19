/**
 * 直连模式传输引擎（DirectTransportClient）：
 * - REST API：原生 fetch + Bearer Token + 动态超时 + ApiError 解析；
 * - 文件下载：RN 侧优先 expo-file-system.createDownloadResumable，Node 侧流式原子落盘；
 * - 文件上传：RN 侧 XMLHttpRequest + FormData（带实时进度），Node 侧原生 fetch + FormData；
 * - 实时通道：直连 ws(s)://.../ws?token=...，25s ping（可调）/ 60s pong 超时 / 指数退避 / 1008 与连续 1006 鉴权探测。
 */

import type { WsConnectionStatus, WsServerFrame } from '@/api/types';
import {
  createAtomicFileWriter,
  deletePathIfExists,
  getExistingFileSize,
  getExpoFileSystem,
  isReactNativeRuntime,
  readFileAllBytes,
  writeTempBytesFile,
} from '@/transport/fileAdapter';
import { normalizeDirectBaseUrl } from '@/transport/pairing';
import {
  ApiError,
  TransportError,
  appendQueryToPath,
  parseApiErrorFromText,
  resolveRequestTimeoutMs,
  type HostProfile,
  type HostProfileSecrets,
  type TransportClient,
  type TransportDownloadOptions,
  type TransportDownloadResult,
  type TransportRequestOptions,
  type TransportUploadOptions,
  type WebSocketConstructor,
  type WebSocketLike,
} from '@/transport/types';
import { generateUuid } from '@/lib/utils';

const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_TIMEOUT_MS = 60_000;
const WS_CONNECTING = 0;
const WS_OPEN = 1;

export interface DirectTransportClientOptions {
  profile: HostProfile;
  secrets?: HostProfileSecrets;
  WebSocketImpl?: WebSocketConstructor;
  onAuthInvalid?: (reason: string) => void;
}

function getDefaultWebSocketCtor(): WebSocketConstructor {
  const ctor = globalThis.WebSocket as unknown as WebSocketConstructor | undefined;
  if (!ctor) {
    throw new TransportError('NETWORK_ERROR', '当前运行环境缺少 WebSocket 实现');
  }
  return ctor;
}

function extractExtensionFromName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot).replace(/[^A-Za-z0-9.]/g, '');
    if (ext.length <= 8) {
      return ext;
    }
  }
  return '.bin';
}

export class DirectTransportClient implements TransportClient {
  public readonly mode = 'direct' as const;

  private readonly baseUrl: string;
  private readonly authToken: string;
  private readonly wsCtor: WebSocketConstructor;
  private readonly onAuthInvalid?: (reason: string) => void;

  private socket: WebSocketLike | null = null;
  private status: WsConnectionStatus = 'disconnected';
  private shouldStayConnected = false;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;
  private consecutiveAbnormalCloses = 0;
  private authProbeInFlight = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS;
  private lastPongAt = 0;
  private activeCardId = '';
  private connectResolvers: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];

  private readonly statusListeners = new Set<(status: WsConnectionStatus) => void>();
  private readonly frameListeners = new Set<(frame: WsServerFrame) => void>();
  private readonly openListeners = new Set<(info: { isReconnect: boolean }) => void>();

  constructor(options: DirectTransportClientOptions) {
    this.baseUrl = normalizeDirectBaseUrl(options.profile.directBaseUrl ?? '');
    this.authToken = (options.secrets?.authToken ?? '').trim();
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
    if (this.socket && this.socket.readyState === WS_OPEN) {
      this.startHeartbeat();
    }
  }

  public pingNow(): void {
    this.sendRaw({ type: 'ping' });
  }

  public sendPresence(cardId: string | null): void {
    this.activeCardId = cardId ?? '';
    this.sendRaw({ type: 'presence', card_id: this.activeCardId });
  }

  public connect(): Promise<void> {
    this.shouldStayConnected = true;
    if (this.socket && this.socket.readyState === WS_OPEN) {
      return Promise.resolve();
    }
    const promise = new Promise<void>((resolve, reject) => {
      this.connectResolvers.push({ resolve, reject });
    });
    if (!this.socket || this.socket.readyState !== WS_CONNECTING) {
      this.clearReconnectTimer();
      this.openSocket();
    }
    return promise;
  }

  public disconnect(): void {
    this.shouldStayConnected = false;
    this.consecutiveAbnormalCloses = 0;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.rejectPendingConnects(
      new TransportError('DISCONNECTED', '连接已主动断开'),
    );

    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      this.detachSocket(ws);
      try {
        if (ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING) {
          ws.close(1000, 'Client disconnect');
        }
      } catch {
        // 忽略关闭异常
      }
    }
    this.setStatus('disconnected');
  }

  public reconnectNow(): void {
    this.reconnectAttempt = 0;
    this.consecutiveAbnormalCloses = 0;
    this.clearReconnectTimer();
    this.stopHeartbeat();

    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      this.detachSocket(ws);
      try {
        ws.close(1000, 'Client reconnect');
      } catch {
        // 忽略关闭异常
      }
    }
    this.shouldStayConnected = true;
    this.openSocket();
  }

  // ===========================================================================
  // REST JSON / 二进制下载 / Multipart 上传
  // ===========================================================================

  public async requestJson<T>(
    path: string,
    options: TransportRequestOptions = {},
  ): Promise<T> {
    const fullPath = appendQueryToPath(path, options.query);
    const url = this.resolveHttpUrl(fullPath);
    const method = options.method ?? 'GET';
    const timeoutMs = resolveRequestTimeoutMs(fullPath, options.timeoutMs, method);

    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.headers ?? {}),
    };
    if (this.authToken && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }

    let serializedBody: string | undefined;
    if (options.body !== undefined && options.body !== null) {
      if (typeof options.body === 'string') {
        serializedBody = options.body;
      } else {
        serializedBody = JSON.stringify(options.body);
        if (!headers['Content-Type'] && !headers['content-type']) {
          headers['Content-Type'] = 'application/json';
        }
      }
    }

    const { signal, cleanup, wasTimedOut } = this.createTimeoutAbortSignal(
      timeoutMs,
      options.signal,
    );

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: serializedBody,
        signal,
      });
    } catch (err) {
      cleanup();
      if (wasTimedOut()) {
        throw new TransportError('TIMEOUT', `请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`, {
          cause: err,
        });
      }
      if (options.signal?.aborted) {
        throw new TransportError('ABORTED', '请求已取消', { cause: err });
      }
      throw new TransportError(
        'NETWORK_ERROR',
        '无法连接到 Traveler 后端，请确认网络与服务地址可用',
        { cause: err },
      );
    }

    cleanup();

    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const apiErr = parseApiErrorFromText(response.status, contentType, errText);
      if (response.status === 401) {
        this.onAuthInvalid?.(apiErr.message);
      }
      throw apiErr;
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const rawText = await response.text();
    if (!rawText) {
      return undefined as T;
    }
    if (contentType.toLowerCase().includes('application/json')) {
      return JSON.parse(rawText) as T;
    }
    try {
      return JSON.parse(rawText) as T;
    } catch {
      return rawText as unknown as T;
    }
  }

  public async downloadToFile(
    path: string,
    destFileUri: string,
    options: TransportDownloadOptions = {},
  ): Promise<TransportDownloadResult> {
    const url = this.resolveHttpUrl(path);
    const headers: Record<string, string> = {};
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }

    const expoFs = getExpoFileSystem();
    if (expoFs?.createDownloadResumable && isReactNativeRuntime()) {
      const timeoutMs = resolveRequestTimeoutMs(path, options.timeoutMs ?? 120_000, 'GET');
      const tempUri = `${destFileUri}.dl.${generateUuid().slice(0, 8)}`;
      const parentIdx = destFileUri.lastIndexOf('/');
      if (parentIdx > 'file://'.length) {
        await expoFs.makeDirectoryAsync(destFileUri.slice(0, parentIdx + 1), {
          intermediates: true,
        });
      }

      const resumable = expoFs.createDownloadResumable(url, tempUri, { headers });
      let timedOut = false;
      const onAbort = () => {
        void resumable.cancelAsync().catch(() => {});
      };
      if (options.signal) {
        if (options.signal.aborted) {
          throw new TransportError('ABORTED', '下载已取消');
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        void resumable.cancelAsync().catch(() => {});
      }, timeoutMs);

      try {
        const result = await resumable.downloadAsync();
        if (timedOut) {
          await deletePathIfExists(tempUri);
          throw new TransportError('TIMEOUT', '媒体下载超时');
        }
        if (!result) {
          await deletePathIfExists(tempUri);
          throw new TransportError('ABORTED', '下载已中断或未返回数据');
        }
        if (result.status < 200 || result.status >= 300) {
          let errBody = '';
          try {
            errBody = await expoFs.readAsStringAsync(tempUri, {
              encoding: expoFs.EncodingType?.UTF8 ?? 'utf8',
            });
          } catch {
            // 忽略错误体读取失败
          }
          await deletePathIfExists(tempUri);
          const ct =
            result.headers['content-type'] ??
            result.headers['Content-Type'] ??
            '';
          const apiErr = parseApiErrorFromText(result.status, ct, errBody);
          if (result.status === 401) {
            this.onAuthInvalid?.(apiErr.message);
          }
          throw apiErr;
        }

        await deletePathIfExists(destFileUri);
        await expoFs.moveAsync({ from: tempUri, to: destFileUri });
        const sizeBytes = (await getExistingFileSize(destFileUri)) ?? 0;
        const mimeType =
          result.mimeType ||
          result.headers['content-type'] ||
          result.headers['Content-Type'] ||
          'application/octet-stream';
        return { mimeType, sizeBytes };
      } catch (err) {
        await deletePathIfExists(tempUri);
        if (err instanceof ApiError || err instanceof TransportError) {
          throw err;
        }
        if (timedOut) {
          throw new TransportError('TIMEOUT', '媒体下载超时', { cause: err });
        }
        if (options.signal?.aborted) {
          throw new TransportError('ABORTED', '下载已取消', { cause: err });
        }
        throw new TransportError('NETWORK_ERROR', '媒体资源下载失败，请检查网络连接', {
          cause: err,
        });
      } finally {
        clearTimeout(timeoutTimer);
        options.signal?.removeEventListener('abort', onAbort);
      }
    }

    // Node / Vitest 或降级路径：通过 fetch 流式落盘至原子写入器
    const timeoutMs = resolveRequestTimeoutMs(path, options.timeoutMs ?? 120_000, 'GET');
    const { signal, cleanup, wasTimedOut } = this.createTimeoutAbortSignal(
      timeoutMs,
      options.signal,
    );

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers,
        signal,
      });
    } catch (err) {
      cleanup();
      if (wasTimedOut()) {
        throw new TransportError('TIMEOUT', '媒体下载超时', { cause: err });
      }
      if (options.signal?.aborted) {
        throw new TransportError('ABORTED', '媒体下载已取消', { cause: err });
      }
      throw new TransportError('NETWORK_ERROR', '媒体下载失败，无法连接后端服务', {
        cause: err,
      });
    }

    const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
    if (!response.ok) {
      cleanup();
      const errText = await response.text().catch(() => '');
      const apiErr = parseApiErrorFromText(response.status, contentType, errText);
      if (response.status === 401) {
        this.onAuthInvalid?.(apiErr.message);
      }
      throw apiErr;
    }

    const writer = await createAtomicFileWriter(destFileUri);
    try {
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value && value.byteLength > 0) {
            await writer.append(value);
          }
        }
      } else {
        const ab = await response.arrayBuffer();
        await writer.append(new Uint8Array(ab));
      }
      const sizeBytes = await writer.commit();
      cleanup();
      return { mimeType: contentType, sizeBytes };
    } catch (err) {
      cleanup();
      await writer.abort();
      if (options.signal?.aborted) {
        throw new TransportError('ABORTED', '媒体下载已取消', { cause: err });
      }
      throw new TransportError('NETWORK_ERROR', '保存媒体文件失败', { cause: err });
    }
  }

  public async uploadMultipart<T>(
    path: string,
    options: TransportUploadOptions,
  ): Promise<T> {
    const url = this.resolveHttpUrl(path);
    const method = options.method ?? 'POST';
    const timeoutMs = resolveRequestTimeoutMs(path, options.timeoutMs ?? 180_000, method);

    // React Native 环境使用 XMLHttpRequest 支持真实上传字节进度回调与本地 URI 零拷贝上传
    if (isReactNativeRuntime() && typeof XMLHttpRequest !== 'undefined') {
      return this.uploadMultipartWithXhr<T>(url, method, options, timeoutMs);
    }

    // Node / Vitest 环境使用标准 fetch + FormData + Blob
    const form = new FormData();
    if (options.fields) {
      for (const [k, v] of Object.entries(options.fields)) {
        form.append(k, v);
      }
    }

    let totalBytes = 0;
    for (const part of options.files) {
      let bytes: Uint8Array;
      if (part.bytes) {
        bytes = part.bytes;
      } else if (part.fileUri) {
        bytes = await readFileAllBytes(part.fileUri);
      } else {
        throw new TransportError('PROTOCOL_ERROR', `上传文件 ${part.fileName} 缺少有效数据源`);
      }
      totalBytes += bytes.byteLength;
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy.buffer], {
        type: part.mimeType || 'application/octet-stream',
      });
      form.append(part.fieldName, blob, part.fileName);
    }

    options.onProgress?.(0, totalBytes);

    const headers: Record<string, string> = {};
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }

    const { signal, cleanup, wasTimedOut } = this.createTimeoutAbortSignal(
      timeoutMs,
      options.signal,
    );

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: form,
        signal,
      });
    } catch (err) {
      cleanup();
      if (wasTimedOut()) {
        throw new TransportError('TIMEOUT', '文件上传超时', { cause: err });
      }
      if (options.signal?.aborted) {
        throw new TransportError('ABORTED', '文件上传已取消', { cause: err });
      }
      throw new TransportError('NETWORK_ERROR', '文件上传失败，无法连接后端服务', {
        cause: err,
      });
    }

    cleanup();
    options.onProgress?.(totalBytes, totalBytes);

    const contentType = response.headers.get('content-type') ?? '';
    const rawText = await response.text().catch(() => '');
    if (!response.ok) {
      const apiErr = parseApiErrorFromText(response.status, contentType, rawText);
      if (response.status === 401) {
        this.onAuthInvalid?.(apiErr.message);
      }
      throw apiErr;
    }

    if (!rawText) {
      return undefined as T;
    }
    try {
      return JSON.parse(rawText) as T;
    } catch {
      return rawText as unknown as T;
    }
  }

  private async uploadMultipartWithXhr<T>(
    url: string,
    method: 'POST' | 'PATCH',
    options: TransportUploadOptions,
    timeoutMs: number,
  ): Promise<T> {
    const tempFiles: string[] = [];
    const form = new FormData();
    if (options.fields) {
      for (const [k, v] of Object.entries(options.fields)) {
        form.append(k, v);
      }
    }

    try {
      for (const part of options.files) {
        let uri = part.fileUri;
        if (!uri && part.bytes) {
          uri = await writeTempBytesFile(
            part.bytes,
            extractExtensionFromName(part.fileName),
          );
          tempFiles.push(uri);
        }
        if (!uri) {
          throw new TransportError(
            'PROTOCOL_ERROR',
            `上传文件 ${part.fileName} 缺少文件路径或字节数据`,
          );
        }
        // React Native 原生 FormData 支持 { uri, name, type } 结构直接读取本地文件
        form.append(part.fieldName, {
          uri,
          name: part.fileName,
          type: part.mimeType || 'application/octet-stream',
        } as unknown as Blob);
      }

      let estimatedTotalBytes = 0;
      for (const part of options.files) {
        if (typeof part.sizeBytes === 'number' && part.sizeBytes > 0) {
          estimatedTotalBytes += part.sizeBytes;
        } else if (part.bytes) {
          estimatedTotalBytes += part.bytes.byteLength;
        }
      }

      return await new Promise<T>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, url, true);
        xhr.timeout = timeoutMs;
        if (this.authToken) {
          xhr.setRequestHeader('Authorization', `Bearer ${this.authToken}`);
        }

        const onAbort = () => {
          xhr.abort();
        };
        if (options.signal) {
          if (options.signal.aborted) {
            reject(new TransportError('ABORTED', '文件上传已取消'));
            return;
          }
          options.signal.addEventListener('abort', onAbort, { once: true });
        }

        const detachAbort = () => {
          options.signal?.removeEventListener('abort', onAbort);
        };

        if (xhr.upload && options.onProgress) {
          xhr.upload.onprogress = (ev) => {
            if (ev.lengthComputable && ev.total > 0) {
              options.onProgress?.(ev.loaded, ev.total);
            } else if (estimatedTotalBytes > 0) {
              options.onProgress?.(
                Math.min(ev.loaded, estimatedTotalBytes),
                estimatedTotalBytes,
              );
            } else {
              // 无法获取总大小时不再虚报 100%，传入 total = 0 供 UI 展示不确定进度
              options.onProgress?.(ev.loaded, 0);
            }
          };
        }

        xhr.onload = () => {
          detachAbort();
          const status = xhr.status;
          const contentType = xhr.getResponseHeader('content-type') ?? '';
          const text = typeof xhr.responseText === 'string' ? xhr.responseText : '';
          if (status < 200 || status >= 300) {
            const apiErr = parseApiErrorFromText(status, contentType, text);
            if (status === 401) {
              this.onAuthInvalid?.(apiErr.message);
            }
            reject(apiErr);
            return;
          }
          if (!text) {
            resolve(undefined as T);
            return;
          }
          try {
            resolve(JSON.parse(text) as T);
          } catch {
            resolve(text as unknown as T);
          }
        };

        xhr.onerror = () => {
          detachAbort();
          reject(
            new TransportError('NETWORK_ERROR', '文件上传失败，网络连接异常'),
          );
        };

        xhr.ontimeout = () => {
          detachAbort();
          reject(new TransportError('TIMEOUT', '文件上传超时，请稍后重试'));
        };

        xhr.onabort = () => {
          detachAbort();
          reject(new TransportError('ABORTED', '文件上传已取消'));
        };

        xhr.send(form as unknown as Document);
      });
    } finally {
      for (const tempUri of tempFiles) {
        await deletePathIfExists(tempUri);
      }
    }
  }

  // ===========================================================================
  // 直连 WebSocket 通道管理
  // ===========================================================================

  private resolveHttpUrl(path: string): string {
    const clean = path.startsWith('/') ? path : `/${path}`;
    return `${this.baseUrl}${clean}`;
  }

  private buildWsUrl(): string {
    const wsBase = this.baseUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    const base = `${wsBase}/ws`;
    if (this.authToken) {
      return `${base}?token=${encodeURIComponent(this.authToken)}`;
    }
    return base;
  }

  private openSocket(): void {
    const isReconnect = this.hasConnectedOnce;
    this.setStatus(isReconnect ? 'reconnecting' : 'connecting');

    let ws: WebSocketLike;
    try {
      ws = new this.wsCtor(this.buildWsUrl());
    } catch (err) {
      this.rejectPendingConnects(
        new TransportError('NETWORK_ERROR', '创建直连 WebSocket 失败', {
          cause: err,
        }),
      );
      this.scheduleReconnect();
      return;
    }

    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws) {
        return;
      }
      const wasReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.reconnectAttempt = 0;
      this.consecutiveAbnormalCloses = 0;
      this.lastPongAt = Date.now();
      this.setStatus('connected');
      this.startHeartbeat();
      this.resolvePendingConnects();

      if (this.activeCardId) {
        this.sendRaw({ type: 'presence', card_id: this.activeCardId });
      }

      for (const listener of this.openListeners) {
        try {
          listener({ isReconnect: wasReconnect });
        } catch {
          // 隔离订阅者异常
        }
      }
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws || typeof event.data !== 'string') {
        return;
      }
      let frame: WsServerFrame;
      try {
        frame = JSON.parse(event.data) as WsServerFrame;
      } catch {
        return;
      }

      if (frame.kind === 'control' && frame.event_type === 'pong') {
        this.lastPongAt = Date.now();
      }

      for (const listener of this.frameListeners) {
        try {
          listener(frame);
        } catch {
          // 隔离订阅者异常
        }
      }
    };

    ws.onerror = () => {
      // 交由 onclose 统一诊断与退避重连
    };

    ws.onclose = (event) => {
      if (this.socket !== ws) {
        return;
      }
      this.socket = null;
      this.stopHeartbeat();
      const code = typeof event?.code === 'number' ? event.code : 1006;

      if (code === 1008) {
        this.shouldStayConnected = false;
        this.consecutiveAbnormalCloses = 0;
        this.setStatus('disconnected');
        const authErr = new TransportError(
          'AUTH_INVALID',
          '访问令牌无效或缺失 (401/1008)',
          { closeCode: 1008 },
        );
        this.rejectPendingConnects(authErr);
        this.onAuthInvalid?.(authErr.message);
        return;
      }

      if (!this.shouldStayConnected) {
        this.setStatus('disconnected');
        this.rejectPendingConnects(
          new TransportError('DISCONNECTED', '直连通道已断开', { closeCode: code }),
        );
        return;
      }

      this.rejectPendingConnects(
        new TransportError('NETWORK_ERROR', `直连 WebSocket 断开 (${code})`, {
          closeCode: code,
        }),
      );

      if (code === 1006) {
        this.consecutiveAbnormalCloses += 1;
        if (
          this.consecutiveAbnormalCloses >= 2 &&
          this.consecutiveAbnormalCloses % 2 === 0
        ) {
          void this.probeAuthOnAbnormalClose();
        }
      } else {
        this.consecutiveAbnormalCloses = 0;
      }

      this.scheduleReconnect();
    };
  }

  private async probeAuthOnAbnormalClose(): Promise<void> {
    if (this.authProbeInFlight || !this.shouldStayConnected) {
      return;
    }
    this.authProbeInFlight = true;
    try {
      await this.requestJson('/api/v1/cards', { method: 'GET', timeoutMs: 8000 });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && this.shouldStayConnected) {
        this.shouldStayConnected = false;
        this.consecutiveAbnormalCloses = 0;
        this.clearReconnectTimer();
        this.stopHeartbeat();
        this.setStatus('disconnected');
        this.onAuthInvalid?.('访问令牌无效或缺失 (401/1008)');
      }
    } finally {
      this.authProbeInFlight = false;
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
      if (!this.socket || this.socket.readyState !== WS_OPEN) {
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
      this.sendRaw({ type: 'ping' });
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (this.socket && this.socket.readyState === WS_OPEN) {
      try {
        this.socket.send(JSON.stringify(payload));
      } catch {
        // 交由 onclose 恢复
      }
    }
  }

  private detachSocket(ws: WebSocketLike): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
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

  private resolvePendingConnects(): void {
    if (this.connectResolvers.length === 0) {
      return;
    }
    const list = this.connectResolvers.splice(0);
    for (const item of list) {
      item.resolve();
    }
  }

  private rejectPendingConnects(err: Error): void {
    if (this.connectResolvers.length === 0) {
      return;
    }
    const list = this.connectResolvers.splice(0);
    for (const item of list) {
      item.reject(err);
    }
  }

  private createTimeoutAbortSignal(
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): {
    signal: AbortSignal;
    cleanup: () => void;
    wasTimedOut: () => boolean;
  } {
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => {
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onExternalAbort);
      },
      wasTimedOut: () => timedOut,
    };
  }
}
