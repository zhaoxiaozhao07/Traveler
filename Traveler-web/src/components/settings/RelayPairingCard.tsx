import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Switch from '@radix-ui/react-switch';
import * as QRCode from 'qrcode';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  LockOpen,
  QrCode,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Wifi,
} from 'lucide-react';
import {
  getRelayPairingOffer,
  getRelayStatus,
  patchRelayConfig,
  queryKeys,
  rotateRelayIdentity,
} from '@/api/endpoints';
import type {
  RelayConnectionStatus,
  RelayPairingMode,
  RelayStatusResponse,
} from '@/api/types';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { copyToClipboard } from '@/lib/clipboard';
import { cn } from '@/lib/utils';
import { useAuthStore } from '@/stores/useAuthStore';

// =============================================================================
// 状态映射与辅助工具函数
// =============================================================================

const RELAY_STATUS_POLL_MS = 5000;
const DIRECT_URL_DEBOUNCE_MS = 300;

interface RelayStatusBadgeMeta {
  label: string;
  dotClass: string;
  badgeClass: string;
}

/**
 * 根据后端 Relay 控制通道状态与在线设备数生成对应的中文状态徽标元数据。
 */
function getRelayStatusMeta(
  status: RelayConnectionStatus,
  activeClients: number,
): RelayStatusBadgeMeta {
  switch (status) {
    case 'connected':
      return {
        label: `中转已就绪 · ${activeClients} 台设备在线`,
        dotClass: 'bg-[var(--success)]',
        badgeClass: 'bg-[var(--success-bg)] text-[var(--success)]',
      };
    case 'connecting':
      return {
        label: '连接中',
        dotClass: 'bg-[var(--accent)] animate-pulse',
        badgeClass: 'bg-[var(--accent-soft)] text-[var(--accent)]',
      };
    case 'reconnecting':
      return {
        label: '重连中',
        dotClass: 'bg-[var(--warning)] animate-pulse',
        badgeClass: 'bg-[var(--warning-bg)] text-[var(--warning)]',
      };
    case 'error':
      return {
        label: '连接异常',
        dotClass: 'bg-[var(--danger)]',
        badgeClass: 'bg-[var(--danger-bg)] text-[var(--danger)]',
      };
    case 'disabled':
    default:
      return {
        label: '未启用',
        dotClass: 'bg-[var(--text-secondary)]/60',
        badgeClass:
          'border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
      };
  }
}

/**
 * 从用户输入的 Relay 地址中识别显式协议前缀，自动映射 TLS 状态。
 */
function detectEndpointProtocol(
  raw: string,
): { hasExplicitProtocol: boolean; useTls: boolean | null } {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('wss://') || trimmed.startsWith('https://')) {
    return { hasExplicitProtocol: true, useTls: true };
  }
  if (trimmed.startsWith('ws://') || trimmed.startsWith('http://')) {
    return { hasExplicitProtocol: true, useTls: false };
  }
  return { hasExplicitProtocol: false, useTls: null };
}

/**
 * 在用户手动切换 TLS/明文时，若地址已带协议前缀则同步替换为 wss:// 或 ws://。
 */
function rewriteEndpointScheme(raw: string, nextUseTls: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return raw;
  }
  const targetScheme = nextUseTls ? 'wss://' : 'ws://';
  if (/^(wss?|https?):\/\//i.test(trimmed)) {
    return trimmed.replace(/^(wss?|https?):\/\//i, targetScheme);
  }
  return raw;
}

/**
 * 生成供展示的规范化 Relay 目标地址预览（裸域名自动补齐 wss:// 或 ws://）。
 */
function formatNormalizedRelayPreview(endpoint: string, useTls: boolean): string {
  const trimmed = endpoint.trim();
  if (!trimmed) {
    return '';
  }
  if (/^wss?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (/^https:\/\//i.test(trimmed)) {
    return trimmed.replace(/^https:\/\//i, 'wss://');
  }
  if (/^http:\/\//i.test(trimmed)) {
    return trimmed.replace(/^http:\/\//i, 'ws://');
  }
  return `${useTls ? 'wss' : 'ws'}://${trimmed}`;
}

/**
 * 将完整的 Base64 X25519 公钥折叠为紧凑易核对的指纹展示形式。
 */
function formatPublicKeyFingerprint(publicKeyB64: string): string {
  const cleaned = publicKeyB64.trim();
  if (!cleaned) {
    return '尚未生成';
  }
  if (cleaned.length <= 24) {
    return cleaned;
  }
  return `${cleaned.slice(0, 12)}...${cleaned.slice(-10)}`;
}

/**
 * 校验局域网直连地址是否为合法的 HTTP/HTTPS 源地址，并识别本机回环地址。
 */
function validateDirectUrl(raw: string): {
  valid: boolean;
  normalized: string;
  isLoopback: boolean;
  error: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      normalized: '',
      isLoopback: false,
      error: '请输入可供移动设备访问的 HTTP/HTTPS 服务地址',
    };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        valid: false,
        normalized: trimmed,
        isLoopback: false,
        error: '直连地址仅支持 http:// 或 https:// 协议',
      };
    }
    if (!parsed.hostname) {
      return {
        valid: false,
        normalized: trimmed,
        isLoopback: false,
        error: '请输入有效的主机名或局域网 IP 地址',
      };
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]';
    const normalized = trimmed.replace(/\/+$/, '');
    return { valid: true, normalized, isLoopback, error: null };
  } catch {
    return {
      valid: false,
      normalized: trimmed,
      isLoopback: false,
      error: '地址格式不正确，例如 http://192.168.1.100:8000',
    };
  }
}

