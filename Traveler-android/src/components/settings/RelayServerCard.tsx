/**
 * 服务端 Relay 运行状态与配对管理卡片（RelayServerCard）。
 * 100% 对齐 Traveler-web/src/components/settings/RelayPairingCard.tsx：
 * - 对接 getRelayStatus / patchRelayConfig / rotateRelayIdentity / getRelayPairingOffer；
 * - 实时展示服务端 Relay 连接状态、在线设备数、Server ID、X25519 公钥指纹；
 * - 支持热配置开关、Relay 地址与 TLS/明文自动同步、节点接入密钥更新/清除、强制 Noise_NK 开关；
 * - 支持重置配对密钥（ConfirmDialog 二次确认）及生成 Relay / Direct 配对链接并一键复制（默认脱敏展示）。
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import QRCode from 'qrcode';
import Svg, { Path, Rect } from 'react-native-svg';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  KeyRound,
  Link2,
  Lock,
  LockOpen,
  Radio,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
} from 'lucide-react-native';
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
import { ConfirmDialog, LoadingSpinner, toast } from '@/components/common';
import {
  FormField,
  PillBadge,
  PrimaryButton,
  SegmentedTabs,
  SurfaceCard,
  SwitchRow,
  type PillBadgeTone,
} from '@/components/ui';
import { useHostStore } from '@/stores/useHostStore';
import { useTheme } from '@/theme';

const RELAY_STATUS_POLL_MS = 5000;

function getRelayStatusMeta(
  status: RelayConnectionStatus,
  activeClients: number,
): { label: string; tone: PillBadgeTone } {
  switch (status) {
    case 'connected':
      return {
        label: `中转已就绪 · ${activeClients} 台设备在线`,
        tone: 'online',
      };
    case 'connecting':
      return { label: '连接中', tone: 'running' };
    case 'reconnecting':
      return { label: '重连中', tone: 'warn' };
    case 'error':
      return { label: '连接异常', tone: 'danger' };
    case 'disabled':
    default:
      return { label: '未启用', tone: 'neutral' };
  }
}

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
      error: '请输入可供其他设备访问的 HTTP/HTTPS 直连地址',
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
        error: '请输入有效的主机名或局域网 IP',
      };
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]';
    return {
      valid: true,
      normalized: trimmed.replace(/\/+$/, ''),
      isLoopback,
      error: null,
    };
  } catch {
    return {
      valid: false,
      normalized: trimmed,
      isLoopback: false,
      error: '地址格式不正确，例如 http://192.168.1.100:8000',
    };
  }
}

/** 脱敏预览配对 URI 内的 token 与 rsec 敏感参数 */
function maskPairingUriToken(uri: string): string {
  return uri.replace(/([?&](?:token|rsec)=)([^&]+)/gi, '$1********');
}

/** 纯前端高对比度白底 SVG 二维码组件（单 Path 渲染，扫码识别极快） */
function PairingQrCodeSvg({
  value,
  size = 196,
}: {
  value: string;
  size?: number;
}) {
  const qrData = useMemo(() => {
    try {
      const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
      const count = qr.modules.size;
      const data = qr.modules.data;
      const margin = 3;
      const parts: string[] = [];
      for (let row = 0; row < count; row += 1) {
        for (let col = 0; col < count; col += 1) {
          if (data[row * count + col]) {
            const x = col + margin;
            const y = row + margin;
            parts.push(`M${x},${y}h1v1h-1z`);
          }
        }
      }
      return {
        viewBoxSize: count + margin * 2,
        pathData: parts.join(''),
      };
    } catch {
      return null;
    }
  }, [value]);

  if (!qrData) {
    return null;
  }

  return (
    <View
      testID="relay-pairing-qr-svg"
      style={{
        alignSelf: 'center',
        backgroundColor: '#FFFFFF',
        padding: 10,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: '#E4E4E7',
      }}
    >
      <Svg
        width={size}
        height={size}
        viewBox={`0 0 ${qrData.viewBoxSize} ${qrData.viewBoxSize}`}
      >
        <Rect
          x="0"
          y="0"
          width={qrData.viewBoxSize}
          height={qrData.viewBoxSize}
          fill="#FFFFFF"
        />
        <Path d={qrData.pathData} fill="#18181B" />
      </Svg>
    </View>
  );
}

