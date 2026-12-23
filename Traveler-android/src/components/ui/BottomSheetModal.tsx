import React, { useCallback, useEffect } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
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
  /** 点击遮罩或下拉手柄是否关闭，默认 true */
  dismissOnBackdrop?: boolean;
  children: React.ReactNode;
  contentStyle?: StyleProp<ViewStyle>;
  testID?: string;
}

const DISMISS_DRAG_DISTANCE = 92;
const DISMISS_DRAG_VELOCITY = 750;

/**
 * 统一原生跟手底部抽屉弹窗组件：
 * - 基于 Gesture Handler + Reanimated 实现顶部手柄与标题栏实时跟手下拉关闭与弹簧阻尼回弹；
 * - 提供顶部 20dp 圆角、键盘避让与安全区底部适配。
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

  const translateY = useSharedValue(0);

  useEffect(() => {
    if (visible) {
      translateY.value = 0;
    }
  }, [visible, translateY]);

  const triggerClose = useCallback(() => {
    onClose();
  }, [onClose]);

  const dragDismissGesture = Gesture.Pan()
    .enabled(dismissOnBackdrop)
    .activeOffsetY(8)
    .onUpdate((event) => {
      if (event.translationY > 0) {
        translateY.value = event.translationY;
      } else {
        // 向上轻拉时施加柔和阻尼
        translateY.value = event.translationY * 0.14;
      }
    })
    .onEnd((event) => {
      if (
        event.translationY > DISMISS_DRAG_DISTANCE ||
        event.velocityY > DISMISS_DRAG_VELOCITY
      ) {
        translateY.value = withTiming(
          maxSheetHeight,
          { duration: 170 },
          (finished) => {
            if (finished) {
              runOnJS(triggerClose)();
            }
          },
        );
      } else {
        translateY.value = withSpring(0, {
          damping: 22,
          stiffness: 240,
        });
      }
    });

  const animatedSheetStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <GestureHandlerRootView style={styles.gestureRoot}>
        <View testID={testID} style={styles.root}>
          <Pressable
            style={[styles.backdrop, { backgroundColor: colors.overlay }]}
            onPress={dismissOnBackdrop ? onClose : undefined}
          />

          <KeyboardAvoidingView
            behavior="padding"
            style={styles.keyboardWrapper}
            pointerEvents="box-none"
          >
            <Animated.View
              style={[
                styles.sheet,
                animatedSheetStyle,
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
              {/* 顶部跟手拖拽区（手柄 + 标题栏） */}
              <GestureDetector gesture={dragDismissGesture}>
                <View>
                  <View style={styles.handleRow}>
                    <View
                      style={[
                        styles.handleBar,
                        { backgroundColor: colors.surfaceActive },
                      ]}
                    />
                  </View>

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
                </View>
              </GestureDetector>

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
            </Animated.View>
          </KeyboardAvoidingView>
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  gestureRoot: {
    flex: 1,
  },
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
    width: 36,
    height: 36,
    borderRadius: 18,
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
