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
import * as Clipboard from 'expo-clipboard';
import { Image } from 'expo-image';
import * as MediaLibrary from 'expo-media-library';
import * as FileSystem from 'expo-file-system';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  MessageSquare,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react-native';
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
import {
  KNOWN_IMAGE_EXTENSIONS,
  detectImageExtensionFromHeader,
  mimeToImageExtension,
} from '@/lib/imageFormat';
import { useTheme } from '@/theme';
import { decodeBase64 } from '@/transport/crypto/primitives';
import { toast } from './ToastBanner';

export interface ImageLightboxProps {
  visible: boolean;
  /** 本地缓存文件 URI 或可直接访问的图片 URI */
  imageUri: string | null;
  /** 图片尚未落盘完成时的加载状态 */
  loading?: boolean;
  /** 可选图片标题（如角色名称或来源） */
  title?: string;
  /** 可选图片元信息说明（如 AI 生图 Prompt） */
  caption?: string;
  /** 多图序列中的当前序号（0-based）与总数 */
  currentIndex?: number;
  totalCount?: number;
  onPrev?: () => void;
  onNext?: () => void;
  /** 可选跳转所属角色对话回调 */
  onOpenCard?: () => void;
  onClose: () => void;
  testID?: string;
}

export { detectImageExtensionFromHeader };

/**
 * 将各种形态的图片 URI（.bin 缓存文件、data:image Base64 URI、公网 https URL）标准化为带合法图片扩展名的临时本地文件，
 * 确保 Android 11+ MediaStore.Images 写入 100% 识别成功；返回 { uri, cleanupPath }。
 */
async function prepareGallerySaveFile(
  sourceUri: string,
): Promise<{ uri: string; cleanupPath: string | null }> {
  const cacheDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory ?? '';
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  // 1. 内联 data:image/...;base64,... 解码落盘
  const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(sourceUri.trim());
  if (dataMatch) {
    const ext = mimeToImageExtension(dataMatch[1]);
    const tempPath = `${cacheDir}traveler_save_${stamp}.${ext}`;
    await FileSystem.writeAsStringAsync(tempPath, dataMatch[2].replace(/\s+/g, ''), {
      encoding: FileSystem.EncodingType.Base64,
    });
    return { uri: tempPath, cleanupPath: tempPath };
  }

  // 2. 外部公网 HTTP(S) 图片下载至临时文件
  if (/^https?:\/\//i.test(sourceUri)) {
    const rawExt = (sourceUri.split('?')[0].split('.').pop() || '').toLowerCase();
    const ext = KNOWN_IMAGE_EXTENSIONS.has(rawExt) ? rawExt : 'png';
    const tempPath = `${cacheDir}traveler_save_${stamp}.${ext}`;
    const downloaded = await FileSystem.downloadAsync(sourceUri, tempPath);
    return { uri: downloaded.uri, cleanupPath: tempPath };
  }

  // 3. 本地文件（含 mediaCache 的 .bin 文件）：校验扩展名，若非图片后缀则检测魔数并复制为带正确图片后缀的临时文件
  const rawExt = (sourceUri.split('?')[0].split('.').pop() || '').toLowerCase();
  if (KNOWN_IMAGE_EXTENSIONS.has(rawExt)) {
    return { uri: sourceUri, cleanupPath: null };
  }

  let detectedExt = 'png';
  try {
    const headBase64 = await FileSystem.readAsStringAsync(sourceUri, {
      encoding: FileSystem.EncodingType.Base64,
      position: 0,
      length: 24,
    });
    const headBytes = decodeBase64(headBase64);
    detectedExt = detectImageExtensionFromHeader(headBytes);
  } catch {
    detectedExt = 'png';
  }

  const tempPath = `${cacheDir}traveler_save_${stamp}.${detectedExt}`;
  await FileSystem.copyAsync({ from: sourceUri, to: tempPath });
  return { uri: tempPath, cleanupPath: tempPath };
}

/**
 * 全屏图片灯箱组件：
 * 支持双指捏合缩放、边界钳位拖拽、双击复位、Prompt 复制与 Android 11+/13+ 合规保存原图至系统相册。
 */