export function RelayServerCard() {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();
  const activeProfile = useHostStore((s) => s.getActiveProfile());

  const [formInitialized, setFormInitialized] = useState(false);
  const [enabledDraft, setEnabledDraft] = useState(false);
  const [endpointDraft, setEndpointDraft] = useState('');
  const [useTlsDraft, setUseTlsDraft] = useState(true);
  const [requireProtectedDraft, setRequireProtectedDraft] = useState(true);
  const [authSecretDraft, setAuthSecretDraft] = useState('');
  const [clearAuthSecretDraft, setClearAuthSecretDraft] = useState(false);
  const [formDirty, setFormDirty] = useState(false);

  const [copiedKey, setCopiedKey] = useState<
    'serverId' | 'publicKey' | 'uri' | null
  >(null);
  const [confirmRotateOpen, setConfirmRotateOpen] = useState(false);

  // 配对链接选项（私有中转节点默认包含 rsec 接入密钥，对齐 Relay 手册 3.6 节）
  const [pairingMode, setPairingMode] = useState<RelayPairingMode>('relay');
  const [includeToken, setIncludeToken] = useState(false);
  const [includeRelaySecret, setIncludeRelaySecret] = useState(true);
  const [relaySecretOptionTouched, setRelaySecretOptionTouched] = useState(false);
  const [directUrlInput, setDirectUrlInput] = useState(
    activeProfile?.directBaseUrl ?? '',
  );
  const [uriExpanded, setUriExpanded] = useState(false);

  const statusQuery = useQuery({
    queryKey: queryKeys.relayStatus,
    queryFn: getRelayStatus,
    refetchInterval: RELAY_STATUS_POLL_MS,
    retry: 1,
  });

  const relayStatus = statusQuery.data;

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
    if (!relaySecretOptionTouched) {
      setIncludeRelaySecret(Boolean(relayStatus.has_auth_secret));
    }
  }, [relayStatus, formInitialized, formDirty, relaySecretOptionTouched]);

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
          ? '服务端 Relay 配置已保存并生效'
          : '服务端 Relay 配置已保存（已停用）',
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存 Relay 配置失败');
    },
  });

  const rotateIdentityMutation = useMutation({
    mutationFn: () =>
      rotateRelayIdentity({ rotate_server_id: true, rotate_keypair: true }),
    onSuccess: (updated: RelayStatusResponse) => {
      queryClient.setQueryData(queryKeys.relayStatus, updated);
      setConfirmRotateOpen(false);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.relayPairingOfferPrefix,
      });
      toast.warn(
        '已重置配对密钥与 Server ID，旧配对链接与历史中转会话已立即失效',
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '重置配对密钥失败');
    },
  });

  const directUrlValidation = useMemo(
    () => validateDirectUrl(directUrlInput),
    [directUrlInput],
  );

  const isRelayReadyForOffer = Boolean(
    relayStatus?.enabled && relayStatus.endpoint.trim(),
  );
  const canFetchOffer =
    Boolean(relayStatus) &&
    (pairingMode === 'relay' ? isRelayReadyForOffer : directUrlValidation.valid);

  const offerParams = useMemo(
    () => ({
      mode: pairingMode,
      include_token: includeToken,
      include_relay_secret:
        pairingMode === 'relay' ? includeRelaySecret : undefined,
      direct_url:
        pairingMode === 'direct' ? directUrlValidation.normalized : undefined,
    }),
    [
      pairingMode,
      includeToken,
      includeRelaySecret,
      directUrlValidation.normalized,
    ],
  );

  const pairingOfferQuery = useQuery({
    queryKey: queryKeys.relayPairingOffer(offerParams),
    queryFn: () => getRelayPairingOffer(offerParams),
    enabled: canFetchOffer,
    retry: 1,
    staleTime: 15_000,
  });

  const pairingOffer = pairingOfferQuery.data;

  const handleCopy = async (
    value: string,
    key: 'serverId' | 'publicKey' | 'uri',
    successMsg: string,
  ) => {
    if (!value) {
      toast.warn('当前没有可复制的内容');
      return;
    }
    try {
      await Clipboard.setStringAsync(value);
      setCopiedKey(key);
      toast.success(successMsg);
      setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 2000);
    } catch {
      toast.error('写入系统剪贴板失败');
    }
  };

  const handleEndpointChange = (nextValue: string) => {
    setEndpointDraft(nextValue);
    setFormDirty(true);
    const detected = detectEndpointProtocol(nextValue);
    if (detected.useTls !== null) {
      setUseTlsDraft(detected.useTls);
    }
  };

  const handleToggleTls = () => {
    const nextUseTls = !useTlsDraft;
    setUseTlsDraft(nextUseTls);
    setEndpointDraft((prev) => rewriteEndpointScheme(prev, nextUseTls));
    setFormDirty(true);
  };

  const handleSaveConfig = () => {
    const cleanedEndpoint = endpointDraft.trim();
    if (enabledDraft && !cleanedEndpoint) {
      toast.warn('开启 Relay 中转前，请先填写中转服务地址');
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

  const statusMeta = relayStatus
    ? getRelayStatusMeta(relayStatus.status, relayStatus.active_relay_clients)
    : null;

  return (
    <SurfaceCard testID="relay-server-card" variant="card" style={styles.rootCard}>
      {/* 卡片顶栏 */}
      <View style={styles.headerRow}>
        <View style={{ flex: 1 }}>
          <View style={styles.titleRow}>
            <Radio size={17} color={colors.accent} />
            <Text style={[styles.title, { color: colors.foreground }]}>
              服务端 Relay 与配对管理
            </Text>
          </View>
          {statusMeta ? (
            <View style={{ marginTop: 6 }}>
              <PillBadge label={statusMeta.label} tone={statusMeta.tone} dot />
            </View>
          ) : null}
        </View>

        <Pressable
          onPress={() => void statusQuery.refetch()}
          disabled={statusQuery.isFetching}
          accessibilityRole="button"
          accessibilityLabel="刷新服务端 Relay 状态"
          style={[
            styles.refreshBtn,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              borderRadius: radii.md,
              opacity: statusQuery.isFetching ? 0.55 : 1,
            },
          ]}
        >
          {statusQuery.isFetching ? (
            <ActivityIndicator size="small" color={colors.accent} />
          ) : (
            <RefreshCw size={14} color={colors.foregroundMuted} />
          )}
        </Pressable>
      </View>

      {statusQuery.isPending ? (
        <LoadingSpinner label="正在读取服务端 Relay 运行状态..." />
      ) : statusQuery.isError && !relayStatus ? (
        <SurfaceCard variant="danger" style={{ gap: 8 }}>
          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.danger }}>
            无法读取服务端 Relay 状态
          </Text>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            {statusQuery.error instanceof Error
              ? statusQuery.error.message
              : '请确认后端连接正常且支持 /api/v1/relay 接口'}
          </Text>
          <PrimaryButton
            label="重试"
            variant="secondary"
            size="sm"
            onPress={() => void statusQuery.refetch()}
          />
        </SurfaceCard>
      ) : (
        <View style={styles.sectionsWrap}>
          {/* 错误诊断条 */}
          {relayStatus?.last_error ? (
            <SurfaceCard variant="danger" style={{ gap: 4 }}>
              <View style={styles.inlineRow}>
                <AlertTriangle size={14} color={colors.danger} />
                <Text
                  style={{ fontSize: 12, fontWeight: '600', color: colors.danger }}
                >
                  中转通道诊断提示
                </Text>
              </View>
              <Text
                style={{
                  fontSize: 11.5,
                  fontFamily: 'monospace',
                  color: colors.foreground,
                }}
              >
                {relayStatus.last_error}
              </Text>
            </SurfaceCard>
          ) : null}

          {/* 区域一：热配置表单 */}
          <SurfaceCard variant="background" style={{ gap: 10 }}>
            <SwitchRow
              title="启用服务端 Relay 中转"
              description="开启后后端主动连接中转节点，提供无公网 IP 加密隧道访问"
              value={enabledDraft}
              disabled={saveConfigMutation.isPending}
              onValueChange={(val) => {
                setEnabledDraft(val);
                setFormDirty(true);
              }}
              showDivider
            />

            <View style={styles.endpointHeader}>
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                Relay 服务地址
              </Text>
              <Pressable
                onPress={handleToggleTls}
                disabled={saveConfigMutation.isPending}
                style={[
                  styles.tlsChip,
                  {
                    backgroundColor: useTlsDraft
                      ? colors.statusDotOnlineSoft
                      : colors.warnSoft,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                {useTlsDraft ? (
                  <Lock size={11} color={colors.statusDotOnline} />
                ) : (
                  <LockOpen size={11} color={colors.directorWarn} />
                )}
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: '600',
                    color: useTlsDraft
                      ? colors.statusDotOnline
                      : colors.directorWarn,
                  }}
                >
                  {useTlsDraft ? 'TLS (WSS)' : '明文 (WS)'}
                </Text>
              </Pressable>
            </View>

            <FormField
              monospace
              autoCapitalize="none"
              autoCorrect={false}
              value={endpointDraft}
              onChangeText={handleEndpointChange}
              placeholder="wss://relay.example.com 或 ws://192.168.x.x:4000"
            />

            {!useTlsDraft ? (
              <View
                style={[
                  styles.warnNote,
                  { backgroundColor: colors.warnSoft, borderRadius: radii.sm },
                ]}
              >
                <ShieldAlert size={13} color={colors.directorWarn} />
                <Text
                  style={{
                    flex: 1,
                    fontSize: 11.5,
                    color: colors.directorWarn,
                    lineHeight: 16,
                  }}
                >
                  明文 WS 仅建议局域网联调使用，公网部署请启用 WSS。
                </Text>
              </View>
            ) : null}

            {/* 节点接入密钥 */}
            <View style={{ gap: 6 }}>
              <View style={styles.endpointHeader}>
                <View style={styles.inlineRow}>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: '600',
                      color: colors.foreground,
                    }}
                  >
                    节点接入密钥（可选）
                  </Text>
                  {relayStatus?.has_auth_secret && !clearAuthSecretDraft ? (
                    <PillBadge label="已配置" tone="online" />
                  ) : null}
                  {clearAuthSecretDraft ? (
                    <PillBadge label="保存后清除" tone="warn" />
                  ) : null}
                </View>

                {relayStatus?.has_auth_secret && !clearAuthSecretDraft ? (
                  <Pressable
                    onPress={() => {
                      setAuthSecretDraft('');
                      setClearAuthSecretDraft(true);
                      setFormDirty(true);
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: '600',
                        color: colors.danger,
                      }}
                    >
                      清除密钥
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              <FormField
                monospace
                passwordToggle
                autoCapitalize="none"
                autoCorrect={false}
                value={authSecretDraft}
                onChangeText={(text) => {
                  setAuthSecretDraft(text);
                  if (text.trim()) {
                    setClearAuthSecretDraft(false);
                  }
                  setFormDirty(true);
                }}
                placeholder={
                  relayStatus?.has_auth_secret && !clearAuthSecretDraft
                    ? '已配置（留空保持不变，输入新值覆盖）'
                    : '若自建 Relay 开启 AUTH_SECRET 请填写'
                }
              />
            </View>

            <SwitchRow
              title="强制 Noise_NK 保护模式"
              description="拒绝降级至旧版明文握手，保障端到端加密"
              value={requireProtectedDraft}
              disabled={saveConfigMutation.isPending}
              onValueChange={(val) => {
                setRequireProtectedDraft(val);
                setFormDirty(true);
              }}
            />

            <View style={styles.actionRow}>
              {hasUnsavedChanges ? (
                <PrimaryButton
                  label="还原"
                  variant="secondary"
                  size="sm"
                  disabled={saveConfigMutation.isPending}
                  onPress={() => {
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
                  }}
                  style={{ flex: 1 }}
                />
              ) : null}
              <PrimaryButton
                testID="relay-save-config-btn"
                label="保存 Relay 配置"
                variant="primary"
                size="sm"
                loading={saveConfigMutation.isPending}
                disabled={!hasUnsavedChanges}
                icon={<Save size={14} color={colors.primaryFg} />}
                onPress={handleSaveConfig}
                style={{ flex: 2 }}
              />
            </View>
          </SurfaceCard>

          {/* 区域二：只读身份信息与密钥轮换 */}
          <SurfaceCard variant="background" style={{ gap: 10 }}>
            <View style={styles.identityRow}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                  Server ID（路由标识）
                </Text>
                <Text
                  numberOfLines={1}
                  style={{
                    marginTop: 2,
                    fontSize: 12.5,
                    fontFamily: 'monospace',
                    color: colors.foreground,
                  }}
                >
                  {relayStatus?.server_id || '尚未生成'}
                </Text>
              </View>
              <Pressable
                disabled={!relayStatus?.server_id}
                onPress={() =>
                  void handleCopy(
                    relayStatus?.server_id ?? '',
                    'serverId',
                    '已复制完整 Server ID',
                  )
                }
                style={[
                  styles.copyChip,
                  {
                    backgroundColor: colors.accentSoft,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                {copiedKey === 'serverId' ? (
                  <Check size={13} color={colors.accent} />
                ) : (
                  <Copy size={13} color={colors.accent} />
                )}
                <Text style={{ fontSize: 11.5, fontWeight: '600', color: colors.accent }}>
                  {copiedKey === 'serverId' ? '已复制' : '复制'}
                </Text>
              </Pressable>
            </View>

            <View
              style={[
                styles.identityRow,
                {
                  borderTopWidth: StyleSheet.hairlineWidth * 2,
                  borderTopColor: colors.borderSubtle,
                  paddingTop: 10,
                },
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                  X25519 公钥指纹
                </Text>
                <Text
                  numberOfLines={1}
                  style={{
                    marginTop: 2,
                    fontSize: 12.5,
                    fontFamily: 'monospace',
                    color: colors.foreground,
                  }}
                >
                  {formatPublicKeyFingerprint(relayStatus?.public_key_b64 ?? '')}
                </Text>
              </View>
              <Pressable
                disabled={!relayStatus?.public_key_b64}
                onPress={() =>
                  void handleCopy(
                    relayStatus?.public_key_b64 ?? '',
                    'publicKey',
                    '已复制完整 X25519 公钥',
                  )
                }
                style={[
                  styles.copyChip,
                  {
                    backgroundColor: colors.accentSoft,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                {copiedKey === 'publicKey' ? (
                  <Check size={13} color={colors.accent} />
                ) : (
                  <Copy size={13} color={colors.accent} />
                )}
                <Text style={{ fontSize: 11.5, fontWeight: '600', color: colors.accent }}>
                  {copiedKey === 'publicKey' ? '已复制' : '复制公钥'}
                </Text>
              </Pressable>
            </View>

            <PrimaryButton
              testID="relay-rotate-identity-btn"
              label="重置配对密钥与 Server ID"
              variant="outline"
              size="sm"
              loading={rotateIdentityMutation.isPending}
              icon={<KeyRound size={14} color={colors.danger} />}
              textStyle={{ color: colors.danger }}
              style={{ borderColor: colors.danger }}
              onPress={() => setConfirmRotateOpen(true)}
            />
          </SurfaceCard>

          {/* 区域三：生成配对链接 */}
          <SurfaceCard variant="background" style={{ gap: 10 }}>
            <View style={styles.inlineRow}>
              <Smartphone size={15} color={colors.accent} />
              <Text
                style={{
                  fontSize: 13.5,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                生成设备配对链接
              </Text>
            </View>

            <SegmentedTabs<RelayPairingMode>
              size="sm"
              value={pairingMode}
              onChange={setPairingMode}
              options={[
                { value: 'relay', label: 'Relay 中转配对' },
                { value: 'direct', label: '局域网直连配对' },
              ]}
            />

            {pairingMode === 'direct' ? (
              <FormField
                label="直连服务访问地址"
                monospace
                autoCapitalize="none"
                autoCorrect={false}
                value={directUrlInput}
                onChangeText={setDirectUrlInput}
                placeholder="http://192.168.1.100:8000"
                error={!directUrlValidation.valid ? directUrlValidation.error : null}
                hint={
                  directUrlValidation.isLoopback
                    ? '当前为本机回环地址，其他设备无法访问，请改填局域网 IP'
                    : undefined
                }
              />
            ) : null}

            <SwitchRow
              title="配对链接中附带访问令牌"
              description="仅在可信私密环境下勾选，避免泄露访问凭据"
              value={includeToken}
              onValueChange={setIncludeToken}
              showDivider={
                pairingMode === 'relay' && Boolean(relayStatus?.has_auth_secret)
              }
            />

            {pairingMode === 'relay' && relayStatus?.has_auth_secret ? (
              <SwitchRow
                title="附带 Relay 节点接入密钥（rsec）"
                description="允许被配对设备一键接入开启了认证密钥的私有中转节点"
                value={includeRelaySecret}
                onValueChange={(next) => {
                  setRelaySecretOptionTouched(true);
                  setIncludeRelaySecret(next);
                }}
              />
            ) : null}

            {!canFetchOffer ? (
              <Text
                style={{
                  fontSize: 12,
                  color: colors.foregroundMuted,
                  lineHeight: 18,
                }}
              >
                {pairingMode === 'relay'
                  ? '请先在上方填写中转地址并启用保存 Relay 配置，即可生成加密配对链接。'
                  : '请输入合法的 http:// 或 https:// 直连服务地址以生成配对链接。'}
              </Text>
            ) : pairingOfferQuery.isPending ? (
              <LoadingSpinner label="正在生成配对链接..." />
            ) : pairingOfferQuery.isError ? (
              <Text style={{ fontSize: 12, color: colors.danger }}>
                {pairingOfferQuery.error instanceof Error
                  ? pairingOfferQuery.error.message
                  : '生成配对链接失败'}
              </Text>
            ) : pairingOffer?.uri ? (
              <View style={{ gap: 10 }}>
                <PairingQrCodeSvg value={pairingOffer.uri} size={196} />
                <Text
                  style={{
                    fontSize: 11.5,
                    color: colors.foregroundMuted,
                    textAlign: 'center',
                  }}
                >
                  使用另一台设备的 Traveler 扫描上方二维码即可一键完成配对
                </Text>

                <View
                  style={[
                    styles.uriBox,
                    {
                      backgroundColor: colors.card,
                      borderColor: colors.border,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  <View style={styles.endpointHeader}>
                    <View style={styles.inlineRow}>
                      <Link2 size={13} color={colors.accent} />
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '600',
                          color: colors.foreground,
                        }}
                      >
                        配对链接（默认脱敏）
                      </Text>
                    </View>
                    <Pressable
                      onPress={() => setUriExpanded((v) => !v)}
                      style={styles.inlineRow}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '600',
                          color: colors.accent,
                        }}
                      >
                        {uriExpanded ? '收起' : '展开明文'}
                      </Text>
                      {uriExpanded ? (
                        <ChevronUp size={14} color={colors.accent} />
                      ) : (
                        <ChevronDown size={14} color={colors.accent} />
                      )}
                    </Pressable>
                  </View>

                  <Text
                    selectable={uriExpanded}
                    numberOfLines={uriExpanded ? undefined : 2}
                    style={{
                      marginTop: 6,
                      fontSize: 11.5,
                      fontFamily: 'monospace',
                      lineHeight: 17,
                      color: colors.foregroundMuted,
                    }}
                  >
                    {uriExpanded
                      ? pairingOffer.uri
                      : maskPairingUriToken(pairingOffer.uri)}
                  </Text>
                </View>

                <View style={styles.actionRow}>
                  <PrimaryButton
                    testID="relay-copy-uri-btn"
                    label={copiedKey === 'uri' ? '已复制配对链接' : '一键复制配对链接'}
                    variant="accent"
                    size="sm"
                    icon={
                      copiedKey === 'uri' ? (
                        <Check size={14} color="#FFFFFF" />
                      ) : (
                        <Copy size={14} color="#FFFFFF" />
                      )
                    }
                    onPress={() =>
                      void handleCopy(
                        pairingOffer.uri,
                        'uri',
                        '配对链接已复制到剪贴板',
                      )
                    }
                    style={{ flex: 2 }}
                  />
                  <PrimaryButton
                    label="刷新"
                    variant="secondary"
                    size="sm"
                    disabled={pairingOfferQuery.isFetching}
                    onPress={() => void pairingOfferQuery.refetch()}
                    style={{ flex: 1 }}
                  />
                </View>

                <View style={styles.inlineRow}>
                  <ShieldCheck size={13} color={colors.statusDotOnline} />
                  <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                    安全策略：
                    {pairingOffer.mode === 'relay'
                      ? pairingOffer.security_mode === 'protected'
                        ? 'Noise_NK 端到端加密中转'
                        : '兼容模式中转'
                      : '局域网直连'}
                  </Text>
                </View>
              </View>
            ) : null}
          </SurfaceCard>
        </View>
      )}

      <ConfirmDialog
        visible={confirmRotateOpen}
        destructive
        loading={rotateIdentityMutation.isPending}
        title="确认重置配对密钥与服务端身份"
        description="重置后将重新生成 Server ID 与 X25519 静态密钥对，所有已通过 Relay 连接的设备将被立即断开，之前导出的配对链接将全部失效，需重新配对。"
        confirmLabel="确认重置密钥"
        onCancel={() => setConfirmRotateOpen(false)}
        onConfirm={() => rotateIdentityMutation.mutate()}
      />
    </SurfaceCard>
  );
}

const styles = StyleSheet.create({
  rootCard: {
    gap: 12,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
  },
  refreshBtn: {
    width: 36,
    height: 36,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionsWrap: {
    gap: 12,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  endpointHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  tlsChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  warnNote: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  actionRow: {
    flexDirection: 'row',
    gap: 8,
  },
  identityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  copyChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  uriBox: {
    borderWidth: 1,
    padding: 10,
  },
});
