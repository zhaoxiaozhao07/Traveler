import React from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { X } from 'lucide-react-native';
import { useTheme } from '@/theme';

export interface BottomSheetModalProps {
  visible: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  /** 标题栏右侧自定义内容 */
  headerRight?: React.ReactNode;
  /** 固定底部操作栏 */
  footer?: React.ReactNode;
  /** 内容区是否使用内置 ScrollView，默认 true */
  scrollable?: boolean;
  /** 最大高度占屏幕高度比例（0.3 ~ 0.94），默认 0.85 */
  maxHeightRatio?: number;
  /** 点击遮罩是否关闭，默认 true */
  dismissOnBackdrop?: boolean;
  children: React.ReactNode;
  contentStyle?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * 统一底部抽屉弹窗组件：
 * 提供顶部 20dp 圆角、拖拽提示条、键盘避让与安全区底部适配，
 * 为全局表单编辑器、模型快切器与消息操作菜单提供稳定一致的交互外壳。
 */
export function BottomSheetModal({
  visible,
  onClose,
  title,
  subtitle,
  headerRight,
  footer,
  scrollable = true,
  maxHeightRatio = 0.85,
  dismissOnBackdrop = true,
  children,
  contentStyle,
  testID,
}: BottomSheetModalProps) {
  const { colors, radii, spacing, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();

  const maxSheetHeight = Math.round(
    windowHeight * Math.min(0.94, Math.max(0.3, maxHeightRatio)),
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View testID={testID} style={styles.root}>
        <Pressable
          style={[styles.backdrop, { backgroundColor: colors.overlay }]}
          onPress={dismissOnBackdrop ? onClose : undefined}
        />

        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.keyboardWrapper}
          pointerEvents="box-none"
        >
          <View
            style={[
              styles.sheet,
              {
                maxHeight: maxSheetHeight,
                backgroundColor: colors.background,
                borderTopLeftRadius: radii.sheet,
                borderTopRightRadius: radii.sheet,
                borderTopWidth: StyleSheet.hairlineWidth * 2,
                borderLeftWidth: StyleSheet.hairlineWidth * 2,
                borderRightWidth: StyleSheet.hairlineWidth * 2,
                borderColor: colors.border,
                paddingBottom: Math.max(insets.bottom, spacing.md),
              },
            ]}
          >
            {/* 顶部指示手柄 */}
            <View style={styles.handleRow}>
              <View
                style={[
                  styles.handleBar,
                  { backgroundColor: colors.surfaceActive },
                ]}
              />
            </View>

            {/* 标题栏 */}
            {title || subtitle || headerRight ? (
              <View
                style={[
                  styles.header,
                  {
                    borderBottomColor: colors.borderSubtle,
                    paddingHorizontal: spacing.lg,
                    paddingBottom: spacing.md,
                  },
                ]}
              >
                <View style={styles.headerTextBox}>
                  {title ? (
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 16.5,
                        lineHeight: 22,
                        fontWeight: '600',
                        color: colors.foreground,
                      }}
                    >
                      {title}
                    </Text>
                  ) : null}
                  {subtitle ? (
                    <Text
                      numberOfLines={2}
                      style={{
                        marginTop: 2,
                        fontSize: 12.5,
                        lineHeight: 17,
                        color: colors.foregroundMuted,
                      }}
                    >
                      {subtitle}
                    </Text>
                  ) : null}
                </View>

                <View style={styles.headerActions}>
                  {headerRight}
                  <Pressable
                    onPress={onClose}
                    hitSlop={touchTarget.hitSlop}
                    accessibilityRole="button"
                    accessibilityLabel="关闭面板"
                    style={({ pressed }) => [
                      styles.closeBtn,
                      {
                        backgroundColor: pressed
                          ? colors.surfaceActive
                          : colors.sidebar,
                      },
                    ]}
                  >
                    <X size={18} color={colors.foregroundMuted} />
                  </Pressable>
                </View>
              </View>
            ) : null}

            {/* 主体内容区 */}
            {scrollable ? (
              <ScrollView
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                contentContainerStyle={[
                  { paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
                  contentStyle,
                ]}
              >
                {children}
              </ScrollView>
            ) : (
              <View
                style={[
                  styles.staticBody,
                  { paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
                  contentStyle,
                ]}
              >
                {children}
              </View>
            )}

            {/* 固定底部操作栏 */}
            {footer ? (
              <View
                style={[
                  styles.footer,
                  {
                    borderTopColor: colors.borderSubtle,
                    paddingHorizontal: spacing.lg,
                    paddingTop: spacing.md,
                  },
                ]}
              >
                {footer}
              </View>
            ) : null}
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
  },
  keyboardWrapper: {
    width: '100%',
    justifyContent: 'flex-end',
  },
  sheet: {
    width: '100%',
    overflow: 'hidden',
  },
  handleRow: {
    alignItems: 'center',
    paddingTop: 10,
    paddingBottom: 6,
  },
  handleBar: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  headerTextBox: {
    flex: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  staticBody: {
    flexShrink: 1,
  },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
});
