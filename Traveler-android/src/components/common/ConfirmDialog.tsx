import React from 'react';
import {
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { AlertTriangle } from 'lucide-react-native';
import { useTheme } from '@/theme';
import { PrimaryButton } from '@/components/ui/PrimaryButton';

export interface ConfirmDialogProps {
  visible: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** 是否为高危破坏性操作（如 Git 时空回退、删除角色卡/供应商） */
  destructive?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** 可选附加内容区域（如冲突文件清单或单选开关） */
  children?: React.ReactNode;
  testID?: string;
}

/**
 * 统一二次确认弹窗组件。
 */
export function ConfirmDialog({
  visible,
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  destructive = false,
  loading = false,
  onConfirm,
  onCancel,
  children,
  testID,
}: ConfirmDialogProps) {
  const { colors, radii, spacing } = useTheme();

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={() => {
        if (!loading) {
          onCancel();
        }
      }}
    >
      <View testID={testID} style={styles.root}>
        <Pressable
          style={[styles.backdrop, { backgroundColor: colors.overlay }]}
          onPress={() => {
            if (!loading) {
              onCancel();
            }
          }}
        />

        <View
          style={[
            styles.dialog,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              borderRadius: radii.card,
              padding: spacing.lg,
            },
          ]}
        >
          <View style={styles.headerRow}>
            {destructive ? (
              <View
                style={[
                  styles.iconBadge,
                  {
                    backgroundColor: colors.dangerSoft,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <AlertTriangle size={18} color={colors.danger} />
              </View>
            ) : null}
            <Text
              style={{
                flex: 1,
                fontSize: 16.5,
                lineHeight: 22,
                fontWeight: '600',
                color: colors.foreground,
              }}
            >
              {title}
            </Text>
          </View>

          {description ? (
            <Text
              style={{
                marginTop: spacing.sm,
                fontSize: 14,
                lineHeight: 21,
                color: colors.foregroundMuted,
              }}
            >
              {description}
            </Text>
          ) : null}

          {children ? (
            <View style={{ marginTop: spacing.md }}>{children}</View>
          ) : null}

          <View style={[styles.actions, { marginTop: spacing.lg }]}>
            <PrimaryButton
              label={cancelLabel}
              variant="secondary"
              size="md"
              disabled={loading}
              onPress={onCancel}
              style={styles.actionBtn}
            />
            <PrimaryButton
              label={confirmLabel}
              variant={destructive ? 'danger' : 'primary'}
              size="md"
              loading={loading}
              onPress={onConfirm}
              style={styles.actionBtn}
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
  },
  dialog: {
    width: '100%',
    maxWidth: 380,
    borderWidth: 1,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  iconBadge: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actions: {
    flexDirection: 'row',
    gap: 10,
  },
  actionBtn: {
    flex: 1,
  },
});
