import { useAuthStore } from '@/stores/useAuthStore';

/**
 * 统一 API 异常对象，封装 HTTP 状态码与清晰中文错误信息。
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

interface ValidationErrorItem {
  loc?: Array<string | number>;
  msg?: string;
}

function getDefaultStatusMessage(status: number): string {
  switch (status) {
    case 400:
      return '请求参数不合法，请检查输入内容';
    case 401:
      return '访问令牌无效或缺失，请重新输入访问 Token';
    case 403:
      return '无权执行该操作或访问受限路径';
    case 404:
      return '请求的资源不存在';
    case 409:
      return '当前操作与资源状态冲突，请稍后重试';
    case 422:
      return '表单数据格式校验失败，请检查必填项';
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
 * 从响应体中提取可读中文错误消息（兼容 FastAPI detail 字符串与校验数组）。
 */
async function parseErrorResponse(response: Response): Promise<ApiError> {
  const { status } = response;
  let detail: unknown;
  let message = getDefaultStatusMessage(status);

  const contentType = response.headers.get('content-type') ?? '';
  try {
    if (contentType.includes('application/json')) {
      const json = (await response.json()) as { detail?: unknown; message?: unknown };
      detail = json.detail ?? json;
      if (typeof json.detail === 'string' && json.detail.trim()) {
        message = json.detail.trim();
      } else if (
        typeof json.detail === 'object' &&
        json.detail !== null &&
        !Array.isArray(json.detail) &&
        typeof (json.detail as Record<string, unknown>).message === 'string' &&
        String((json.detail as Record<string, unknown>).message).trim()
      ) {
        message = String((json.detail as Record<string, unknown>).message).trim();
      } else if (Array.isArray(json.detail)) {
        const lines = (json.detail as ValidationErrorItem[])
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
      } else if (typeof json.message === 'string' && json.message.trim()) {
        message = json.message.trim();
      }
    } else {
      const text = (await response.text()).trim();
      if (text && text.length <= 300) {
        message = text;
        detail = text;
      }
    }
  } catch {
    // 响应体不可解析时保留默认状态码文案
  }

  return new ApiError(status, message, detail);
}

export interface ApiRequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  /** 可选自定义 Token，用于 AuthGate 校验新令牌时不覆盖全局态 */
  overrideToken?: string;
  /** 为 true 时，401 不触发全局 markUnauthorized 切换 */
  skipAuthRedirect?: boolean;
}

function buildHeaders(
  initHeaders: HeadersInit | undefined,
  isFormData: boolean,
  hasBody: boolean,
  overrideToken?: string,
): Headers {
  const headers = new Headers(initHeaders);
  const token = overrideToken !== undefined ? overrideToken : useAuthStore.getState().token;
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (!isFormData && hasBody && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return headers;
}

/**
 * 同源直连 Fetch JSON 封装：自动注入 Bearer Token，统一处理 401 与错误解析。
 */
export async function apiRequest<T>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<T> {
  const { body, headers: initHeaders, overrideToken, skipAuthRedirect, ...rest } = options;
  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
  const hasBody = body !== undefined && body !== null;
  const effectiveToken =
    overrideToken !== undefined ? overrideToken : useAuthStore.getState().token;
  const headers = buildHeaders(initHeaders, isFormData, hasBody, effectiveToken);

  let serializedBody: BodyInit | undefined;
  if (hasBody) {
    if (isFormData || typeof body === 'string' || body instanceof Blob) {
      serializedBody = body as BodyInit;
    } else {
      serializedBody = JSON.stringify(body);
    }
  }

  let response: Response;
  try {
    response = await fetch(path, {
      ...rest,
      headers,
      body: serializedBody,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError(0, '网络连接失败，请确认 Traveler 后端服务正在运行', err);
  }

  if (response.status === 401) {
    if (!skipAuthRedirect) {
      useAuthStore.getState().markUnauthorized();
    }
    throw await parseErrorResponse(response);
  }

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  if (!skipAuthRedirect) {
    useAuthStore.getState().markAuthorized(effectiveToken);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    return (await response.json()) as T;
  }

  return (await response.text()) as unknown as T;
}

/**
 * 同源直连 Fetch Blob 封装（供带鉴权图片加载与附件下载使用）。
 */
export async function apiFetchBlob(
  path: string,
  options: Pick<ApiRequestOptions, 'signal' | 'overrideToken' | 'skipAuthRedirect'> = {},
): Promise<Blob> {
  const headers = buildHeaders(undefined, false, false, options.overrideToken);

  let response: Response;
  try {
    response = await fetch(path, {
      method: 'GET',
      headers,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError(0, '媒体资源拉取失败，请检查网络连接', err);
  }

  if (response.status === 401) {
    if (!options.skipAuthRedirect) {
      useAuthStore.getState().markUnauthorized();
    }
    throw await parseErrorResponse(response);
  }

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  return await response.blob();
}

/**
 * 校验访问 Token 是否有效（通过探测受保护的 /api/v1/cards 接口）。
 */
export async function verifyAuthToken(token: string): Promise<boolean> {
  try {
    await apiRequest('/api/v1/cards', {
      method: 'GET',
      overrideToken: token.trim(),
      skipAuthRedirect: true,
    });
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      return false;
    }
    throw err;
  }
}

/**
 * 将对象构造为 URL 查询字符串，自动忽略 undefined / null / 空字符串。
 */
export function buildQueryString(
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}
