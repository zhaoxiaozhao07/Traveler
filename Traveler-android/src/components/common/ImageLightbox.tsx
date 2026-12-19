import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Image } from 'expo-image';
import * as MediaLibrary from 'expo-media-library';
import * as FileSystem from 'expo-file-system';
import { Download, X, ZoomIn, ZoomOut } from 'lucide-react-native';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from 'react-native-gesture-handler';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useTheme } from '@/theme';
import { toast } from './ToastBanner';

export interface ImageLightboxProps {
  visible: boolean;
  /** 本地缓存文件 URI 或可直接访问的图片 URI */
  imageUri: string | null;
  /** 可选图片标题（如角色名称或来源） */
  title?: string;
  /** 可选图片元信息说明（如 AI 生图 Prompt） */
  caption?: string;
  onClose: () => void;
  testID?: string;
}

/**
 * 全屏图片灯箱组件：
 * 支持双指捏合缩放、双击复位、元信息查看以及一键保存原图至系统相册。
 */
export function ImageLightbox({
  visible,
  imageUri,
  title,
  caption,
  onClose,
  testID,
}: ImageLightboxProps) {
  const { radii, spacing, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const [saving, setSaving] = useState(false);

  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const savedTranslateX = useSharedValue(0);
  const savedTranslateY = useSharedValue(0);

  useEffect(() => {
    if (!visible) {
      scale.value = 1;
      savedScale.value = 1;
      translateX.value = 0;
      translateY.value = 0;
      savedTranslateX.value = 0;
      savedTranslateY.value = 0;
    }
  }, [visible, scale, savedScale, translateX, translateY, savedTranslateX, savedTranslateY]);

  const resetZoom = () => {
    scale.value = withTiming(1, { duration: 180 });
    savedScale.value = 1;
    translateX.value = withTiming(0, { duration: 180 });
    translateY.value = withTiming(0, { duration: 180 });
    savedTranslateX.value = 0;
    savedTranslateY.value = 0;
  };

  const toggleQuickZoom = () => {
    if (savedScale.value > 1.2) {
      resetZoom();
    } else {
      scale.value = withTiming(2.2, { duration: 180 });
      savedScale.value = 2.2;
    }
  };

  const pinchGesture = Gesture.Pinch()
    .onUpdate((event) => {
      const next = Math.min(4, Math.max(1, savedScale.value * event.scale));
      scale.value = next;
    })
    .onEnd(() => {
      if (scale.value <= 1.05) {
        scale.value = withTiming(1, { duration: 150 });
        savedScale.value = 1;
        translateX.value = withTiming(0, { duration: 150 });
        translateY.value = withTiming(0, { duration: 150 });
        savedTranslateX.value = 0;
        savedTranslateY.value = 0;
      } else {
        savedScale.value = scale.value;
      }
    });

  const panGesture = Gesture.Pan()
    .onUpdate((event) => {
      if (savedScale.value <= 1.02) {
        return;
      }
      translateX.value = savedTranslateX.value + event.translationX;
      translateY.value = savedTranslateY.value + event.translationY;
    })
    .onEnd(() => {
      savedTranslateX.value = translateX.value;
      savedTranslateY.value = translateY.value;
    });

  const doubleTapGesture = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd(() => {
      if (savedScale.value > 1.2) {
        scale.value = withTiming(1, { duration: 180 });
        savedScale.value = 1;
        translateX.value = withTiming(0, { duration: 180 });
        translateY.value = withTiming(0, { duration: 180 });
        savedTranslateX.value = 0;
        savedTranslateY.value = 0;
      } else {
        scale.value = withTiming(2.2, { duration: 180 });
        savedScale.value = 2.2;
      }
    });

  const composedGesture = Gesture.Simultaneous(
    doubleTapGesture,
    pinchGesture,
    panGesture,
  );

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value },
    ],
  }));

  const handleSaveToGallery = async () => {
    if (!imageUri || saving) {
      return;
    }
    setSaving(true);
    try {
      const perm = await MediaLibrary.requestPermissionsAsync();
      if (!perm.granted) {
        toast.warn('未授予相册写入权限，无法保存图片');
        return;
      }

      let localUri = imageUri;
      if (/^https?:\/\//i.test(imageUri)) {
        const ext = imageUri.split('?')[0].split('.').pop() || 'png';
        const tempPath = `${FileSystem.cacheDirectory ?? ''}traveler_save_${Date.now()}.${ext}`;
        const downloaded = await FileSystem.downloadAsync(imageUri, tempPath);
        localUri = downloaded.uri;
      }

      await MediaLibrary.saveToLibraryAsync(localUri);
      toast.success('已保存到系统相册');
    } catch (err) {
      const reason = err instanceof Error ? err.message : '未知错误';
      toast.error(`保存图片失败：${reason}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <GestureHandlerRootView style={styles.root}>
        <View testID={testID} style={styles.container}>
          {/* 顶部工具栏 */}
          <View
            style={[
              styles.topBar,
              {
                paddingTop: insets.top + spacing.sm,
                paddingHorizontal: spacing.lg,
              },
            ]}
          >
            <View style={styles.titleWrap}>
              {title ? (
                <Text numberOfLines={1} style={styles.titleText}>
                  {title}
                </Text>
              ) : null}
            </View>

            <View style={styles.topActions}>
              <Pressable
                onPress={toggleQuickZoom}
                hitSlop={touchTarget.hitSlop}
                style={styles.iconBtn}
                accessibilityLabel="缩放图片"
              >
                <ZoomIn size={19} color="#FFFFFF" />
              </Pressable>
              <Pressable
                onPress={resetZoom}
                hitSlop={touchTarget.hitSlop}
                style={styles.iconBtn}
                accessibilityLabel="重置缩放"
              >
                <ZoomOut size={19} color="#FFFFFF" />
              </Pressable>
              <Pressable
                onPress={handleSaveToGallery}
                disabled={saving || !imageUri}
                hitSlop={touchTarget.hitSlop}
                style={[styles.iconBtn, saving && { opacity: 0.6 }]}
                accessibilityLabel="保存到相册"
              >
                {saving ? (
                  <ActivityIndicator size="small" color="#FFFFFF" />
                ) : (
                  <Download size={19} color="#FFFFFF" />
                )}
              </Pressable>
              <Pressable
                onPress={onClose}
                hitSlop={touchTarget.hitSlop}
                style={styles.iconBtn}
                accessibilityLabel="关闭预览"
              >
                <X size={20} color="#FFFFFF" />
              </Pressable>
            </View>
          </View>

          {/* 中央手势缩放画布 */}
          <View style={styles.canvas}>
            {imageUri ? (
              <GestureDetector gesture={composedGesture}>
                <Animated.View
                  style={[
                    {
                      width,
                      height: height * 0.72,
                      alignItems: 'center',
                      justifyContent: 'center',
                    },
                    animatedStyle,
                  ]}
                >
                  <Image
                    source={{ uri: imageUri }}
                    style={{ width: width - 16, height: height * 0.7 }}
                    contentFit="contain"
                    transition={150}
                  />
                </Animated.View>
              </GestureDetector>
            ) : null}
          </View>

          {/* 底部元信息面板（生图 Prompt 等） */}
          {caption ? (
            <View
              style={[
                styles.captionBox,
                {
                  paddingBottom: Math.max(insets.bottom, spacing.md),
                  paddingHorizontal: spacing.lg,
                  borderTopLeftRadius: radii.card,
                  borderTopRightRadius: radii.card,
                },
              ]}
            >
              <ScrollView
                style={styles.captionScroll}
                showsVerticalScrollIndicator={false}
              >
                <Text style={styles.captionText}>{caption}</Text>
              </ScrollView>
            </View>
          ) : null}
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  container: {
    flex: 1,
    backgroundColor: 'rgba(9, 9, 11, 0.96)',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10,
    zIndex: 10,
  },
  titleWrap: {
    flex: 1,
    marginRight: 12,
  },
  titleText: {
    color: '#F4F4F5',
    fontSize: 15.5,
    fontWeight: '600',
  },
  topActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  canvas: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  captionBox: {
    backgroundColor: 'rgba(24, 24, 27, 0.9)',
    paddingTop: 12,
    maxHeight: 160,
  },
  captionScroll: {
    maxHeight: 120,
  },
  captionText: {
    color: '#E4E4E7',
    fontSize: 13,
    lineHeight: 19,
  },
});
