import React, { useCallback, useEffect, useState } from 'react';
import {
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  ArrowLeft,
  Check,
  ClipboardPaste,
  KeyRound,
  Pencil,
  QrCode,
  Radio,
  Trash2,
  Wifi,
} from 'lucide-react-native';
import {
  HostProfileEditor,
  QRScannerModal,
  type HostProfileEditorDraft,
} from '@/components/connection';
import {
  BottomSheetModal,
  FormField,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
import { ConfirmDialog, toast } from '@/components/common';
import { formatRelativeTime } from '@/lib/utils';
import { useHostStore, useUIStore } from '@/stores';
import { useTheme } from '@/theme';
import { parsePairingUri } from '@/transport/pairing';
import type { HostProfile } from '@/transport/types';

const APP_ICON = require('../../assets/icon.png');

function createEmptyDraft(): HostProfileEditorDraft {
  return {
    editingProfileId: null,
    mode: 'direct',
    name: '',
    directBaseUrl: '',
    relayEndpoint: '',
    relayServerId: '',
    daemonPublicKeyB64: '',
    minimumSecurity: 'protected',
    relayAuthSecret: '',
    authToken: '',
  };
}

function getProfileEndpointPreview(profile: HostProfile): string {
  if (profile.directBaseUrl && !profile.relayServerId) {
    return profile.directBaseUrl;
  }
  if (profile.relayEndpoint && profile.relayServerId) {
    return `${profile.relayEndpoint} · ${profile.relayServerId}`;
  }
  return profile.directBaseUrl || profile.relayEndpoint || '-';
}

/**
 * 首次连接向导、扫码配对与多主机连接档案管理页（/connect）：
 * - 支持扫码快速配对（expo-camera）与从剪贴板一键粘贴解析 traveler://pair?... 链接；
 * - 支持深度链接参数 ?uri=... 自动回填，以及 ?editId=... 加载编辑已有档案；
 * - 支持 Direct 直连与 Relay 端到端加密中转两种模式无缝保存、测试与切换。
 */
export default function ConnectScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ uri?: string; editId?: string }>();
  const insets = useSafeAreaInsets();
  const { colors, radii, spacing, touchTarget, typography } = useTheme();

  const profiles = useHostStore((s) => s.profiles);
  const activeProfileId = useHostStore((s) => s.activeProfileId);
  const getProfileSecrets = useHostStore((s) => s.getProfileSecrets);
  const setActiveProfile = useHostStore((s) => s.setActiveProfile);
  const removeProfile = useHostStore((s) => s.removeProfile);
  const setHasCompletedOnboarding = useUIStore(
    (s) => s.setHasCompletedOnboarding,
  );

  const [draft, setDraft] = useState<HostProfileEditorDraft>(() =>
    createEmptyDraft(),
  );
  const [draftVersion, setDraftVersion] = useState(0);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [tokenPromptOpen, setTokenPromptOpen] = useState(false);
  const [tokenPromptSource, setTokenPromptSource] = useState('');
  const [tokenPromptValue, setTokenPromptValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<HostProfile | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [activatingId, setActivatingId] = useState<string | null>(null);

  const applyPairingUri = useCallback((rawUri: string, sourceLabel: string) => {
    try {
      const parsed = parsePairingUri(rawUri);
      setDraft({
        editingProfileId: null,
        mode: parsed.mode,
        name: parsed.name,
        directBaseUrl: parsed.directBaseUrl ?? '',
        relayEndpoint: parsed.relayEndpoint ?? '',
        relayServerId: parsed.relayServerId ?? '',
        daemonPublicKeyB64: parsed.daemonPublicKeyB64 ?? '',
        minimumSecurity: parsed.minimumSecurity,
        relayAuthSecret: parsed.relayAuthSecret ?? '',
        authToken: parsed.authToken ?? '',
      });
      setDraftVersion((v) => v + 1);
      if (!parsed.authToken) {
        // 配对码默认不含业务访问令牌时，自动弹出极简令牌引导框完成最后一步认证
        setTokenPromptSource(sourceLabel);
        setTokenPromptValue('');
        setTokenPromptOpen(true);
        toast.info(`已从${sourceLabel}导入连接参数，如需鉴权请输入访问令牌`);
      } else {
        toast.success(`已从${sourceLabel}自动填充连接参数，请点击测试并保存`);
      }
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : '配对链接格式无效';
      toast.error(msg);
    }
  }, []);

  const handleConfirmTokenPrompt = useCallback(() => {
    const trimmed = tokenPromptValue.trim();
    setDraft((prev) => ({ ...prev, authToken: trimmed }));
    setDraftVersion((v) => v + 1);
    setTokenPromptOpen(false);
    if (trimmed) {
      toast.success('已填入访问令牌，请点击「测试连接并保存」');
    } else {
      toast.info('已按免密模式保留空白令牌，请点击「测试连接并保存」');
    }
  }, [tokenPromptValue]);

  // 处理深度链接传入的 ?uri=...
  useEffect(() => {
    const rawUri = typeof params.uri === 'string' ? params.uri.trim() : '';
    if (!rawUri) {
      return;
    }
    applyPairingUri(rawUri, '深度链接');
  }, [params.uri, applyPairingUri]);

  // 处理外部传入的 ?editId=...
  const loadProfileForEdit = useCallback(
    async (profile: HostProfile) => {
      try {
        const secrets = await getProfileSecrets(profile.id);
        setDraft({
          editingProfileId: profile.id,
          mode: profile.mode,
          name: profile.name,
          directBaseUrl: profile.directBaseUrl ?? '',
          relayEndpoint: profile.relayEndpoint ?? '',
          relayServerId: profile.relayServerId ?? '',
          daemonPublicKeyB64: profile.daemonPublicKeyB64 ?? '',
          minimumSecurity: profile.minimumSecurity ?? 'protected',
          relayAuthSecret: secrets.relayAuthSecret ?? '',
          authToken: secrets.authToken ?? '',
        });
        setDraftVersion((v) => v + 1);
        toast.info(`已载入档案「${profile.name}」用于编辑`);
      } catch {
        toast.error('读取安全存储凭据失败');
      }
    },
    [getProfileSecrets],
  );

  useEffect(() => {
    const editId =
      typeof params.editId === 'string' ? params.editId.trim() : '';
    if (!editId) {
      return;
    }
    const target = profiles.find((p) => p.id === editId);
    if (target) {
      void loadProfileForEdit(target);
    }
  }, [params.editId, profiles, loadProfileForEdit]);

  const handlePastePairingUri = async () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      const clipText = (await Clipboard.getStringAsync()).trim();
      if (!clipText) {
        toast.warn('剪贴板为空，请先在 Web 端复制配对链接');
        return;
      }
      applyPairingUri(clipText, '剪贴板');
    } catch {
      toast.error('读取系统剪贴板失败');
    }
  };

  const handleSavedProfile = useCallback(
    (_profile: HostProfile) => {
      setHasCompletedOnboarding(true);
      router.replace('/(drawer)');
    },
    [router, setHasCompletedOnboarding],
  );

  const handleActivateSavedProfile = async (profile: HostProfile) => {
    if (activatingId) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    setActivatingId(profile.id);
    try {
      await setActiveProfile(profile.id, { autoConnect: true });
      setHasCompletedOnboarding(true);
      toast.success(`已切换至「${profile.name}」`);
      router.replace('/(drawer)');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '连接主机失败';
      toast.error(msg);
    } finally {
      setActivatingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) {
      return;
    }
    setDeleting(true);
    try {
      const removedId = deleteTarget.id;
      await removeProfile(removedId);
      if (draft.editingProfileId === removedId) {
        setDraft(createEmptyDraft());
        setDraftVersion((v) => v + 1);
      }
      toast.success(`已删除档案「${deleteTarget.name}」`);
      setDeleteTarget(null);
    } catch {
      toast.error('删除主机档案失败');
    } finally {
      setDeleting(false);
    }
  };

  const canGoBack = profiles.length > 0 && router.canGoBack();

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <KeyboardAwareScrollView
        style={styles.flex}
        bottomOffset={24}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingTop: insets.top + spacing.md,
          paddingBottom: insets.bottom + spacing.xxxl,
          paddingHorizontal: spacing.lg,
          gap: spacing.lg,
        }}
      >
          {/* 顶部导航与品牌头 */}
          <View style={styles.headerRow}>
            {canGoBack ? (
              <Pressable
                testID="connect-back-btn"
                accessibilityRole="button"
                accessibilityLabel="返回上一页"
                hitSlop={touchTarget.hitSlop}
                onPress={() => router.back()}
                style={({ pressed }) => [
                  styles.backBtn,
                  {
                    backgroundColor: pressed
                      ? colors.surfaceActive
                      : colors.sidebar,
                    borderColor: colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <ArrowLeft size={19} color={colors.foreground} />
              </Pressable>
            ) : (
              <View
                style={[
                  styles.brandBadge,
                  {
                    borderColor: colors.border,
                    borderRadius: radii.card,
                  },
                ]}
              >
                <Image
                  source={APP_ICON}
                  style={styles.brandBadgeImage}
                  resizeMode="cover"
                />
              </View>
            )}

            <View style={styles.headerTextBox}>
              <Text style={[typography.heading, { color: colors.foreground }]}>
                连接 Traveler 后端
              </Text>
              <Text
                style={{
                  marginTop: 2,
                  fontSize: 13.5,
                  lineHeight: 19,
                  color: colors.foregroundMuted,
                }}
              >
                支持局域网高速直连或 Noise_NK 端到端加密中转
              </Text>
            </View>
          </View>

          {/* 快捷配对操作区：扫码 + 剪贴板粘贴 */}
          <View style={styles.quickActionsRow}>
            <PrimaryButton
              testID="connect-scan-btn"
              label="扫码快速配对"
              variant="accent"
              size="md"
              icon={<QrCode size={16} color="#FFFFFF" />}
              onPress={() => setScannerOpen(true)}
              style={styles.quickActionBtn}
            />
            <PrimaryButton
              testID="connect-paste-btn"
              label="粘贴配对链接"
              variant="secondary"
              size="md"
              icon={<ClipboardPaste size={16} color={colors.foreground} />}
              onPress={() => void handlePastePairingUri()}
              style={styles.quickActionBtn}
            />
          </View>

          {/* 主机连接表单编辑器 */}
          <HostProfileEditor
            draft={draft}
            draftVersion={draftVersion}
            onSaved={handleSavedProfile}
            onCancelEdit={() => {
              setDraft(createEmptyDraft());
              setDraftVersion((v) => v + 1);
            }}
          />

          {/* 已保存主机档案列表 */}
          {profiles.length > 0 ? (
            <View style={{ gap: spacing.sm }}>
              <View style={styles.listHeaderRow}>
                <Text
                  style={[
                    typography.sectionTitle,
                    { color: colors.foreground },
                  ]}
                >
                  已保存的主机档案（{profiles.length}）
                </Text>
                <Text
                  style={{ fontSize: 12, color: colors.foregroundMuted }}
                >
                  点击可快速切换
                </Text>
              </View>

              {profiles.map((profile) => {
                const isActive = profile.id === activeProfileId;
                const isDirectCard = profile.mode === 'direct';
                const isActivating = activatingId === profile.id;

                return (
                  <SurfaceCard
                    key={profile.id}
                    variant={isActive ? 'accent' : 'card'}
                    padded={false}
                    style={styles.savedCard}
                  >
                    <Pressable
                      testID={`connect-profile-item-${profile.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`切换并连接主机 ${profile.name}`}
                      disabled={Boolean(activatingId)}
                      onPress={() => void handleActivateSavedProfile(profile)}
                      style={({ pressed }) => [
                        styles.savedCardMain,
                        {
                          opacity: isActivating ? 0.65 : pressed ? 0.85 : 1,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.savedIconBox,
                          {
                            backgroundColor: isActive
                              ? colors.background
                              : colors.sidebar,
                            borderRadius: radii.md,
                          },
                        ]}
                      >
                        {isDirectCard ? (
                          <Wifi size={16} color={colors.accent} />
                        ) : (
                          <Radio size={16} color={colors.accent} />
                        )}
                      </View>

                      <View style={styles.savedInfoCol}>
                        <View style={styles.savedNameRow}>
                          <Text
                            numberOfLines={1}
                            style={{
                              flexShrink: 1,
                              fontSize: 14.5,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            {profile.name}
                          </Text>
                          <PillBadge
                            label={isDirectCard ? 'Direct' : 'Relay'}
                            tone={isDirectCard ? 'neutral' : 'accent'}
                          />
                          {isActive ? (
                            <PillBadge
                              label="当前活跃"
                              tone="online"
                              icon={<Check size={10} color={colors.statusDotOnline} />}
                            />
                          ) : null}
                        </View>
                        <Text
                          numberOfLines={1}
                          style={{
                            marginTop: 3,
                            fontSize: 12,
                            color: colors.foregroundMuted,
                            fontFamily: 'monospace',
                          }}
                        >
                          {getProfileEndpointPreview(profile)}
                        </Text>
                        {profile.lastConnectedAt ? (
                          <Text
                            style={{
                              marginTop: 2,
                              fontSize: 11,
                              color: colors.foregroundExtraMuted,
                            }}
                          >
                            最近连接：{formatRelativeTime(profile.lastConnectedAt)}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>

                    <View
                      style={[
                        styles.savedCardActions,
                        { borderTopColor: colors.borderSubtle },
                      ]}
                    >
                      <Pressable
                        testID={`connect-profile-edit-${profile.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`编辑主机 ${profile.name}`}
                        onPress={() => void loadProfileForEdit(profile)}
                        style={({ pressed }) => [
                          styles.inlineActionBtn,
                          pressed && { opacity: 0.7 },
                        ]}
                      >
                        <Pencil size={14} color={colors.foregroundMuted} />
                        <Text
                          style={{
                            fontSize: 12.5,
                            fontWeight: '500',
                            color: colors.foreground,
                          }}
                        >
                          编辑
                        </Text>
                      </Pressable>

                      <View
                        style={[
                          styles.actionDivider,
                          { backgroundColor: colors.borderSubtle },
                        ]}
                      />

                      <Pressable
                        testID={`connect-profile-delete-${profile.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`删除主机 ${profile.name}`}
                        onPress={() => setDeleteTarget(profile)}
                        style={({ pressed }) => [
                          styles.inlineActionBtn,
                          pressed && { opacity: 0.7 },
                        ]}
                      >
                        <Trash2 size={14} color={colors.danger} />
                        <Text
                          style={{
                            fontSize: 12.5,
                            fontWeight: '500',
                            color: colors.danger,
                          }}
                        >
                          删除
                        </Text>
                      </Pressable>
                    </View>
                  </SurfaceCard>
                );
              })}
            </View>
          ) : null}
      </KeyboardAwareScrollView>

      {/* 未携带 token 配对导入时的访问令牌极简引导抽屉 */}
      <BottomSheetModal
        testID="connect-token-prompt-sheet"
        visible={tokenPromptOpen}
        onClose={() => setTokenPromptOpen(false)}
        title="请输入访问令牌"
        subtitle={`已从${tokenPromptSource || '配对码'}导入连接参数。若后端启用了 RP_AUTH_TOKEN，请在此补充；免密模式可直接跳过。`}
        maxHeightRatio={0.55}
        footer={
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <PrimaryButton
              label="免密跳过"
              variant="secondary"
              size="md"
              onPress={() => {
                setTokenPromptOpen(false);
                toast.info('已保留免密模式，请点击「测试连接并保存」');
              }}
              style={{ flex: 1 }}
            />
            <PrimaryButton
              testID="connect-token-prompt-confirm"
              label="填入令牌"
              variant="primary"
              size="md"
              icon={<KeyRound size={15} color={colors.primaryFg} />}
              onPress={handleConfirmTokenPrompt}
              style={{ flex: 1.5 }}
            />
          </View>
        }
      >
        <FormField
          label="访问令牌（RP_AUTH_TOKEN）"
          placeholder="请输入后端访问令牌，留空代表免密访问"
          value={tokenPromptValue}
          onChangeText={setTokenPromptValue}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus
        />
      </BottomSheetModal>

      {/* 扫码配对全屏模态框 */}
      <QRScannerModal
        visible={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanned={(raw) => {
          setScannerOpen(false);
          applyPairingUri(raw, '二维码');
        }}
      />

      {/* 删除主机档案确认弹窗 */}
      <ConfirmDialog
        visible={Boolean(deleteTarget)}
        title={
          deleteTarget ? `删除主机「${deleteTarget.name}」？` : '删除主机档案？'
        }
        description="将同时清除本地安全存储中的访问令牌与节点接入密钥，此操作不可撤销。"
        confirmLabel="确认删除"
        destructive
        loading={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  backBtn: {
    width: 44,
    height: 44,
    borderWidth: StyleSheet.hairlineWidth * 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandBadge: {
    width: 44,
    height: 44,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
  },
  brandBadgeImage: {
    width: '100%',
    height: '100%',
  },
  headerTextBox: {
    flex: 1,
    minWidth: 0,
  },
  quickActionsRow: {
    flexDirection: 'row',
    gap: 10,
  },
  quickActionBtn: {
    flex: 1,
  },
  listHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  savedCard: {
    overflow: 'hidden',
  },
  savedCardMain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
  },
  savedIconBox: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  savedInfoCol: {
    flex: 1,
    minWidth: 0,
  },
  savedNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  savedCardActions: {
    flexDirection: 'row',
    alignItems: 'center',
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
  inlineActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 40,
  },
  actionDivider: {
    width: StyleSheet.hairlineWidth * 2,
    height: 20,
  },
});
