/**
 * Traveler 移动端一键配对链接（traveler://pair?...）解析、序列化与表单校验器。
 * 100% 对齐 Traveler-backend/app/transport/rest_api.py 的 /api/v1/relay/pairing-offer 协议。
 */

import { validateX25519PublicKeyB64 } from '@/transport/crypto/noiseNk';
import type {
  ConnectionMode,
  HostProfile,
  HostProfileSecrets,
  MinimumSecurityMode,
} from '@/transport/types';

function getUtf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export interface ParsedPairingUri {
  version: string;
  mode: ConnectionMode;
  name: string;
  directBaseUrl?: string;
  relayEndpoint?: string;
  relayServerId?: string;
  daemonPublicKeyB64?: string;
  minimumSecurity: MinimumSecurityMode;
  relayAuthSecret?: string;
  authToken?: string;
}

export interface HostProfileDraftInput {
  name?: string;
  mode: ConnectionMode;
  directBaseUrl?: string;
  relayEndpoint?: string;
  relayServerId?: string;
  daemonPublicKeyB64?: string;
  minimumSecurity?: MinimumSecurityMode;
  relayAuthSecret?: string;
  authToken?: string;
}

export interface PairingValidationResult {
  valid: boolean;
  errors: Record<string, string>;
  normalized?: {
    name: string;
    mode: ConnectionMode;
    directBaseUrl?: string;
    relayEndpoint?: string;
    relayServerId?: string;
    daemonPublicKeyB64?: string;
    minimumSecurity: MinimumSecurityMode;
  };
}

/**
 * 校验并规范化直连后端 HTTP(S) 基础地址。
 */
export function normalizeDirectBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('请输入后端服务地址（如 http://192.168.1.100:8000）');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('直连服务地址格式无效，请以 http:// 或 https:// 开头');
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') {
    throw new Error('直连服务地址必须以 http:// 或 https:// 开头');
  }
  if (!parsed.host) {
    throw new Error('直连服务地址缺少主机名或端口');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${proto}//${parsed.host}${cleanPath}`;
}

/**
 * 校验并规范化 Relay 中转服务 WS(S) 地址（自动兼容传入 http/https 或末尾 /ws）。
 */
export function normalizeRelayEndpoint(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('请输入 Relay 服务地址（如 wss://relay.example.com）');
  }
  if (/^https:\/\//i.test(trimmed)) {
    trimmed = `wss://${trimmed.slice('https://'.length)}`;
  } else if (/^http:\/\//i.test(trimmed)) {
    trimmed = `ws://${trimmed.slice('http://'.length)}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Relay 地址格式无效，请以 wss:// 或 ws:// 开头');
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'ws:' && proto !== 'wss:') {
    throw new Error('Relay 服务地址必须以 wss:// 或 ws:// 开头');
  }
  if (!parsed.host) {
    throw new Error('Relay 服务地址缺少主机名或端口');
  }

  let cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath === '/ws') {
    cleanPath = '';
  }
  return `${proto}//${parsed.host}${cleanPath}`;
}

/**
 * 将 Query 参数字符串按 application/x-www-form-urlencoded 规则解析为键值字典（兼容 '+' 表示空格）。
 */
function parseQueryParams(queryStr: string): Map<string, string> {
  const result = new Map<string, string>();
  const cleaned = queryStr.startsWith('?') ? queryStr.slice(1) : queryStr;
  if (!cleaned) {
    return result;
  }
  for (const part of cleaned.split('&')) {
    if (!part) {
      continue;
    }
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : '';
    try {
      const key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      const val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
      result.set(key, val);
    } catch {
      throw new Error('配对链接包含损坏的 URL 编码参数');
    }
  }
  return result;
}

/**
 * 解析标准 Traveler 一键配对链接（traveler://pair?...）。
 */
