import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  CheckCircle2,
  Lock,
  Radio,
  Server,
  ShieldCheck,
  Wifi,
} from 'lucide-react-native';
import { FormField, PillBadge, PrimaryButton, SurfaceCard } from '@/components/ui';
import { toast } from '@/components/common';
import { useHostStore } from '@/stores';
import { useTheme } from '@/theme';
import { transportManager } from '@/transport/TransportManager';
import {
  validateHostProfileDraft,
  type HostProfileDraftInput,
} from '@/transport/pairing';
import type {
  ConnectionMode,
  ConnectionTestResult,
  HostProfile,
  HostProfileSecrets,
} from '@/transport/types';

export interface HostProfileEditorDraft extends HostProfileDraftInput {
  /** 正在编辑的已有档案 ID；为空表示新建档案 */
  editingProfileId?: string | null;
}

export interface HostProfileEditorProps {
  /** 外部注入的草稿（如扫码配对、剪贴板粘贴或编辑已有档案回填） */
  draft: HostProfileEditorDraft;
  /** 草稿内容变更版本号，递增时强制覆盖内部表单态 */
  draftVersion: number;
  /** 保存并激活成功后的回调 */
  onSaved: (profile: HostProfile) => void;
  /** 取消编辑已有档案的回调 */
  onCancelEdit?: () => void;
}

/**
 * 双模式主机连接档案表单编辑器：
 * - 支持「直连后端 (Direct)」与「Relay 中转 (Relay)」无缝分段切换；
 * - 提交前严格调用 validateHostProfileDraft 进行字段级校验，再经 transportManager.testConnection 执行真实握手与鉴权探测；
 * - 探测通过后将配置持久化至 MMKV、将敏感凭据写入 SecureStore 并立即激活连接。
 */
