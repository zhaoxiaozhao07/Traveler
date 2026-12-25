/**
 * Traveler 移动端统一传输层类型契约与通用错误/超时工具。
 * 所有业务层（API Endpoints、Stores、Hooks、UI）仅依赖此契约，与 Direct/Relay 具体引擎解耦。
 */

import type { WsConnectionStatus, WsServerFrame } from '@/api/types';

export type ConnectionMode = 'direct' | 'relay';

export type MinimumSecurityMode = 'protected' | 'legacy';

/**
 * 单个后端主机连接档案（非敏感元信息，持久化于 MMKV/kvStorage）。
 * 敏感凭据（authToken / relayAuthSecret）按 profile.id 独立存放于 SecureStore。
 */
export interface HostProfile {
  /** 本地 UUID */
  id: string;
  /** 显示名称（如“家用主机 (局域网)”或“家用主机 (中转)”） */
  name: string;
  /** 通信模式：直连或端到端加密中转 */
  mode: ConnectionMode;
  /** Direct 模式专用：后端 HTTP(S) 根地址 */
  directBaseUrl?: string;
  /** Relay 模式专用：中转节点 WS(S) 地址 */
  relayEndpoint?: string;
  /** Relay 模式专用：后端在 Relay 注册的唯一 serverId */
  relayServerId?: string;
  /** Relay 模式专用：后端 32 字节 X25519 静态公钥（标准 Base64） */
  daemonPublicKeyB64?: string;
  /** Relay 模式专用：最低安全等级，默认固定为 protected (Noise_NK) */
  minimumSecurity?: MinimumSecurityMode;
  /** 是否配置了私有 Relay 节点接入密钥（对应配对 URI 的 rsec） */
  hasRelayAuthSecret?: boolean;
  /** 是否已保存业务访问令牌（RP_AUTH_TOKEN） */
  hasAuthToken: boolean;
  /** 最近一次成功建连的 Unix 毫秒时间戳 */
  lastConnectedAt?: number;
}

/**
 * 与单个 HostProfile 绑定的敏感凭据集合（仅存于 SecureStore / 内存测试态）。
 */
export interface HostProfileSecrets {
  authToken?: string;
  relayAuthSecret?: string;
}

/**
 * 统一跨平台表单文件分片描述：
 * - Android 移动端支持传本地 file:// / content:// URI（流式分块读取，不占大内存）；
 * - 内存解压（如 fflate 解压 .zip 技能包）与单元测试可直接传 bytes: Uint8Array。
 */
export interface MultipartFilePart {
  fieldName: string;
  fileUri?: string;
  bytes?: Uint8Array;
  fileName: string;
  mimeType: string;
  sizeBytes?: number;
}

export interface TransportRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface TransportDownloadOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface TransportDownloadResult {
  mimeType: string;
  sizeBytes: number;
}

export interface TransportUploadOptions {
  method?: 'POST' | 'PATCH';
  fields?: Record<string, string>;
  files: MultipartFilePart[];
  onProgress?: (sentBytes: number, totalBytes: number) => void;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * 双模式统一传输客户端接口（DirectTransportClient 与 RelayTransportClient 均严格实现）。
 */
export interface TransportClient {
  readonly mode: ConnectionMode;
  connect(): Promise<void>;
  disconnect(): void;
  reconnectNow(): void;
  getStatus(): WsConnectionStatus;

  /** 调整心跳间隔（如后台保活模式下放宽至 45s，回前台恢复 25s） */
  setHeartbeatIntervalMs?(intervalMs: number): void;
  /** 立即发起一次应用层心跳探活 */
  pingNow?(): void;

  /** 标准 JSON / 文本 REST API 调用 */
  requestJson<T>(path: string, options?: TransportRequestOptions): Promise<T>;

  /** 二进制资源流式下载落盘 */
  downloadToFile(
    path: string,
    destFileUri: string,
    options?: TransportDownloadOptions,
  ): Promise<TransportDownloadResult>;

  /** 表单文件流式分块上传 */
  uploadMultipart<T>(
    path: string,
    options: TransportUploadOptions,
  ): Promise<T>;

