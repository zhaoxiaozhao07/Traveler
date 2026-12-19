import React from 'react';
import { type StyleProp, type ViewStyle } from 'react-native';
import { PillBadge, type PillBadgeTone } from '@/components/ui/PillBadge';

export type ConnectionDisplayStatus =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'disconnected';

export type ConnectionDisplayMode = 'direct' | 'relay';

export interface ConnectionStatusPillProps {
  status: ConnectionDisplayStatus;
  mode?: ConnectionDisplayMode;
  /** 可选自定义标签；未提供时根据 status 与 mode 自动生成标准中文提示 */
  label?: string;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * 实时连接状态胶囊组件：
 * 供左侧导航抽屉底部与设置页复用，清晰展示直连 / 中转加密连接健康度。
 */
export function ConnectionStatusPill({
  status,
  mode = 'direct',
  label,
  onPress,
  style,
  testID,
}: ConnectionStatusPillProps) {
  const toneMap: Record<ConnectionDisplayStatus, PillBadgeTone> = {
    connected: 'online',
    connecting: 'running',
    reconnecting: 'running',
    disconnected: 'danger',
  };

  const defaultLabel = (() => {
    if (status === 'connected') {
      return mode === 'relay' ? '中转加密已就绪' : '直连已就绪';
    }
    if (status === 'connecting') {
      return mode === 'relay' ? '中转握手中' : '正在连接';
    }
    if (status === 'reconnecting') {
      return '重连同步中';
    }
    return '连接已断开';
  })();

  return (
    <PillBadge
      testID={testID}
      label={label ?? defaultLabel}
      tone={toneMap[status]}
      size="md"
      dot
      onPress={onPress}
      style={style}
    />
  );
}