/**
 * 在折叠预览中对配对 URI 内的敏感 token 与 rsec（中转接入密钥）参数进行脱敏显示，避免旁观泄露。
 */
function maskPairingUriToken(uri: string): string {
  return uri.replace(/([?&](?:token|rsec)=)([^&]+)/gi, '$1••••••••');
}

// =============================================================================
// 纯前端本地 SVG 二维码组件（零外部 API 依赖，白底高对比度）
// =============================================================================

interface LocalQrSvgProps {
  value: string;
  quietZone?: number;
}

/**
 * 使用 qrcode 本地计算位矩阵并直接输出原生矢量 SVG，确保亮色/暗色模式下手机相机均可稳定识别。
 */
function LocalQrSvg({ value, quietZone = 2 }: LocalQrSvgProps) {
  const qrModel = useMemo(() => {
    if (!value) {
      return { viewSize: 0, pathData: '', error: null as string | null };
    }
    try {
      const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
      const size = qr.modules.size;
      const parts: string[] = [];

      for (let row = 0; row < size; row += 1) {
        let col = 0;
        while (col < size) {
          if (qr.modules.get(row, col)) {
            const start = col;
            while (col < size && qr.modules.get(row, col)) {
              col += 1;
            }
            const runLength = col - start;
            parts.push(
              `M${start + quietZone} ${row + quietZone}h${runLength}v1h-${runLength}z`,
            );
          } else {
            col += 1;
          }
        }
      }

      return {
        viewSize: size + quietZone * 2,
        pathData: parts.join(''),
        error: null as string | null,
      };
    } catch {
      return {
        viewSize: 0,
        pathData: '',
        error: '配对链接内容过长或无法编码为二维码，请直接复制下方配对链接。',
      };
    }
  }, [value, quietZone]);

  if (qrModel.error) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center p-4 text-center text-xs leading-relaxed text-[#5F6368]">
        <AlertTriangle className="mb-1.5 h-5 w-5 text-[#B45309]" />
        <span>{qrModel.error}</span>
      </div>
    );
  }

  return (
    <svg
      role="img"
      aria-label="移动设备配对二维码"
      viewBox={`0 0 ${qrModel.viewSize} ${qrModel.viewSize}`}
      className="h-full w-full select-none"
      shapeRendering="crispEdges"
    >
      <rect width={qrModel.viewSize} height={qrModel.viewSize} fill="#FFFFFF" />
      <path d={qrModel.pathData} fill="#000000" />
    </svg>
  );
}

// =============================================================================
// 复用与主卡片一致的 Radix Switch 控件
// =============================================================================

function RelayToggleSwitch({
  checked,
  onCheckedChange,
  disabled,
  id,
  ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  ariaLabel?: string;
}) {
  return (
    <Switch.Root
      id={id}
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
      className={cn(
        'relative inline-flex h-5.5 w-10 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--border-subtle)]',
      )}
    >
      <Switch.Thumb
        className={cn(
          'pointer-events-none block h-4 w-4 rounded-full bg-white shadow transition-transform',
          checked ? 'translate-x-5' : 'translate-x-0.5',
        )}
      />
    </Switch.Root>
  );
}

// =============================================================================
// 主组件：远程中转与移动设备配对卡片
// =============================================================================

export interface RelayPairingCardProps {
  /** 中转配置表单存在未保存改动时的状态同步回调 */
  onDirtyChange?: (dirty: boolean) => void;
}

/**
 * 挂载于全局设置「外观与连接」页签内的远程中转运行配置与移动端扫码配对卡片。
 */