  /** 上报当前正在查看的角色卡 ID（传 null 或空串表示离开前台对话） */
  sendPresence(cardId: string | null): void;
  subscribeStatus(cb: (status: WsConnectionStatus) => void): () => void;
  subscribeFrame(cb: (frame: WsServerFrame) => void): () => void;
  subscribeAuthenticatedOpen(
    cb: (info: { isReconnect: boolean }) => void,
  ): () => void;
}

/**
 * 传输层诊断错误码，用于连接测试与 UI 中文排障提示。
 */
export type TransportErrorCode =
  | 'NOT_CONFIGURED'
  | 'DISCONNECTED'
  | 'NETWORK_ERROR'
  | 'RELAY_UNREACHABLE'
  | 'RELAY_SECRET_INVALID'
  | 'DAEMON_OFFLINE'
  | 'RELAY_BUSY'
  | 'HANDSHAKE_FAILED'
  | 'RECORD_FAILURE'
  | 'AUTH_INVALID'
  | 'MESSAGE_TOO_BIG'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'PROTOCOL_ERROR';

/**
 * 底层传输通道异常（连接失败、握手失败、断链、超时、中断等）。
 */
export class TransportError extends Error {
  public readonly code: TransportErrorCode;
  public readonly closeCode?: number;
  public readonly status?: number;
  public readonly causeDetail?: unknown;

  constructor(
    code: TransportErrorCode,
    message: string,
    options?: {
      closeCode?: number;
      status?: number;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
    this.closeCode = options?.closeCode;
    this.status = options?.status;
    this.causeDetail = options?.cause;
  }
}

/**
 * 统一 API 业务异常对象，与 Traveler-web 的 ApiError 100% 对齐。
 */
export class ApiError extends Error {
  public readonly status: number;
  public readonly detail?: unknown;