export function parsePairingUri(rawUri: string): ParsedPairingUri {
  if (typeof rawUri !== 'string' || !rawUri.trim()) {
    throw new Error('配对链接不能为空');
  }

  const trimmed = rawUri.trim();
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith('traveler://pair')) {
    throw new Error('不支持的配对链接格式，必须以 traveler://pair 开头');
  }

  const qIdx = trimmed.indexOf('?');
  if (qIdx < 0) {
    throw new Error('配对链接缺少查询参数');
  }

  const prefix = trimmed.slice(0, qIdx).replace(/\/+$/, '').toLowerCase();
  if (prefix !== 'traveler://pair') {
    throw new Error('不支持的配对路径，仅支持 traveler://pair');
  }

  const params = parseQueryParams(trimmed.slice(qIdx + 1));
  const version = (params.get('v') ?? '1').trim();
  if (version !== '1') {
    throw new Error(`不支持的配对链接版本：v=${version}`);
  }

  const modeRaw = (params.get('mode') ?? '').trim().toLowerCase();
  if (modeRaw !== 'direct' && modeRaw !== 'relay') {
    throw new Error('配对链接缺少合法的 mode 参数（仅支持 direct 或 relay）');
  }

  const name = (params.get('name') ?? '').trim() || 'Traveler 主机';
  const tokenRaw = params.get('token')?.trim();
  const authToken = tokenRaw ? tokenRaw : undefined;

  if (modeRaw === 'direct') {
    const rawUrl = params.get('url') ?? '';
    const directBaseUrl = normalizeDirectBaseUrl(rawUrl);
    return {
      version,
      mode: 'direct',
      name,
      directBaseUrl,
      minimumSecurity: 'protected',
      authToken,
    };
  }

  const rawRelay = params.get('relay') ?? '';
  const relayEndpoint = normalizeRelayEndpoint(rawRelay);

  const relayServerId = (params.get('sid') ?? '').trim();
  if (!relayServerId) {
    throw new Error('Relay 配对链接缺少必填的 sid (Server ID) 参数');
  }
  if (getUtf8ByteLength(relayServerId) > 256) {
    throw new Error('Server ID 的 UTF-8 字节长度不能超过 256 字节');
  }

  const daemonPublicKeyB64 = (params.get('pk') ?? '').trim();
  if (!daemonPublicKeyB64) {
    throw new Error('Relay 配对链接缺少必填的 pk (后端静态公钥) 参数');
  }
  try {
    validateX25519PublicKeyB64(daemonPublicKeyB64);
  } catch {
    throw new Error('Relay 配对链接中的后端静态公钥 (pk) 不合法或属于低阶弱公钥');
  }

  const secRaw = (params.get('sec') ?? 'protected').trim().toLowerCase();
  if (secRaw !== 'protected' && secRaw !== 'legacy') {
    throw new Error(`不支持的安全模式参数：sec=${secRaw}`);
  }
  // 移动端始终强制使用 Noise_NK 受保护模式，即使外部链接携带 sec=legacy 也绝不降级
  const enforcedSecurity: MinimumSecurityMode = 'protected';

  const rsecRaw = params.get('rsec')?.trim();
  const relayAuthSecret = rsecRaw ? rsecRaw : undefined;

  return {
    version,
    mode: 'relay',
    name,
    relayEndpoint,
    relayServerId,
    daemonPublicKeyB64,
    minimumSecurity: enforcedSecurity,
    relayAuthSecret,
    authToken,
  };
}

/**
 * 将主机档案与可选凭据序列化为标准 traveler://pair?... 配对链接。
 */
