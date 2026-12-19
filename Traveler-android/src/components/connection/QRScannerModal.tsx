import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Linking,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  CameraView,
  useCameraPermissions,
  type BarcodeScanningResult,
} from 'expo-camera';
import * as Haptics from 'expo-haptics';
import {
  Camera,
  Flashlight,
  FlashlightOff,
  QrCode,
  X,
} from 'lucide-react-native';
import { PrimaryButton } from '@/components/ui';
import { toast } from '@/components/common';
import { useTheme } from '@/theme';

export interface QRScannerModalProps {
  visible: boolean;
  onClose: () => void;
  /** 识别到原始二维码字符串时回调 */
  onScanned: (rawData: string) => void;
  /** 顶部副标题说明 */
  subtitle?: string;
  testID?: string;
}

/**
 * 配对二维码扫码全屏弹窗：
 * - 基于 expo-camera CameraView 实时识别 QR 码；
 * - 自动处理相机权限申请与被拒后的系统设置引导；
 * - 内置扫码去重锁与手电筒开关，识别到 traveler://pair 链接后触发触感反馈并回传。
 */
export function QRScannerModal({
  visible,
  onClose,
  onScanned,
  subtitle = '请对准 Traveler Web 端设置中的配对二维码',
  testID = 'qr-scanner-modal',
}: QRScannerModalProps) {
  const { colors, radii, spacing, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  const scanLockRef = useRef(false);
  const unlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (visible) {
      scanLockRef.current = false;
      setScanError(null);
      setTorchEnabled(false);
      if (permission && !permission.granted && permission.canAskAgain) {
        void requestPermission();
      }
    } else if (unlockTimerRef.current) {
      clearTimeout(unlockTimerRef.current);
      unlockTimerRef.current = null;
    }
  }, [visible, permission, requestPermission]);

  useEffect(() => {
    return () => {
      if (unlockTimerRef.current) {
        clearTimeout(unlockTimerRef.current);
      }
    };
  }, []);

  const handleBarcodeScanned = useCallback(
    (result: BarcodeScanningResult) => {
      if (scanLockRef.current) {
        return;
      }
      const raw = (result.data ?? '').trim();
      if (!raw) {
        return;
      }

      scanLockRef.current = true;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

      if (!raw.toLowerCase().startsWith('traveler://pair')) {
        setScanError('未识别到有效的 Traveler 配对链接，请对准正确的配对二维码');
        unlockTimerRef.current = setTimeout(() => {
          scanLockRef.current = false;
          setScanError(null);
        }, 1800);
        return;
      }

      setScanError(null);
      onScanned(raw);
    },
    [onScanned],
  );

  const handleRequestPermission = async () => {
    try {
      const res = await requestPermission();
      if (!res.granted && !res.canAskAgain) {
        toast.warn('请在系统应用权限设置中开启相机权限');
      }
    } catch {
      toast.error('请求相机权限失败');
    }
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View
        testID={testID}
        style={[styles.container, { backgroundColor: '#09090B' }]}
      >
        {/* 顶部栏 */}
        <View
          style={[
            styles.topBar,
            {
              paddingTop: insets.top + spacing.sm,
              paddingHorizontal: spacing.lg,
            },
          ]}
        >
          <View style={styles.topTitleWrap}>
            <View style={styles.titleRow}>
              <QrCode size={18} color="#FFFFFF" />
              <Text style={styles.topTitle}>扫码快速配对</Text>
            </View>
            <Text style={styles.topSubtitle} numberOfLines={2}>
              {subtitle}
            </Text>
          </View>

          <Pressable
            testID="qr-scanner-close-btn"
            accessibilityRole="button"
            accessibilityLabel="关闭扫码页面"
            onPress={onClose}
            hitSlop={touchTarget.hitSlop}
            style={styles.closeBtn}
          >
            <X size={20} color="#FFFFFF" />
          </Pressable>
        </View>

        {/* 主体区域：相机预览或权限引导 */}
        {!permission ? (
          <View style={styles.centerBox}>
            <Text style={styles.hintText}>正在检查相机权限...</Text>
          </View>
        ) : !permission.granted ? (
          <View
            style={[
              styles.permissionCard,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
                borderRadius: radii.card,
                padding: spacing.xl,
                marginHorizontal: spacing.xl,
              },
            ]}
          >
            <View
              style={[
                styles.permissionIcon,
                {
                  backgroundColor: colors.accentSoft,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Camera size={26} color={colors.accent} />
            </View>
            <Text
              style={{
                fontSize: 17,
                fontWeight: '600',
                color: colors.foreground,
                marginTop: spacing.md,
                textAlign: 'center',
              }}
            >
              需要相机权限以扫描配对码
            </Text>
            <Text
              style={{
                fontSize: 13.5,
                lineHeight: 20,
                color: colors.foregroundMuted,
                marginTop: spacing.xs,
                textAlign: 'center',
              }}
            >
              相机仅用于本地识别二维码中的主机连接参数，不会上传或留存任何影像。
            </Text>
            <View style={{ width: '100%', marginTop: spacing.lg, gap: spacing.sm }}>
              {permission.canAskAgain ? (
                <PrimaryButton
                  label="授予相机权限"
                  variant="primary"
                  fullWidth
                  onPress={() => void handleRequestPermission()}
                />
              ) : (
                <PrimaryButton
                  label="前往系统设置开启权限"
                  variant="primary"
                  fullWidth
                  onPress={() => void Linking.openSettings()}
                />
              )}
              <PrimaryButton
                label="取消"
                variant="secondary"
                fullWidth
                onPress={onClose}
              />
            </View>
          </View>
        ) : (
          <View style={styles.cameraWrap}>
            <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              enableTorch={torchEnabled}
              barcodeScannerSettings={{
                barcodeTypes: ['qr'],
              }}
              onBarcodeScanned={handleBarcodeScanned}
            />

            {/* 半透明取景框遮罩 */}
            <View pointerEvents="none" style={styles.overlayLayer}>
              <View style={styles.maskTop} />
              <View style={styles.maskMiddle}>
                <View style={styles.maskSide} />
                <View style={styles.scanFrame}>
                  <View style={[styles.corner, styles.cornerTL]} />
                  <View style={[styles.corner, styles.cornerTR]} />
                  <View style={[styles.corner, styles.cornerBL]} />
                  <View style={[styles.corner, styles.cornerBR]} />
                </View>
                <View style={styles.maskSide} />
              </View>
              <View style={styles.maskBottom}>
                {scanError ? (
                  <View style={styles.errorBanner}>
                    <Text style={styles.errorText}>{scanError}</Text>
                  </View>
                ) : (
                  <Text style={styles.guideText}>
                    将配对二维码置于取景框内，自动识别填充
                  </Text>
                )}
              </View>
            </View>

            {/* 底部手电筒控制栏 */}
            <View
              style={[
                styles.bottomControls,
                { paddingBottom: Math.max(insets.bottom, spacing.lg) + spacing.sm },
              ]}
            >
              <Pressable
                testID="qr-scanner-torch-btn"
                accessibilityRole="button"
                accessibilityLabel={torchEnabled ? '关闭照明灯' : '开启照明灯'}
                onPress={() => setTorchEnabled((prev) => !prev)}
                style={[
                  styles.torchBtn,
                  torchEnabled && { backgroundColor: 'rgba(37, 99, 235, 0.85)' },
                ]}
              >
                {torchEnabled ? (
                  <FlashlightOff size={20} color="#FFFFFF" />
                ) : (
                  <Flashlight size={20} color="#FFFFFF" />
                )}
                <Text style={styles.torchLabel}>
                  {torchEnabled ? '关闭照明' : '开启照明'}
                </Text>
              </Pressable>
            </View>
          </View>
        )}
      </View>
    </Modal>
  );
}

const FRAME_SIZE = 248;

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  topBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 20,
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
    paddingBottom: 14,
    backgroundColor: 'rgba(9, 9, 11, 0.65)',
  },
  topTitleWrap: {
    flex: 1,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  topTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '600',
  },
  topSubtitle: {
    marginTop: 4,
    color: 'rgba(244, 244, 245, 0.78)',
    fontSize: 12.5,
    lineHeight: 18,
  },
  closeBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(255, 255, 255, 0.16)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hintText: {
    color: '#E4E4E7',
    fontSize: 14,
  },
  permissionCard: {
    marginTop: 'auto',
    marginBottom: 'auto',
    borderWidth: 1,
    alignItems: 'center',
  },
  permissionIcon: {
    width: 56,
    height: 56,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cameraWrap: {
    flex: 1,
  },
  overlayLayer: {
    ...StyleSheet.absoluteFillObject,
  },
  maskTop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.56)',
  },
  maskMiddle: {
    flexDirection: 'row',
    height: FRAME_SIZE,
  },
  maskSide: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.56)',
  },
  scanFrame: {
    width: FRAME_SIZE,
    height: FRAME_SIZE,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.25)',
    position: 'relative',
  },
  corner: {
    position: 'absolute',
    width: 24,
    height: 24,
    borderColor: '#60A5FA',
  },
  cornerTL: {
    top: -1,
    left: -1,
    borderTopWidth: 3,
    borderLeftWidth: 3,
    borderTopLeftRadius: 6,
  },
  cornerTR: {
    top: -1,
    right: -1,
    borderTopWidth: 3,
    borderRightWidth: 3,
    borderTopRightRadius: 6,
  },
  cornerBL: {
    bottom: -1,
    left: -1,
    borderBottomWidth: 3,
    borderLeftWidth: 3,
    borderBottomLeftRadius: 6,
  },
  cornerBR: {
    bottom: -1,
    right: -1,
    borderBottomWidth: 3,
    borderRightWidth: 3,
    borderBottomRightRadius: 6,
  },
  maskBottom: {
    flex: 1.2,
    backgroundColor: 'rgba(0, 0, 0, 0.56)',
    alignItems: 'center',
    paddingTop: 24,
    paddingHorizontal: 24,
  },
  guideText: {
    color: 'rgba(244, 244, 245, 0.88)',
    fontSize: 13.5,
    textAlign: 'center',
  },
  errorBanner: {
    backgroundColor: 'rgba(220, 38, 38, 0.88)',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
    maxWidth: 320,
  },
  errorText: {
    color: '#FFFFFF',
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
  },
  bottomControls: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 20,
  },
  torchBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 11,
    borderRadius: 9999,
    backgroundColor: 'rgba(255, 255, 255, 0.18)',
  },
  torchLabel: {
    color: '#FFFFFF',
    fontSize: 13.5,
    fontWeight: '600',
  },
});
