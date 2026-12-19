import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  Check,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Wifi,
} from 'lucide-react-native';
import {
  BottomSheetModal,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
import { ConnectionStatusPill, toast } from '@/components/common';
import { formatRelativeTime } from '@/lib/utils';
import { useHostStore } from '@/stores';
import { useTheme } from '@/theme';
import { transportManager } from '@/transport/TransportManager';
import type { HostProfile } from '@/transport/types';

export interface HostSwitcherSheetProps {
  visible: boolean;
  onClose: () => void;
  /** 点击「管理或新增连接」跳转至 /connect 页面 */
  onOpenConnectPage: () => void;
  /** 可选同步触发回调 */
  onManualSync?: () => void;
}

function getProfileSubtitle(profile: HostProfile): string {
  if (profile.directBaseUrl && !profile.relayServerId) {
    return profile.directBaseUrl;
  }
  if (profile.relayEndpoint && profile.relayServerId) {
    return `${profile.relayEndpoint} · ${profile.relayServerId}`;
  }
  return profile.directBaseUrl || profile.relayEndpoint || '未填写地址';
}

/**
 * 主机快速切换与连接控制底部面板：
 * 供左侧导航抽屉底部 ConnectionStatusPill 点击呼出，支持一键重连同步与已保存档案间毫秒级切换。
 */
export function HostSwitcherSheet({
  visible,
  onClose,
  onOpenConnectPage,
  onManualSync,
}: HostSwitcherSheetProps) {
  const { colors, radii, spacing } = useTheme();
  const profiles = useHostStore((s) => s.profiles);
  const activeProfileId = useHostStore((s) => s.activeProfileId);
  const connectionStatus = useHostStore((s) => s.connectionStatus);
  const lastError = useHostStore((s) => s.lastError);
  const setActiveProfile = useHostStore((s) => s.setActiveProfile);

  const [switchingId, setSwitchingId] = useState<string | null>(null);

  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) ?? null;

  const handleReconnect = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    transportManager.reconnectNow();
    onManualSync?.();
    toast.info('正在重新连接并同步离线事件...');
    onClose();
  };

  const handleSwitchProfile = async (profile: HostProfile) => {
    if (switchingId) {
      return;
    }
    if (profile.id === activeProfileId && connectionStatus === 'connected') {
      onClose();
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    setSwitchingId(profile.id);
    try {
      await setActiveProfile(profile.id, { autoConnect: true });
      toast.success(`已切换至「${profile.name}」`);
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '切换主机失败';
      toast.error(msg);
    } finally {
      setSwitchingId(null);
    }
  };

  return (
    <BottomSheetModal
      testID="host-switcher-sheet"
      visible={visible}
      onClose={onClose}
      title="主机连接与切换"
      subtitle="在直连后端与加密中转档案间随时切换"
      footer={
        <PrimaryButton
          testID="host-switcher-manage-btn"
          label="新增或管理主机档案"
          variant="primary"
          fullWidth
          icon={<Plus size={16} color={colors.primaryFg} />}
          onPress={() => {
            onClose();
            onOpenConnectPage();
          }}
        />
      }
    >
      {/* 当前连接健康度与一键重连 */}
      <SurfaceCard variant="card" style={{ marginBottom: spacing.md }}>
        <View style={styles.statusHeader}>
          <ConnectionStatusPill
            status={connectionStatus}
            mode={activeProfile?.mode ?? 'direct'}
          />
          <PrimaryButton
            testID="host-switcher-reconnect-btn"
            label="立即重连"
            variant="secondary"
            size="sm"
            pill
            icon={<RefreshCw size={13} color={colors.foreground} />}
            onPress={handleReconnect}
          />
        </View>

        {activeProfile ? (
          <Text
            numberOfLines={1}
            style={{
              marginTop: spacing.sm,
              fontSize: 12.5,
              color: colors.foregroundMuted,
            }}
          >
            当前活跃：{activeProfile.name}（{getProfileSubtitle(activeProfile)}）
          </Text>
        ) : null}

        {lastError ? (
          <Text
            style={{
              marginTop: spacing.xs,
              fontSize: 12,
              lineHeight: 17,
              color: colors.danger,
            }}
          >
            最近诊断：{lastError}
          </Text>
        ) : null}
      </SurfaceCard>

      {/* 已保存档案列表 */}
      <Text
        style={{
          fontSize: 12,
          fontWeight: '600',
          color: colors.foregroundMuted,
          marginBottom: spacing.sm,
        }}
      >
        已保存连接档案（{profiles.length}）
      </Text>

      {profiles.length === 0 ? (
        <View
          style={[
            styles.emptyBox,
            {
              backgroundColor: colors.card,
              borderColor: colors.border,
              borderRadius: radii.card,
            },
          ]}
        >
          <Server size={20} color={colors.foregroundExtraMuted} />
          <Text
            style={{
              marginTop: 6,
              fontSize: 13,
              color: colors.foregroundMuted,
            }}
          >
            暂无已保存主机档案，请点击下方按钮添加
          </Text>
        </View>
      ) : (
        <View style={{ gap: spacing.sm }}>
          {profiles.map((profile) => {
            const isActive = profile.id === activeProfileId;
            const isSwitching = switchingId === profile.id;
            const isDirectMode = profile.mode === 'direct';

            return (
              <Pressable
                key={profile.id}
                testID={`host-switcher-item-${profile.id}`}
                accessibilityRole="button"
                accessibilityLabel={`切换到主机 ${profile.name}`}
                disabled={Boolean(switchingId)}
                onPress={() => void handleSwitchProfile(profile)}
                style={({ pressed }) => [
                  styles.profileRow,
                  {
                    backgroundColor: isActive
                      ? colors.accentSoft
                      : pressed
                        ? colors.surfaceActive
                        : colors.card,
                    borderColor: isActive ? colors.accent : colors.border,
                    borderRadius: radii.card,
                    opacity: isSwitching ? 0.65 : 1,
                  },
                ]}
              >
                <View
                  style={[
                    styles.modeIconBox,
                    {
                      backgroundColor: isActive
                        ? colors.background
                        : colors.sidebar,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  {isDirectMode ? (
                    <Wifi size={16} color={colors.accent} />
                  ) : (
                    <Radio size={16} color={colors.accent} />
                  )}
                </View>

                <View style={styles.profileInfo}>
                  <View style={styles.profileTopLine}>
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
                      label={isDirectMode ? 'Direct 直连' : 'Relay 加密'}
                      tone={isDirectMode ? 'neutral' : 'accent'}
                    />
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
                    {getProfileSubtitle(profile)}
                  </Text>
                  {profile.lastConnectedAt ? (
                    <Text
                      style={{
                        marginTop: 2,
                        fontSize: 11,
                        color: colors.foregroundExtraMuted,
                      }}
                    >
                      上次连接：{formatRelativeTime(profile.lastConnectedAt)}
                    </Text>
                  ) : null}
                </View>

                {isActive ? (
                  <View
                    style={[
                      styles.checkBadge,
                      {
                        backgroundColor: colors.accent,
                        borderRadius: radii.pill,
                      },
                    ]}
                  >
                    <Check size={13} color="#FFFFFF" />
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      )}
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  statusHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  emptyBox: {
    borderWidth: 1,
    paddingVertical: 24,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  profileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  modeIconBox: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  profileInfo: {
    flex: 1,
    minWidth: 0,
  },
  profileTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  checkBadge: {
    width: 22,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