export function buildPairingUri(
  input: Pick<
    HostProfile,
    | 'mode'
    | 'name'
    | 'directBaseUrl'
    | 'relayEndpoint'
    | 'relayServerId'
    | 'daemonPublicKeyB64'
    | 'minimumSecurity'
  >,
  secrets?: HostProfileSecrets,
): string {
  const pairs: Array<[string, string]> = [
    ['v', '1'],
    ['mode', input.mode],
    ['name', (input.name || '').trim() || 'Traveler'],
  ];

  if (input.mode === 'direct') {
    const normalizedUrl = normalizeDirectBaseUrl(input.directBaseUrl ?? '');
    pairs.push(['url', normalizedUrl]);
    if (secrets?.authToken?.trim()) {
      pairs.push(['token', secrets.authToken.trim()]);
    }
  } else {
    const normalizedRelay = normalizeRelayEndpoint(input.relayEndpoint ?? '');
    const sid = (input.relayServerId ?? '').trim();
    if (!sid || getUtf8ByteLength(sid) > 256) {
      throw new Error('Server ID 不能为空且 UTF-8 字节长度不得超过 256');
    }
    const pk = (input.daemonPublicKeyB64 ?? '').trim();
    validateX25519PublicKeyB64(pk);
    const sec: MinimumSecurityMode = input.minimumSecurity ?? 'protected';
    pairs.push(['relay', normalizedRelay]);
    pairs.push(['sid', sid]);
    pairs.push(['pk', pk]);
    pairs.push(['sec', sec]);
    if (secrets?.relayAuthSecret?.trim()) {
      pairs.push(['rsec', secrets.relayAuthSecret.trim()]);
    }
    if (secrets?.authToken?.trim()) {
      pairs.push(['token', secrets.authToken.trim()]);
    }
  }

  const qs = pairs
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `traveler://pair?${qs}`;
}

/**
 * 校验连接表单草稿参数（供连接向导与主机编辑弹窗实时给出字段级中文错误提示）。
 */
export function validateHostProfileDraft(
  draft: HostProfileDraftInput,
): PairingValidationResult {
  const errors: Record<string, string> = {};
  const name = (draft.name ?? '').trim() || (draft.mode === 'direct' ? '直连主机' : '中转主机');

  if (draft.mode === 'direct') {
    let directBaseUrl: string | undefined;
    try {
      directBaseUrl = normalizeDirectBaseUrl(draft.directBaseUrl ?? '');
    } catch (err) {
      errors.directBaseUrl =
        err instanceof Error ? err.message : '后端服务地址格式不正确';
    }
    if (Object.keys(errors).length > 0) {
      return { valid: false, errors };
    }
    return {
      valid: true,
      errors: {},
      normalized: {
        name,
        mode: 'direct',
        directBaseUrl,
        minimumSecurity: 'protected',
      },
    };
  }

  let relayEndpoint: string | undefined;
  try {
    relayEndpoint = normalizeRelayEndpoint(draft.relayEndpoint ?? '');
  } catch (err) {
    errors.relayEndpoint =
      err instanceof Error ? err.message : 'Relay 服务地址格式不正确';
  }

  const relayServerId = (draft.relayServerId ?? '').trim();
  if (!relayServerId) {
    errors.relayServerId = '请输入后端 Server ID（例如 srv_...）';
  } else if (getUtf8ByteLength(relayServerId) > 256) {
    errors.relayServerId = 'Server ID 的 UTF-8 字节长度不能超过 256 字节';
  }

  const daemonPublicKeyB64 = (draft.daemonPublicKeyB64 ?? '').trim();
  if (!daemonPublicKeyB64) {
    errors.daemonPublicKeyB64 = '请输入后端 X25519 静态公钥（Base64）';
  } else {
    try {
      validateX25519PublicKeyB64(daemonPublicKeyB64);
    } catch {
      errors.daemonPublicKeyB64 = '后端静态公钥必须是合法的 32 字节标准 Base64 规范 X25519 公钥';
    }
  }

  if (Object.keys(errors).length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: {},
    normalized: {
      name,
      mode: 'relay',
      relayEndpoint,
      relayServerId,
      daemonPublicKeyB64,
      minimumSecurity: draft.minimumSecurity ?? 'protected',
    },
  };
}