export function ImageLightbox({
  visible,
  imageUri,
  loading = false,
  title,
  caption,
  currentIndex = 0,
  totalCount = 1,
  onPrev,
  onNext,
  onOpenCard,
  onClose,
  testID,
}: ImageLightboxProps) {
  const { radii, spacing, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const [saving, setSaving] = useState(false);
  const [copiedCaption, setCopiedCaption] = useState(false);
  const hasMultiple = totalCount > 1;

  const canvasHeight = height * 0.72;
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const savedTranslateX = useSharedValue(0);
  const savedTranslateY = useSharedValue(0);

  useEffect(() => {
    scale.value = 1;
    savedScale.value = 1;
    translateX.value = 0;
    translateY.value = 0;
    savedTranslateX.value = 0;
    savedTranslateY.value = 0;
    setCopiedCaption(false);
  }, [
    visible,
    currentIndex,
    scale,
    savedScale,
    translateX,
    translateY,
    savedTranslateX,
    savedTranslateY,
  ]);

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
        const maxX = Math.max(0, (width * (scale.value - 1)) / 2);
        const maxY = Math.max(0, (canvasHeight * (scale.value - 1)) / 2);
        const clampedX = Math.min(maxX, Math.max(-maxX, translateX.value));
        const clampedY = Math.min(maxY, Math.max(-maxY, translateY.value));
        translateX.value = withTiming(clampedX, { duration: 120 });
        translateY.value = withTiming(clampedY, { duration: 120 });
        savedTranslateX.value = clampedX;
        savedTranslateY.value = clampedY;
      }
    });

  const panGesture = Gesture.Pan()
    .onUpdate((event) => {
      const currentScale = scale.value;
      if (currentScale <= 1.02) {
        return;
      }
      const maxX = Math.max(0, (width * (currentScale - 1)) / 2);
      const maxY = Math.max(0, (canvasHeight * (currentScale - 1)) / 2);
      translateX.value = Math.min(
        maxX,
        Math.max(-maxX, savedTranslateX.value + event.translationX),
      );
      translateY.value = Math.min(
        maxY,
        Math.max(-maxY, savedTranslateY.value + event.translationY),
      );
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
    if (!imageUri || saving || loading) {
      return;
    }
    setSaving(true);
    let cleanupPath: string | null = null;
    try {
      // 传入 writeOnly=true：在 Android 13/14/15 上通过 MediaStore 写入图片无需被废弃的 READ_EXTERNAL_STORAGE 或全量音频/视频读权限
      const perm = await MediaLibrary.requestPermissionsAsync(true);
      if (!perm.granted) {
        toast.warn('未授予相册写入权限，无法保存图片');
        return;
      }

      const prepared = await prepareGallerySaveFile(imageUri);
      cleanupPath = prepared.cleanupPath;

      await MediaLibrary.saveToLibraryAsync(prepared.uri);
      toast.success('已保存到系统相册');
    } catch (err) {
      const reason = err instanceof Error ? err.message : '未知错误';
      toast.error(`保存图片失败：${reason}`);
    } finally {
      if (cleanupPath) {
        void FileSystem.deleteAsync(cleanupPath, { idempotent: true }).catch(() => {});
      }
      setSaving(false);
    }
  };

  const handleCopyCaption = async () => {
    if (!caption) {
      return;
    }
    await Clipboard.setStringAsync(caption);
    setCopiedCaption(true);
    toast.success('已复制生图提示词');
    setTimeout(() => setCopiedCaption(false), 1600);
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
              {hasMultiple ? (
                <Text style={styles.counterText}>
                  {currentIndex + 1} / {totalCount}
                </Text>
              ) : null}
            </View>

            <View style={styles.topActions}>
              {onOpenCard ? (
                <Pressable
                  onPress={onOpenCard}
                  hitSlop={touchTarget.hitSlop}
                  style={styles.iconBtn}
                  accessibilityLabel="前往所属角色对话"
                >
                  <MessageSquare size={18} color="#FFFFFF" />
                </Pressable>
              ) : null}
              <Pressable
                onPress={toggleQuickZoom}
                disabled={!imageUri || loading}
                hitSlop={touchTarget.hitSlop}
                style={styles.iconBtn}
                accessibilityLabel="缩放图片"
              >
                <ZoomIn size={19} color="#FFFFFF" />
              </Pressable>
              <Pressable
                onPress={resetZoom}
                disabled={!imageUri || loading}
                hitSlop={touchTarget.hitSlop}
                style={styles.iconBtn}
                accessibilityLabel="重置缩放"
              >
                <ZoomOut size={19} color="#FFFFFF" />
              </Pressable>
              <Pressable
                testID="lightbox-save-btn"
                onPress={handleSaveToGallery}
                disabled={saving || !imageUri || loading}
                hitSlop={touchTarget.hitSlop}
                style={[styles.iconBtn, (saving || !imageUri || loading) && { opacity: 0.5 }]}
                accessibilityLabel="保存到相册"
              >
                {saving ? (
                  <ActivityIndicator size="small" color="#FFFFFF" />
                ) : (
                  <Download size={19} color="#FFFFFF" />
                )}
              </Pressable>
              <Pressable
                testID="lightbox-close-btn"
                onPress={onClose}
                hitSlop={touchTarget.hitSlop}
                style={styles.iconBtn}
                accessibilityLabel="关闭预览"
              >
                <X size={20} color="#FFFFFF" />
              </Pressable>
            </View>
          </View>

          {/* 中央手势缩放画布 + 多图左右切换钮 */}
          <View style={styles.canvas}>
            {hasMultiple && onPrev ? (
              <Pressable
                testID="lightbox-prev-btn"
                onPress={onPrev}
                hitSlop={touchTarget.hitSlop}
                style={[styles.navArrowBtn, styles.navArrowLeft]}
                accessibilityLabel="上一张图片"
              >
                <ChevronLeft size={22} color="#FFFFFF" />
              </Pressable>
            ) : null}

            {loading || !imageUri ? (
              <View style={styles.loadingWrap}>
                <ActivityIndicator size="large" color="#FFFFFF" />
                <Text style={styles.loadingText}>正在加载原图...</Text>
              </View>
            ) : (
              <GestureDetector gesture={composedGesture}>
                <Animated.View
                  style={[
                    {
                      width,
                      height: canvasHeight,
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
            )}

            {hasMultiple && onNext ? (
              <Pressable
                testID="lightbox-next-btn"
                onPress={onNext}
                hitSlop={touchTarget.hitSlop}
                style={[styles.navArrowBtn, styles.navArrowRight]}
                accessibilityLabel="下一张图片"
              >
                <ChevronRight size={22} color="#FFFFFF" />
              </Pressable>
            ) : null}
          </View>

          {/* 底部元信息面板（生图 Prompt 等，支持选中与一键复制） */}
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
              <View style={styles.captionHeader}>
                <Text style={styles.captionLabel}>生图提示词 / 说明</Text>
                <Pressable
                  onPress={() => void handleCopyCaption()}
                  hitSlop={touchTarget.hitSlop}
                  style={styles.copyPromptBtn}
                  accessibilityLabel="复制提示词"
                >
                  {copiedCaption ? (
                    <Check size={13} color="#4ADE80" />
                  ) : (
                    <Copy size={13} color="#E4E4E7" />
                  )}
                  <Text style={styles.copyPromptText}>
                    {copiedCaption ? '已复制' : '复制'}
                  </Text>
                </Pressable>
              </View>
              <ScrollView
                style={styles.captionScroll}
                showsVerticalScrollIndicator={false}
              >
                <Text selectable style={styles.captionText}>
                  {caption}
                </Text>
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
  counterText: {
    color: '#A1A1AA',
    fontSize: 11.5,
    fontWeight: '600',
    marginTop: 2,
    fontVariant: ['tabular-nums'],
  },
  navArrowBtn: {
    position: 'absolute',
    top: '50%',
    marginTop: -22,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 12,
  },
  navArrowLeft: {
    left: 12,
  },
  navArrowRight: {
    right: 12,
  },
  topActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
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
  loadingWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  loadingText: {
    color: '#D4D4D8',
    fontSize: 13.5,
  },
  captionBox: {
    backgroundColor: 'rgba(24, 24, 27, 0.9)',
    paddingTop: 10,
    maxHeight: 180,
  },
  captionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  captionLabel: {
    color: '#A1A1AA',
    fontSize: 11.5,
    fontWeight: '600',
  },
  copyPromptBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
  },
  copyPromptText: {
    color: '#E4E4E7',
    fontSize: 11.5,
    fontWeight: '500',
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