export function RelayPairingCard({ onDirtyChange }: RelayPairingCardProps = {}) {
  const queryClient = useQueryClient();
  const authMode = useAuthStore((s) => s.authMode);

  // 表单草稿状态（与后端轮询解耦，防止定时刷新覆盖用户正在编辑的内容）
  const [formInitialized, setFormInitialized] = useState(false);
  const [enabledDraft, setEnabledDraft] = useState(false);
  const [endpointDraft, setEndpointDraft] = useState('');
  const [useTlsDraft, setUseTlsDraft] = useState(true);
  const [requireProtectedDraft, setRequireProtectedDraft] = useState(true);
  const [authSecretDraft, setAuthSecretDraft] = useState('');
  const [clearAuthSecretDraft, setClearAuthSecretDraft] = useState(false);
  const [formDirty, setFormDirty] = useState(false);

  // 身份复制反馈与密钥轮换二次确认弹窗
  const [copiedKey, setCopiedKey] = useState<'serverId' | 'publicKey' | 'uri' | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const [confirmRotateOpen, setConfirmRotateOpen] = useState(false);

  // 移动端配对区交互状态
  const [pairingMode, setPairingMode] = useState<RelayPairingMode>('relay');
  const [includeToken, setIncludeToken] = useState(false);
  const [uriExpanded, setUriExpanded] = useState(false);

  const defaultDirectOrigin =
    typeof window !== 'undefined' ? window.location.origin : '';
  const [directUrlInput, setDirectUrlInput] = useState(defaultDirectOrigin);
  const [debouncedDirectUrl, setDebouncedDirectUrl] = useState(defaultDirectOrigin);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedDirectUrl(directUrlInput);
    }, DIRECT_URL_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [directUrlInput]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const triggerCopiedBadge = (target: 'serverId' | 'publicKey' | 'uri') => {
    setCopiedKey(target);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey(null);
      copyTimerRef.current = null;
    }, 2000);
  };

  // 1. 查询 Relay 实时状态（挂载即刷新，每 5 秒轮询）
  const statusQuery = useQuery({
    queryKey: queryKeys.relayStatus,
    queryFn: getRelayStatus,
    refetchInterval: RELAY_STATUS_POLL_MS,
    refetchOnMount: 'always',
    retry: 1,
  });

  const relayStatus = statusQuery.data;

  // 将后端配置同步到本地草稿（仅在首次加载或无未保存修改时覆盖）
  useEffect(() => {
    if (!relayStatus) {
      return;
    }
    if (!formInitialized || !formDirty) {
      setEnabledDraft(relayStatus.enabled);
      setEndpointDraft(relayStatus.endpoint);
      setUseTlsDraft(relayStatus.use_tls);
      setRequireProtectedDraft(relayStatus.require_protected_mode);
      setAuthSecretDraft('');
      setClearAuthSecretDraft(false);
      setFormInitialized(true);
      setFormDirty(false);
    }
  }, [relayStatus, formInitialized, formDirty]);

  // 对比当前草稿与服务端最新状态，精确判断是否需要保存
  const hasUnsavedChanges = useMemo(() => {
    if (!relayStatus || !formInitialized) {
      return false;
    }
    return (
      enabledDraft !== relayStatus.enabled ||
      endpointDraft.trim() !== relayStatus.endpoint.trim() ||
      useTlsDraft !== relayStatus.use_tls ||
      requireProtectedDraft !== relayStatus.require_protected_mode ||
      authSecretDraft.trim().length > 0 ||
      clearAuthSecretDraft
    );
  }, [
    relayStatus,
    formInitialized,
    enabledDraft,
    endpointDraft,
    useTlsDraft,
    requireProtectedDraft,
    authSecretDraft,
    clearAuthSecretDraft,
  ]);

  // 向外层设置页同步未保存草稿状态，卸载时自动清零
  useEffect(() => {
    onDirtyChange?.(hasUnsavedChanges);
    return () => {
      onDirtyChange?.(false);
    };
  }, [hasUnsavedChanges, onDirtyChange]);

  // 2. 保存 Relay 热配置
  const saveConfigMutation = useMutation({
    mutationFn: patchRelayConfig,
    onSuccess: (updated: RelayStatusResponse) => {
      queryClient.setQueryData(queryKeys.relayStatus, updated);
      setEnabledDraft(updated.enabled);
      setEndpointDraft(updated.endpoint);
      setUseTlsDraft(updated.use_tls);
      setRequireProtectedDraft(updated.require_protected_mode);
      setAuthSecretDraft('');
      setClearAuthSecretDraft(false);
      setFormDirty(false);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.relayPairingOfferPrefix,
      });
      toast.success(
        updated.enabled
          ? 'Relay 中转配置已保存并生效，正在同步控制通道'
          : 'Relay 中转配置已保存（中转已停用）',
      );
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : '保存 Relay 配置失败');
    },
  });

  // 3. 重置静态配对密钥与 Server ID
  const rotateIdentityMutation = useMutation({
    mutationFn: () =>
      rotateRelayIdentity({
        rotate_server_id: true,
        rotate_keypair: true,
      }),
    onSuccess: (updated: RelayStatusResponse) => {
      queryClient.setQueryData(queryKeys.relayStatus, updated);
      setConfirmRotateOpen(false);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.relayPairingOfferPrefix,
      });
      toast.warning(
        '已重置配对密钥与 Server ID，旧配对码与历史中转连接已立即失效，请重新扫码配对',
      );
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : '重置配对密钥失败');
    },
  });

  // 直连地址校验结果
  const directUrlValidation = useMemo(
    () => validateDirectUrl(debouncedDirectUrl),
    [debouncedDirectUrl],
  );
  const liveDirectUrlValidation = useMemo(
    () => validateDirectUrl(directUrlInput),
    [directUrlInput],
  );

  // 判断当前配对模式是否具备向后端请求 pairing-offer 的前置条件
  const isRelayConfiguredAndEnabled = Boolean(
    relayStatus?.enabled && relayStatus.endpoint.trim(),
  );
  const canFetchOffer =
    Boolean(relayStatus) &&
    (pairingMode === 'relay'
      ? isRelayConfiguredAndEnabled
      : directUrlValidation.valid);

  const pairingOfferParams = useMemo(
    () => ({
      mode: pairingMode,
      include_token: includeToken,
      direct_url:
        pairingMode === 'direct' ? directUrlValidation.normalized : undefined,
    }),
    [pairingMode, includeToken, directUrlValidation.normalized],
  );

  // 4. 拉取一键配对 Offer
  const pairingOfferQuery = useQuery({
    queryKey: queryKeys.relayPairingOffer(pairingOfferParams),
    queryFn: () => getRelayPairingOffer(pairingOfferParams),
    enabled: canFetchOffer,
    retry: 1,
    staleTime: 15_000,
  });

  const pairingOffer = pairingOfferQuery.data;

  // 若后端明确未启用鉴权（免密模式），自动取消附带令牌勾选避免误解
  const serverHasAuthToken =
    pairingOffer !== undefined
      ? pairingOffer.has_auth_token
      : authMode !== 'open';

  useEffect(() => {
    if (pairingOffer && !pairingOffer.has_auth_token && includeToken) {
      setIncludeToken(false);
    }
  }, [pairingOffer, includeToken]);

  // 地址输入处理：检测到 ws:// 或 wss:// 时自动同步 use_tls 状态
  const handleEndpointChange = (nextValue: string) => {
    setEndpointDraft(nextValue);
    setFormDirty(true);
    const detected = detectEndpointProtocol(nextValue);
    if (detected.useTls !== null) {
      setUseTlsDraft(detected.useTls);
    }
  };

  // 手动切换 TLS / 明文传输模式
  const handleToggleTls = () => {
    const nextUseTls = !useTlsDraft;
    setUseTlsDraft(nextUseTls);
    setEndpointDraft((prev) => rewriteEndpointScheme(prev, nextUseTls));
    setFormDirty(true);
  };

  const handleSaveConfig = () => {
    const cleanedEndpoint = endpointDraft.trim();
    if (enabledDraft && !cleanedEndpoint) {
      toast.warning('开启 Relay 中转前，请先填写中转服务地址');
      return;
    }
    const detected = detectEndpointProtocol(cleanedEndpoint);
    const finalUseTls = detected.useTls !== null ? detected.useTls : useTlsDraft;

    saveConfigMutation.mutate({
      enabled: enabledDraft,
      endpoint: cleanedEndpoint,
      use_tls: finalUseTls,
      require_protected_mode: requireProtectedDraft,
      ...(clearAuthSecretDraft
        ? { auth_secret: '' }
        : authSecretDraft.trim()
          ? { auth_secret: authSecretDraft.trim() }
          : {}),
    });
  };

  const handleResetDraft = () => {
    if (!relayStatus) {
      return;
    }
    setEnabledDraft(relayStatus.enabled);
    setEndpointDraft(relayStatus.endpoint);
    setUseTlsDraft(relayStatus.use_tls);
    setRequireProtectedDraft(relayStatus.require_protected_mode);
    setAuthSecretDraft('');
    setClearAuthSecretDraft(false);
    setFormDirty(false);
  };

  const handleQuickEnableRelay = () => {
    const targetEndpoint =
      endpointDraft.trim() || relayStatus?.endpoint.trim() || '';
    if (!targetEndpoint) {
      toast.warning('请先在上方填写 Relay 中转服务地址');
      return;
    }
    const detected = detectEndpointProtocol(targetEndpoint);
    const finalUseTls = detected.useTls !== null ? detected.useTls : useTlsDraft;
    saveConfigMutation.mutate({
      enabled: true,
      endpoint: targetEndpoint,
      use_tls: finalUseTls,
      require_protected_mode: requireProtectedDraft,
    });
  };

  const handleCopyText = async (
    value: string,
    target: 'serverId' | 'publicKey' | 'uri',
    successMessage: string,
  ) => {
    if (!value) {
      toast.warning('当前没有可复制的内容');
      return;
    }
    const ok = await copyToClipboard(value);
    if (ok) {
      triggerCopiedBadge(target);
      toast.success(successMessage);
    } else {
      toast.error('剪贴板复制失败，请展开内容后手动选中复制');
    }
  };

  const statusMeta = relayStatus
    ? getRelayStatusMeta(relayStatus.status, relayStatus.active_relay_clients)
    : null;
  const normalizedEndpointPreview = formatNormalizedRelayPreview(
    endpointDraft,
    useTlsDraft,
  );
  const publicKeyFingerprint = formatPublicKeyFingerprint(
    relayStatus?.public_key_b64 ?? '',
  );

  return (
    <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 sm:p-5">
      {/* 卡片顶栏：标题、实时状态徽标与手动刷新 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Radio className="h-4.5 w-4.5 shrink-0 text-[var(--accent)]" />
            <h4 className="text-sm font-semibold text-[var(--text-primary)]">
              远程中转与移动设备配对
            </h4>
            {statusMeta && (
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium',
                  statusMeta.badgeClass,
                )}
              >
                <span
                  className={cn('h-1.5 w-1.5 rounded-full', statusMeta.dotClass)}
                />
                {statusMeta.label}
              </span>
            )}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
            通过零知识 WebSocket 中转与 Noise_NK 端到端加密实现无公网 IP 远程访问，或直接生成局域网扫码配对码。
          </p>
        </div>

        <button
          type="button"
          onClick={() => void statusQuery.refetch()}
          disabled={statusQuery.isFetching}
          title="立即刷新中转状态"
          aria-label="立即刷新中转状态"
          className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <RefreshCw
            className={cn('h-3.5 w-3.5', statusQuery.isFetching && 'animate-spin')}
          />
          刷新状态
        </button>
      </div>

      {/* 初始加载态 / 接口异常态 */}
      {statusQuery.isPending ? (
        <div className="mt-4 flex items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-8 text-xs text-[var(--text-secondary)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
          正在读取远程中转状态...
        </div>
      ) : statusQuery.isError && !relayStatus ? (
        <div className="mt-4 rounded-xl border border-[color-mix(in_srgb,var(--danger)_38%,var(--border-subtle))] bg-[var(--danger-bg)]/45 p-4">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--danger)]" />
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-[var(--danger)]">
                无法获取 Relay 中转状态
              </div>
              <p className="mt-1 break-words text-xs leading-relaxed text-[var(--text-secondary)]">
                {statusQuery.error instanceof Error
                  ? statusQuery.error.message
                  : '请确认 Traveler 后端已升级至支持 /api/v1/relay 接口的版本并正常运行。'}
              </p>
              <button
                type="button"
                onClick={() => void statusQuery.refetch()}
                className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                重新加载
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="mt-4 space-y-4">
          {/* 控制通道错误诊断提示条 */}
          {relayStatus?.last_error && (
            <div className="rounded-xl border border-[color-mix(in_srgb,var(--danger)_40%,var(--border-subtle))] bg-[var(--danger-bg)]/50 px-3.5 py-2.5">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--danger)]" />
                <div className="min-w-0 flex-1 text-xs leading-relaxed">
                  <div className="font-semibold text-[var(--danger)]">
                    中转通道诊断提示
                  </div>
                  <div className="mt-0.5 break-words font-mono text-[11px] text-[var(--text-primary)]">
                    {relayStatus.last_error}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* 区域一：Relay 中转运行配置区 */}
          {/* ================================================================= */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 sm:p-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <label
                  htmlFor="relay-enabled-switch"
                  className="text-xs font-semibold text-[var(--text-primary)]"
                >
                  启用 Relay 远程中转
                </label>
                <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  开启后由后端主动连接至中转节点，所有业务请求与实时事件均经 Noise_NK 端到端加密传输。
                </p>
              </div>
              <RelayToggleSwitch
                id="relay-enabled-switch"
                checked={enabledDraft}
                onCheckedChange={(checked) => {
                  setEnabledDraft(checked);
                  setFormDirty(true);
                }}
                disabled={saveConfigMutation.isPending}
                ariaLabel="启用 Relay 远程中转"
              />
            </div>

            {/* Relay 服务地址输入与 TLS/明文自动识别 */}
            <div className="mt-3.5 space-y-2 border-t border-[var(--border-subtle)] pt-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="relay-endpoint-input"
                  className="text-xs font-medium text-[var(--text-primary)]"
                >
                  Relay 中转服务地址
                </label>
                <button
                  type="button"
                  onClick={handleToggleTls}
                  disabled={saveConfigMutation.isPending}
                  title="点击切换 TLS 加密传输 (WSS) 与明文传输 (WS)"
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-85 disabled:opacity-50',
                    useTlsDraft
                      ? 'bg-[var(--success-bg)] text-[var(--success)]'
                      : 'bg-[var(--warning-bg)] text-[var(--warning)]',
                  )}
                >
                  {useTlsDraft ? (
                    <>
                      <Lock className="h-3 w-3" />
                      TLS 加密传输 (WSS)
                    </>
                  ) : (
                    <>
                      <LockOpen className="h-3 w-3" />
                      明文传输 (WS)
                    </>
                  )}
                </button>
              </div>

              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="relay-endpoint-input"
                  type="text"
                  value={endpointDraft}
                  onChange={(e) => handleEndpointChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && hasUnsavedChanges) {
                      e.preventDefault();
                      handleSaveConfig();
                    }
                  }}
                  placeholder="例如 wss://relay.example.com、ws://127.0.0.1:4000 或裸域名"
                  className="min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-secondary)]/70 focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
                />

                <div className="flex shrink-0 items-center gap-2">
                  {hasUnsavedChanges && (
                    <button
                      type="button"
                      onClick={handleResetDraft}
                      disabled={saveConfigMutation.isPending}
                      className="inline-flex items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    >
                      还原
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleSaveConfig}
                    disabled={saveConfigMutation.isPending || !hasUnsavedChanges}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
                  >
                    {saveConfigMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Save className="h-3.5 w-3.5" />
                    )}
                    保存配置
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                <span>
                  {normalizedEndpointPreview ? (
                    <>
                      连接目标：
                      <code className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[var(--text-primary)]">
                        {normalizedEndpointPreview}
                      </code>
                    </>
                  ) : (
                    '支持输入 wss://、ws:// 或裸域名（输入带协议前缀时自动识别并同步 TLS 状态）。'
                  )}
                </span>
                {hasUnsavedChanges && (
                  <span className="font-medium text-[var(--warning)]">
                    有未保存更改
                  </span>
                )}
              </div>

              {!useTlsDraft && (
                <div className="flex items-start gap-1.5 rounded-lg bg-[var(--warning-bg)]/55 px-2.5 py-1.5 text-[11px] leading-relaxed text-[var(--warning)]">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    当前使用明文 WS 传输，仅建议在局域网或本机调试时使用；公网部署请切换为 TLS (WSS)。
                  </span>
                </div>
              )}

              {/* 私有 Relay 节点接入密钥（x-relay-secret / relaySecret，可选） */}
              <div className="space-y-1.5 pt-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor="relay-auth-secret-input"
                      className="text-xs font-medium text-[var(--text-primary)]"
                    >
                      中转节点接入密钥（可选）
                    </label>
                    {relayStatus?.has_auth_secret && !clearAuthSecretDraft && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--success-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--success)]">
                        <Lock className="h-2.5 w-2.5" />
                        已配置
                      </span>
                    )}
                    {clearAuthSecretDraft && (
                      <span className="inline-flex items-center rounded-full bg-[var(--warning-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                        保存后将清除
                      </span>
                    )}
                  </div>
                  {relayStatus?.has_auth_secret && !clearAuthSecretDraft && (
                    <button
                      type="button"
                      onClick={() => {
                        setAuthSecretDraft('');
                        setClearAuthSecretDraft(true);
                        setFormDirty(true);
                      }}
                      className="text-[11px] font-medium text-[var(--danger)] hover:underline"
                    >
                      清除已有密钥
                    </button>
                  )}
                </div>
                <input
                  id="relay-auth-secret-input"
                  type="password"
                  autoComplete="new-password"
                  value={authSecretDraft}
                  onChange={(e) => {
                    setAuthSecretDraft(e.target.value);
                    if (e.target.value.trim()) {
                      setClearAuthSecretDraft(false);
                    }
                    setFormDirty(true);
                  }}
                  placeholder={
                    relayStatus?.has_auth_secret && !clearAuthSecretDraft
                      ? '已配置 x-relay-secret（留空保持不变，输入新值可覆盖）'
                      : '若自建 Traveler-relay 开启了 AUTH_SECRET，在此填写密钥'
                  }
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-secondary)]/70 focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
                />
              </div>

              {/* 强制端到端加密保护模式选项 */}
              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                  <label htmlFor="relay-protected-mode-switch">
                    强制启用 Noise_NK 保护模式（拒绝降级至旧版明文握手）
                  </label>
                </div>
                <RelayToggleSwitch
                  id="relay-protected-mode-switch"
                  checked={requireProtectedDraft}
                  onCheckedChange={(checked) => {
                    setRequireProtectedDraft(checked);
                    setFormDirty(true);
                  }}
                  disabled={saveConfigMutation.isPending}
                  ariaLabel="强制启用 Noise_NK 保护模式"
                />
              </div>
            </div>

            {/* 只读身份信息展示（Server ID 与 X25519 公钥指纹）+ 重置配对密钥 */}
            <div className="mt-4 border-t border-[var(--border-subtle)] pt-3.5">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {/* Server ID */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                      Server ID（节点路由标识）
                    </span>
                    <button
                      type="button"
                      disabled={!relayStatus?.server_id}
                      onClick={() =>
                        void handleCopyText(
                          relayStatus?.server_id ?? '',
                          'serverId',
                          '已复制完整 Server ID',
                        )
                      }
                      aria-label="复制完整 Server ID"
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent-soft)]/50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {copiedKey === 'serverId' ? (
                        <>
                          <Check className="h-3 w-3" />
                          已复制
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          复制
                        </>
                      )}
                    </button>
                  </div>
                  <div
                    title={relayStatus?.server_id || ''}
                    className="mt-1 truncate font-mono text-xs text-[var(--text-primary)]"
                  >
                    {relayStatus?.server_id || '尚未生成'}
                  </div>
                </div>

                {/* X25519 公钥指纹 */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                      X25519 公钥指纹
                    </span>
                    <button
                      type="button"
                      disabled={!relayStatus?.public_key_b64}
                      onClick={() =>
                        void handleCopyText(
                          relayStatus?.public_key_b64 ?? '',
                          'publicKey',
                          '已复制完整 X25519 公钥',
                        )
                      }
                      aria-label="复制完整 X25519 公钥"
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent-soft)]/50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {copiedKey === 'publicKey' ? (
                        <>
                          <Check className="h-3 w-3" />
                          已复制
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          复制公钥
                        </>
                      )}
                    </button>
                  </div>
                  <div
                    title={relayStatus?.public_key_b64 || ''}
                    className="mt-1 truncate font-mono text-xs text-[var(--text-primary)]"
                  >
                    {publicKeyFingerprint}
                  </div>
                </div>
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-[var(--text-secondary)]">
                  若配对二维码或连接信息不慎外泄，可立即轮换密钥并吊销旧会话。
                </span>
                <button
                  type="button"
                  onClick={() => setConfirmRotateOpen(true)}
                  disabled={rotateIdentityMutation.isPending}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/45 px-3 py-1.5 text-xs font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger-bg)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  重置配对密钥
                </button>
              </div>
            </div>
          </div>

          {/* ================================================================= */}
          {/* 区域二：移动设备一键配对区 */}
          {/* ================================================================= */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 sm:p-4">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2">
                <Smartphone className="h-4 w-4 text-[var(--accent)]" />
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  移动设备一键配对
                </span>
              </div>

              {/* 双模式 Tab 切换：Relay 中转配对 / 局域网直连配对 */}
              <div
                role="tablist"
                aria-label="配对连接模式"
                className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={pairingMode === 'relay'}
                  onClick={() => setPairingMode('relay')}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                    pairingMode === 'relay'
                      ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <Radio className="h-3.5 w-3.5" />
                  Relay 中转配对
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={pairingMode === 'direct'}
                  onClick={() => setPairingMode('direct')}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                    pairingMode === 'direct'
                      ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <Wifi className="h-3.5 w-3.5" />
                  局域网直连配对
                </button>
              </div>
            </div>

            {/* 局域网直连模式：直连地址可编辑输入框 */}
            {pairingMode === 'direct' && (
              <div className="mt-3.5 space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="direct-pairing-url-input"
                    className="text-xs font-medium text-[var(--text-primary)]"
                  >
                    直连服务访问地址
                  </label>
                  {defaultDirectOrigin &&
                    directUrlInput.trim() !== defaultDirectOrigin && (
                      <button
                        type="button"
                        onClick={() => setDirectUrlInput(defaultDirectOrigin)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent)] hover:underline"
                      >
                        <RotateCcw className="h-3 w-3" />
                        恢复当前地址
                      </button>
                    )}
                </div>

                <input
                  id="direct-pairing-url-input"
                  type="text"
                  value={directUrlInput}
                  onChange={(e) => setDirectUrlInput(e.target.value)}
                  placeholder="例如 http://192.168.1.100:8000"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-secondary)]/70 focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
                />

                {!liveDirectUrlValidation.valid ? (
                  <p className="text-[11px] text-[var(--danger)]">
                    {liveDirectUrlValidation.error}
                  </p>
                ) : liveDirectUrlValidation.isLoopback ? (
                  <div className="flex items-start gap-1.5 rounded-lg bg-[var(--warning-bg)]/55 px-2.5 py-1.5 text-[11px] leading-relaxed text-[var(--warning)]">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      当前为本机回环地址，手机扫码无法访问电脑本机；请修改为电脑在局域网中的实际 IP（如{' '}
                      <code className="font-mono">http://192.168.x.x:8000</code>
                      ），修改后二维码将即时刷新。
                    </span>
                  </div>
                ) : (
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    默认使用当前页面源地址，也可临时修改为局域网 IP 或反向代理域名即时生成二维码。
                  </p>
                )}
              </div>
            )}

            {/* Relay 模式未配置或未启用时的引导提示 */}
            {pairingMode === 'relay' && !isRelayConfiguredAndEnabled ? (
              <div className="mt-3.5 rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-card)] px-4 py-6 text-center">
                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--accent)]">
                  <QrCode className="h-5 w-5" />
                </div>
                <div className="mt-3 text-sm font-semibold text-[var(--text-primary)]">
                  {!relayStatus?.endpoint.trim()
                    ? '尚未配置 Relay 中转服务地址'
                    : 'Relay 远程中转尚未启用'}
                </div>
                <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-[var(--text-secondary)]">
                  {!relayStatus?.endpoint.trim()
                    ? '请先在上方填写您的中转服务地址（如 wss://relay.example.com），开启 Relay 中转并点击「保存配置」，即可在此生成加密扫码配对码。'
                    : '您已填写中转服务地址，但当前处于停用状态。启用并保存配置后，移动端即可通过扫描二维码经中转安全接入。'}
                </p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
                  {(relayStatus?.endpoint.trim() || endpointDraft.trim()) && (
                    <button
                      type="button"
                      onClick={handleQuickEnableRelay}
                      disabled={saveConfigMutation.isPending}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:opacity-50 dark:text-[#131314]"
                    >
                      {saveConfigMutation.isPending ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Radio className="h-3.5 w-3.5" />
                      )}
                      立即启用中转并生成配对码
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setPairingMode('direct')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <Wifi className="h-3.5 w-3.5" />
                    改用局域网直连配对
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-3.5 space-y-3.5">
                {/* 若 Relay 模式存在未保存配置或通道非就绪态，给出温和提示 */}
                {pairingMode === 'relay' && hasUnsavedChanges && (
                  <div className="flex items-center gap-2 rounded-xl bg-[var(--warning-bg)]/55 px-3 py-2 text-[11px] text-[var(--warning)]">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      上方 Relay 配置有未保存修改，当前二维码仍对应已生效配置；保存后将自动更新。
                    </span>
                  </div>
                )}

                {pairingMode === 'relay' &&
                  !hasUnsavedChanges &&
                  relayStatus &&
                  relayStatus.status !== 'connected' && (
                    <div className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
                      <span>
                        当前中转控制通道尚未进入就绪态，您可提前扫码导入连接档案，待中转连通后即可使用。
                      </span>
                    </div>
                  )}

                {/* 二维码 + 令牌选项与操作区：宽屏左右双栏，窄屏垂直居中 */}
                <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
                  {/* 高对比度白底留白 SVG 二维码容器（暗色模式下保持纯白底与清晰黑码） */}
                  <div className="flex shrink-0 flex-col items-center">
                    <div className="flex h-[212px] w-[212px] items-center justify-center rounded-2xl border border-black/10 bg-white p-3.5 shadow-sm dark:border-white/20">
                      {!canFetchOffer ? (
                        <div className="px-3 text-center text-xs leading-relaxed text-[#5F6368]">
                          请先修正上方直连服务地址以生成配对二维码
                        </div>
                      ) : pairingOfferQuery.isPending ? (
                        <div className="flex flex-col items-center gap-2 text-xs text-[#5F6368]">
                          <Loader2 className="h-5 w-5 animate-spin text-[#1A73E8]" />
                          <span>正在生成配对码...</span>
                        </div>
                      ) : pairingOfferQuery.isError ? (
                        <div className="flex flex-col items-center gap-2 px-2 text-center text-xs text-[#D93025]">
                          <AlertTriangle className="h-5 w-5" />
                          <span className="line-clamp-3">
                            {pairingOfferQuery.error instanceof Error
                              ? pairingOfferQuery.error.message
                              : '获取配对信息失败'}
                          </span>
                          <button
                            type="button"
                            onClick={() => void pairingOfferQuery.refetch()}
                            className="mt-1 inline-flex items-center gap-1 rounded-lg border border-black/15 px-2.5 py-1 text-[11px] font-medium text-[#1F1F1F] hover:bg-black/5"
                          >
                            <RefreshCw className="h-3 w-3" />
                            重试
                          </button>
                        </div>
                      ) : pairingOffer?.uri ? (
                        <LocalQrSvg value={pairingOffer.uri} />
                      ) : (
                        <div className="px-3 text-center text-xs text-[#5F6368]">
                          暂无可用的配对二维码
                        </div>
                      )}
                    </div>
                    <span className="mt-2 text-[11px] text-[var(--text-secondary)]">
                      使用 Traveler 移动端扫描此二维码快速导入
                    </span>
                  </div>

                  {/* 右侧：令牌安全勾选、复制操作与折叠链接预览 */}
                  <div className="flex w-full min-w-0 flex-1 flex-col gap-3">
                    {/* 附带访问令牌复选框 */}
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3">
                      <label
                        className={cn(
                          'flex items-start gap-2.5 text-xs',
                          !serverHasAuthToken
                            ? 'cursor-not-allowed opacity-65'
                            : 'cursor-pointer',
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={serverHasAuthToken && includeToken}
                          disabled={!serverHasAuthToken || pairingOfferQuery.isPending}
                          onChange={(e) => setIncludeToken(e.target.checked)}
                          className="mt-0.5 h-4 w-4 shrink-0 rounded border-[var(--border-subtle)] accent-[var(--accent)]"
                        />
                        <span className="leading-relaxed text-[var(--text-primary)]">
                          在配对码中附带当前访问令牌（仅在安全私密环境下勾选）
                        </span>
                      </label>

                      {!serverHasAuthToken ? (
                        <div className="mt-2 flex items-center gap-1.5 rounded-lg bg-[var(--success-bg)]/55 px-2.5 py-1.5 text-[11px] leading-relaxed text-[var(--success)]">
                          <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                          <span>
                            当前服务端未开启访问鉴权（免密模式），移动端扫码后可直接连接，无需附带令牌。
                          </span>
                        </div>
                      ) : includeToken ? (
                        <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-[var(--warning-bg)]/60 px-2.5 py-1.5 text-[11px] leading-relaxed text-[var(--warning)]">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>
                            当前二维码与链接已包含明文访问令牌，请勿截图分享或在不安全场合展示。
                          </span>
                        </div>
                      ) : (
                        <p className="mt-1.5 pl-6 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                          默认不含访问令牌；移动端扫码导入配置后，将提示输入访问令牌以完成最终认证。
                        </p>
                      )}
                    </div>

                    {/* 主操作按钮：复制配对链接 + 刷新配对码 */}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={!pairingOffer?.uri || pairingOfferQuery.isFetching}
                        onClick={() =>
                          void handleCopyText(
                            pairingOffer?.uri ?? '',
                            'uri',
                            '配对链接已复制到剪贴板',
                          )
                        }
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
                      >
                        {copiedKey === 'uri' ? (
                          <>
                            <Check className="h-3.5 w-3.5" />
                            已复制配对链接
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" />
                            复制配对链接
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        disabled={!canFetchOffer || pairingOfferQuery.isFetching}
                        onClick={() => void pairingOfferQuery.refetch()}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <RefreshCw
                          className={cn(
                            'h-3.5 w-3.5',
                            pairingOfferQuery.isFetching && 'animate-spin',
                          )}
                        />
                        刷新配对码
                      </button>
                    </div>

                    {/* 折叠 / 截断预览 traveler://pair?... */}
                    {pairingOffer?.uri && (
                      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                            <Link2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                            <span>配对链接预览</span>
                            <span className="rounded-full bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
                              {pairingOffer.mode === 'relay'
                                ? pairingOffer.security_mode === 'protected'
                                  ? 'Noise_NK 加密中转'
                                  : '兼容模式中转'
                                : '局域网直连'}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setUriExpanded((prev) => !prev)}
                            className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]/45"
                          >
                            {uriExpanded ? (
                              <>
                                收起
                                <ChevronUp className="h-3.5 w-3.5" />
                              </>
                            ) : (
                              <>
                                展开
                                <ChevronDown className="h-3.5 w-3.5" />
                              </>
                            )}
                          </button>
                        </div>

                        {uriExpanded ? (
                          <div className="mt-2 space-y-2">
                            <div className="max-h-28 overflow-y-auto break-all rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] select-all">
                              {pairingOffer.uri}
                            </div>
                            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--text-secondary)]">
                              <span>
                                节点名称：
                                <strong className="font-medium text-[var(--text-primary)]">
                                  {pairingOffer.name || 'Traveler'}
                                </strong>
                              </span>
                              {pairingOffer.relay_url && (
                                <span className="truncate">
                                  中转地址：
                                  <code className="font-mono text-[var(--text-primary)]">
                                    {pairingOffer.relay_url}
                                  </code>
                                </span>
                              )}
                              {pairingOffer.direct_url && (
                                <span className="truncate">
                                  直连地址：
                                  <code className="font-mono text-[var(--text-primary)]">
                                    {pairingOffer.direct_url}
                                  </code>
                                </span>
                              )}
                            </div>
                          </div>
                        ) : (
                          <div
                            title={
                              includeToken || pairingOffer.include_relay_secret
                                ? '包含敏感凭证，展开后可查看完整内容'
                                : pairingOffer.uri
                            }
                            className="mt-1.5 truncate font-mono text-[11px] text-[var(--text-secondary)]"
                          >
                            {includeToken || pairingOffer.include_relay_secret
                              ? maskPairingUriToken(pairingOffer.uri)
                              : pairingOffer.uri}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 重置配对密钥二次确认弹窗 */}
      <ConfirmDialog
        open={confirmRotateOpen}
        onOpenChange={setConfirmRotateOpen}
        variant="danger"
        loading={rotateIdentityMutation.isPending}
        title="确认重置配对密钥与服务端身份"
        description="重置后将重新生成 Server ID 与 X25519 静态密钥对，所有已通过 Relay 连接的设备将被立即断开，之前导出的配对二维码与链接将全部失效，移动设备需重新扫码配对。"
        confirmText="确认重置密钥"
        cancelText="取消"
        onConfirm={() => {
          rotateIdentityMutation.mutate();
        }}
      />
    </div>
  );
}