export function HostProfileEditor({
  draft,
  draftVersion,
  onSaved,
  onCancelEdit,
}: HostProfileEditorProps) {
  const { colors, radii, spacing } = useTheme();
  const addProfile = useHostStore((s) => s.addProfile);
  const updateProfile = useHostStore((s) => s.updateProfile);
  const setActiveProfile = useHostStore((s) => s.setActiveProfile);

  const [mode, setMode] = useState<ConnectionMode>(draft.mode);
  const [name, setName] = useState(draft.name ?? '');
  const [directBaseUrl, setDirectBaseUrl] = useState(draft.directBaseUrl ?? '');
  const [relayEndpoint, setRelayEndpoint] = useState(draft.relayEndpoint ?? '');
  const [relayServerId, setRelayServerId] = useState(draft.relayServerId ?? '');
  const [daemonPublicKeyB64, setDaemonPublicKeyB64] = useState(
    draft.daemonPublicKeyB64 ?? '',
  );
  const [relayAuthSecret, setRelayAuthSecret] = useState(
    draft.relayAuthSecret ?? '',
  );
  const [authToken, setAuthToken] = useState(draft.authToken ?? '');

  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);

  // 当外部通过扫码、粘贴链接或点击编辑回填草稿时，同步覆盖表单状态
  useEffect(() => {
    setMode(draft.mode);
    setName(draft.name ?? '');
    setDirectBaseUrl(draft.directBaseUrl ?? '');
    setRelayEndpoint(draft.relayEndpoint ?? '');
    setRelayServerId(draft.relayServerId ?? '');
    setDaemonPublicKeyB64(draft.daemonPublicKeyB64 ?? '');
    setRelayAuthSecret(draft.relayAuthSecret ?? '');
    setAuthToken(draft.authToken ?? '');
    setFieldErrors({});
    setTestResult(null);
  }, [draft, draftVersion]);

  const isEditing = Boolean(draft.editingProfileId);

  const handleSelectMode = (nextMode: ConnectionMode) => {
    if (nextMode === mode) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    setMode(nextMode);
    setFieldErrors({});
    setTestResult(null);
  };

  const clearFieldError = (key: string) => {
    setFieldErrors((prev) => {
      if (!(key in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleTestAndSave = async () => {
    if (testing) {
      return;
    }

    const minimumSecurity = draft.minimumSecurity ?? 'protected';
    const validation = validateHostProfileDraft({
      name,
      mode,
      directBaseUrl,
      relayEndpoint,
      relayServerId,
      daemonPublicKeyB64,
      minimumSecurity,
      relayAuthSecret,
      authToken,
    });

    if (!validation.valid || !validation.normalized) {
      setFieldErrors(validation.errors);
      setTestResult(null);
      const firstErr = Object.values(validation.errors)[0];
      if (firstErr) {
        toast.warn(firstErr);
      }
      return;
    }

    setFieldErrors({});
    setTestResult(null);
    setTesting(true);

    const normalized = validation.normalized;
    const secrets: HostProfileSecrets = {
      authToken: authToken.trim() || undefined,
      relayAuthSecret: relayAuthSecret.trim() || undefined,
    };

    const probeProfile: HostProfile = {
      id: draft.editingProfileId || 'probe-draft',
      name: normalized.name,
      mode: normalized.mode,
      directBaseUrl: normalized.directBaseUrl,
      relayEndpoint: normalized.relayEndpoint,
      relayServerId: normalized.relayServerId,
      daemonPublicKeyB64: normalized.daemonPublicKeyB64,
      minimumSecurity: normalized.minimumSecurity,
      hasAuthToken: Boolean(secrets.authToken),
      hasRelayAuthSecret: Boolean(secrets.relayAuthSecret),
    };

    try {
      const result = await transportManager.testConnection(probeProfile, secrets);
      setTestResult(result);

      if (!result.ok) {
        toast.error(result.errorMessage || '连接探测失败，请检查配置参数');
        return;
      }

      let savedProfile: HostProfile | null = null;
      if (draft.editingProfileId) {
        savedProfile = await updateProfile(
          draft.editingProfileId,
          {
            name: normalized.name,
            mode: normalized.mode,
            directBaseUrl: normalized.directBaseUrl,
            relayEndpoint: normalized.relayEndpoint,
            relayServerId: normalized.relayServerId,
            daemonPublicKeyB64: normalized.daemonPublicKeyB64,
            minimumSecurity: normalized.minimumSecurity,
          },
          secrets,
        );
        if (savedProfile) {
          await setActiveProfile(savedProfile.id, { autoConnect: true });
        }
      } else {
        savedProfile = await addProfile(
          {
            name: normalized.name,
            mode: normalized.mode,
            directBaseUrl: normalized.directBaseUrl,
            relayEndpoint: normalized.relayEndpoint,
            relayServerId: normalized.relayServerId,
            daemonPublicKeyB64: normalized.daemonPublicKeyB64,
            minimumSecurity: normalized.minimumSecurity,
          },
          secrets,
          { activate: true },
        );
      }

      if (savedProfile) {
        const countLabel =
          typeof result.cardCount === 'number'
            ? `，发现 ${result.cardCount} 张角色卡`
            : '';
        toast.success(`连接成功（${result.latencyMs}ms${countLabel}）`);
        onSaved(savedProfile);
      }
    } catch (err) {
      const message =
        err instanceof Error && err.message ? err.message : '保存连接配置失败';
      setTestResult({
        ok: false,
        latencyMs: 0,
        errorMessage: message,
      });
      toast.error(message);
    } finally {
      setTesting(false);
    }
  };

  return (
    <SurfaceCard variant="card" style={styles.card}>
      {/* 标题与编辑状态提示 */}
      <View style={styles.sectionHeader}>
        <View style={styles.headerTitleRow}>
          <Server size={16} color={colors.accent} />
          <Text
            style={{
              fontSize: 15.5,
              fontWeight: '600',
              color: colors.foreground,
            }}
          >
            {isEditing ? '编辑主机连接档案' : '配置后端主机连接'}
          </Text>
        </View>
        {isEditing && onCancelEdit ? (
          <Pressable
            onPress={onCancelEdit}
            accessibilityRole="button"
            accessibilityLabel="取消编辑档案"
            style={styles.cancelEditBtn}
          >
            <Text style={{ fontSize: 12.5, fontWeight: '500', color: colors.accent }}>
              取消编辑
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* 双模式分段切换器（提供语义 testID 便于 UI 自动化） */}
      <View
        style={[
          styles.modeTrack,
          {
            backgroundColor: colors.sidebar,
            borderColor: colors.borderSubtle,
            borderRadius: radii.card,
          },
        ]}
      >
        <Pressable
          testID="connect-mode-direct"
          accessibilityRole="tab"
          accessibilityState={{ selected: mode === 'direct' }}
          accessibilityLabel="直连后端模式"
          onPress={() => handleSelectMode('direct')}
          style={[
            styles.modeTab,
            {
              borderRadius: radii.md,
              backgroundColor:
                mode === 'direct' ? colors.background : 'transparent',
              borderColor: mode === 'direct' ? colors.border : 'transparent',
              borderWidth: mode === 'direct' ? StyleSheet.hairlineWidth * 2 : 0,
            },
          ]}
        >
          <Wifi
            size={14}
            color={mode === 'direct' ? colors.accent : colors.foregroundMuted}
          />
          <Text
            numberOfLines={1}
            style={{
              fontSize: 13.5,
              fontWeight: mode === 'direct' ? '600' : '500',
              color:
                mode === 'direct' ? colors.foreground : colors.foregroundMuted,
            }}
          >
            直连后端 (Direct)
          </Text>
        </Pressable>

        <Pressable
          testID="connect-mode-relay"
          accessibilityRole="tab"
          accessibilityState={{ selected: mode !== 'direct' }}
          accessibilityLabel="Relay 中转模式"
          onPress={() => handleSelectMode('relay')}
          style={[
            styles.modeTab,
            {
              borderRadius: radii.md,
              backgroundColor:
                mode !== 'direct' ? colors.background : 'transparent',
              borderColor: mode !== 'direct' ? colors.border : 'transparent',
              borderWidth: mode !== 'direct' ? StyleSheet.hairlineWidth * 2 : 0,
            },
          ]}
        >
          <Radio
            size={14}
            color={mode !== 'direct' ? colors.accent : colors.foregroundMuted}
          />
          <Text
            numberOfLines={1}
            style={{
              fontSize: 13.5,
              fontWeight: mode !== 'direct' ? '600' : '500',
              color:
                mode !== 'direct' ? colors.foreground : colors.foregroundMuted,
            }}
          >
            Relay 中转 (Relay)
          </Text>
        </Pressable>
      </View>

      {/* 表单字段区 */}
      <View style={{ gap: spacing.md, marginTop: spacing.md }}>
        <FormField
          testID="connect-name-input"
          label="档案名称"
          placeholder={
            mode === 'direct'
              ? '例如：家用主机 (局域网)'
              : '例如：家用主机 (外网中转)'
          }
          value={name}
          onChangeText={setName}
          autoCapitalize="none"
          autoCorrect={false}
        />

        {mode === 'direct' ? (
          <FormField
            testID="connect-direct-url-input"
            label="后端服务地址"
            required
            monospace
            placeholder="http://192.168.1.100:8000"
            hint="支持局域网 HTTP 明文或公网 HTTPS 地址，无需填写 /api 路径"
            value={directBaseUrl}
            error={fieldErrors.directBaseUrl}
            onChangeText={(text) => {
              setDirectBaseUrl(text);
              clearFieldError('directBaseUrl');
            }}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
          />
        ) : (
          <>
            <FormField
              testID="connect-relay-endpoint-input"
              label="Relay 中转地址"
              required
              monospace
              placeholder="wss://relay.example.com"
              hint="支持 wss:// 加密中转或局域网 ws:// 调试节点"
              value={relayEndpoint}
              error={fieldErrors.relayEndpoint}
              onChangeText={(text) => {
                setRelayEndpoint(text);
                clearFieldError('relayEndpoint');
              }}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
            />

            <FormField
              testID="connect-relay-sid-input"
              label="后端 Server ID"
              required
              monospace
              placeholder="srv_9d81f03a7c2b4e19a650c812"
              value={relayServerId}
              error={fieldErrors.relayServerId}
              onChangeText={(text) => {
                setRelayServerId(text);
                clearFieldError('relayServerId');
              }}
              autoCapitalize="none"
              autoCorrect={false}
            />

            <FormField
              testID="connect-relay-pk-input"
              label="后端静态公钥 (X25519 Base64)"
              required
              monospace
              placeholder="44 位标准 Base64 公钥"
              hint="用于 Noise_NK 双向加密握手校验后端身份，防止中间人劫持"
              value={daemonPublicKeyB64}
              error={fieldErrors.daemonPublicKeyB64}
              onChangeText={(text) => {
                setDaemonPublicKeyB64(text);
                clearFieldError('daemonPublicKeyB64');
              }}
              autoCapitalize="none"
              autoCorrect={false}
            />

            <FormField
              testID="connect-relay-secret-input"
              label="Relay 节点接入密钥（可选）"
              monospace
              passwordToggle
              placeholder="对应配对链接中的 rsec 参数，公共节点留空"
              value={relayAuthSecret}
              onChangeText={setRelayAuthSecret}
              autoCapitalize="none"
              autoCorrect={false}
            />

            {/* 安全策略锁定徽标卡片 */}
            <View
              style={[
                styles.securityBanner,
                {
                  backgroundColor: colors.statusDotOnlineSoft,
                  borderColor: colors.statusDotOnline,
                  borderRadius: radii.md,
                },
              ]}
            >
              <ShieldCheck size={16} color={colors.statusDotOnline} />
              <View style={styles.securityTextCol}>
                <View style={styles.securityTitleRow}>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: '600',
                      color: colors.foreground,
                    }}
                  >
                    传输安全策略
                  </Text>
                  <PillBadge
                    label={
                      (draft.minimumSecurity ?? 'protected') === 'protected'
                        ? 'Noise_NK Protected'
                        : 'Legacy 兼容'
                    }
                    tone="online"
                    icon={<Lock size={11} color={colors.statusDotOnline} />}
                  />
                </View>
                <Text
                  style={{
                    fontSize: 12,
                    lineHeight: 17,
                    color: colors.foregroundMuted,
                    marginTop: 2,
                  }}
                >
                  所有对话、文件与媒体分块均经端到端加密隧道传输，中转节点无法解密明文。
                </Text>
              </View>
            </View>
          </>
        )}

        <FormField
          testID="connect-auth-token-input"
          label="访问令牌 (Auth Token)"
          monospace
          passwordToggle
          placeholder="若后端已设置 RP_AUTH_TOKEN 请在此填写"
          hint="凭据将存入 Android Keystore 硬件安全存储"
          value={authToken}
          onChangeText={setAuthToken}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </View>

      {/* 连接探测诊断结果 */}
      {testResult ? (
        <View
          testID="connect-diagnostic-box"
          style={[
            styles.diagBox,
            {
              marginTop: spacing.md,
              borderRadius: radii.md,
              backgroundColor: testResult.ok
                ? colors.statusDotOnlineSoft
                : colors.dangerSoft,
              borderColor: testResult.ok
                ? colors.statusDotOnline
                : colors.danger,
            },
          ]}
        >
          {testResult.ok ? (
            <CheckCircle2 size={17} color={colors.statusDotOnline} />
          ) : (
            <AlertCircle size={17} color={colors.danger} />
          )}
          <View style={{ flex: 1 }}>
            <Text
              style={{
                fontSize: 13.5,
                fontWeight: '600',
                color: testResult.ok ? colors.statusDotOnline : colors.danger,
              }}
            >
              {testResult.ok
                ? `连接测试通过（耗时 ${testResult.latencyMs}ms）`
                : '连接探测未通过'}
            </Text>
            {!testResult.ok && testResult.errorMessage ? (
              <Text
                style={{
                  marginTop: 3,
                  fontSize: 12.5,
                  lineHeight: 18,
                  color: colors.foreground,
                }}
              >
                {testResult.errorMessage}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* 底部主操作按钮 */}
      <View style={{ marginTop: spacing.lg }}>
        <PrimaryButton
          testID="connect-test-save-btn"
          label={testing ? '正在握手探测...' : '测试连接并保存'}
          variant="primary"
          size="lg"
          fullWidth
          loading={testing}
          onPress={() => void handleTestAndSave()}
        />
      </View>
    </SurfaceCard>
  );
}

const styles = StyleSheet.create({
  card: {
    width: '100%',
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  headerTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  cancelEditBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  modeTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 3,
    gap: 4,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  modeTab: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 40,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  securityBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 12,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  securityTextCol: {
    flex: 1,
  },
  securityTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 6,
  },
  diagBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 12,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
});