  constructor(status: number, message: string, detail?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}

/**
 * 连接测试结果（用于连接向导“测试连接并保存”与主机管理面板）。
 */
export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  cardCount?: number;
  errorCode?: TransportErrorCode | 'API_ERROR';
  errorMessage?: string;
  detail?: unknown;
}

/**
 * 可注入的 WebSocket 兼容构造器接口（支持 Hermes 原生 WebSocket 与 Node ws 测试替身）。
 */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

/**
 * 计算后端实例的隔离身份键（server_identity_key）：
 * - Direct 模式取规范化后的 directBaseUrl（小写协议与主机，去除末尾斜杠）；
 * - Relay 模式取规范化后的 relayServerId。
 * 用于隔离 MMKV 同步游标、同步纪元与本地媒体磁盘缓存目录。
 */
export function getServerIdentityKey(
  profile: Pick<HostProfile, 'mode' | 'directBaseUrl' | 'relayServerId'> | null | undefined,
): string {
  if (!profile) {
    return 'unconfigured';
  }
  if (profile.mode === 'relay') {
    const sid = (profile.relayServerId || '').trim();
    return sid ? `relay:${sid}` : 'relay:unknown';
  }
  const rawUrl = (profile.directBaseUrl || '').trim().replace(/\/+$/, '');
  if (!rawUrl) {
    return 'direct:unknown';
  }
  try {
    const parsed = new URL(rawUrl);
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    return `direct:${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normalizedPath}`;
  } catch {
    return `direct:${rawUrl.toLowerCase()}`;
  }
}

/**
 * 构造 URL 查询字符串（忽略 undefined / null / 空串）。
 */
export function buildQueryString(
  params?: Record<string, string | number | boolean | null | undefined>,
): string {
  if (!params) {
    return '';
  }
  const entries: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      entries.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
  }
  return entries.length > 0 ? `?${entries.join('&')}` : '';
}

/**
 * 将 path 与 query 合并为规范相对路径。
 */
export function appendQueryToPath(
  path: string,
  query?: Record<string, string | number | boolean | null | undefined>,
): string {
  const qs = buildQueryString(query);
  if (!qs) {
    return path;
  }
  if (path.includes('?')) {
    return `${path}&${qs.slice(1)}`;
  }
  return `${path}${qs}`;
}

/**
 * 按 UTF-8 字节长度安全截断字符串（用于 WebSocket Close Reason 严守 RFC 6455 123 字节上限，避免中文截断越界抛 RangeError）。
 */
export function truncateUtf8Bytes(input: string, maxBytes = 120): string {
  if (!input || maxBytes <= 0) {
    return '';
  }
  const encoder = new TextEncoder();
  const fullBytes = encoder.encode(input);
  if (fullBytes.byteLength <= maxBytes) {
    return input;
  }
  // 逐字符按码点累加 UTF-8 字节数，绝不截断代理对或多字节 UTF-8 序列
  let result = '';
  let usedBytes = 0;
  for (const ch of input) {
    const chBytes = encoder.encode(ch).byteLength;
    if (usedBytes + chBytes > maxBytes) {
      break;
    }
    result += ch;
    usedBytes += chBytes;
  }
  return result;
}

/** 默认普通 REST 请求超时时间（120 秒） */
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/** 长耗时接口（模型探测/拉取、回退、提交落盘、技能导入等）超时时间（300 秒） */
export const LONG_REQUEST_TIMEOUT_MS = 300_000;
/** 多轮 Agent 自主工具循环与同步执行接口（构建师对话、主对话发送/重生成、做梦、压缩、同步心跳与任务立即重试）超时时间（1200 秒） */
export const AGENT_LOOP_TIMEOUT_MS = 1_200_000;

const AGENT_LOOP_WRITE_PATTERNS = [
  '/architect/session/chat',
  '/turns',
  '/dream',
  '/compact',
  '/heartbeat/trigger',
  '/retry',
];

const LONG_PATH_PATTERNS = [
  '/architect',
  '/probe-json',
  '/fetch-models',
  '/rewind',
  '/skills/import',
];

/**
 * 按路径与 HTTP 方法自动选择合理请求超时时间：
 * - GET 读接口（如 GET /api/v1/cards/{id}/turns 拉历史列表）绝不误用 600s Agent 超时；
 * - POST 同步执行任务（含 /turns 发送/重生成、/heartbeat/trigger、/jobs/{id}/retry?run_now=true、/dream、/compact、/architect/session/chat）启用 600s 超时。
 */
export function resolveRequestTimeoutMs(
  path: string,
  explicitTimeoutMs?: number,
  method?: string,
): number {
  if (typeof explicitTimeoutMs === 'number' && explicitTimeoutMs > 0) {
    return explicitTimeoutMs;
  }
  const cleanPath = path.split('?', 1)[0] ?? path;
  const upperMethod = (method || 'POST').toUpperCase();
  const isReadMethod = upperMethod === 'GET' || upperMethod === 'HEAD';

  if (!isReadMethod) {
    for (const pattern of AGENT_LOOP_WRITE_PATTERNS) {
      if (cleanPath.includes(pattern) && !cleanPath.endsWith('/abort')) {
        return AGENT_LOOP_TIMEOUT_MS;
      }
    }
  }
  for (const pattern of LONG_PATH_PATTERNS) {
    if (cleanPath.includes(pattern)) {
      return LONG_REQUEST_TIMEOUT_MS;
    }
  }
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

interface ValidationErrorItem {
  loc?: Array<string | number>;
  msg?: string;
}

export function getDefaultHttpStatusMessage(status: number): string {
  switch (status) {
    case 400:
      return '请求参数不合法，请检查输入内容';
    case 401:
      return '访问令牌无效或缺失，请检查并重新填写访问 Token';
    case 403:
      return '无权执行该操作或访问受限路径';
    case 404:
      return '请求的资源不存在';
    case 409:
      return '当前操作与资源状态冲突，请检查后重试';
    case 413:
      return '上传文件体积超出服务端允许上限';
    case 422:
      return '表单数据格式校验失败，请检查必填项';
    case 429:
      return '请求并发过高，请稍后重试';
    case 500:
      return '后端服务内部错误，请查看服务端日志';
    case 502:
    case 503:
    case 504:
      return 'Traveler 后端服务暂不可用或尚未就绪';
    default:
      return `请求失败（状态码 ${status}）`;
  }
}

/**
 * 统一解析 HTTP 错误响应体为 ApiError（兼容 FastAPI 字符串 detail、对象 detail.message 与 422 校验数组）。
 */
export function parseApiErrorFromText(
  status: number,
  contentType: string,
  rawText: string,
): ApiError {
  let detail: unknown;
  let message = getDefaultHttpStatusMessage(status);
  const trimmed = rawText.trim();

  if (trimmed) {
    const looksJson =
      contentType.toLowerCase().includes('application/json') ||
      trimmed.startsWith('{') ||
      trimmed.startsWith('[');
    if (looksJson) {
      try {
        const parsed = JSON.parse(trimmed) as {
          detail?: unknown;
          message?: unknown;
        };
        detail = parsed.detail ?? parsed;
        if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
          message = parsed.detail.trim();
        } else if (
          typeof parsed.detail === 'object' &&
          parsed.detail !== null &&
          !Array.isArray(parsed.detail) &&
          typeof (parsed.detail as Record<string, unknown>).message === 'string' &&
          String((parsed.detail as Record<string, unknown>).message).trim()
        ) {
          message = String((parsed.detail as Record<string, unknown>).message).trim();
        } else if (Array.isArray(parsed.detail)) {
          const lines = (parsed.detail as ValidationErrorItem[])
            .map((item) => {
              const field = Array.isArray(item.loc)
                ? item.loc.filter((part) => part !== 'body').join('.')
                : '';
              const msg = item.msg ?? '参数错误';
              return field ? `${field}: ${msg}` : msg;
            })
            .filter(Boolean);
          if (lines.length > 0) {
            message = lines.join('；');
          }
        } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
          message = parsed.message.trim();
        }
      } catch {
        if (trimmed.length <= 300) {
          message = trimmed;
          detail = trimmed;
        }
      }
    } else if (trimmed.length <= 300) {
      message = trimmed;
      detail = trimmed;
    }
  }

  return new ApiError(status, message, detail);
}
