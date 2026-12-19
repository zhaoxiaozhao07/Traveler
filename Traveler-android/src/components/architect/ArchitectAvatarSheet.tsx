/**
 * 角色卡构建师候选头像缩略图与替换底部抽屉（ArchitectAvatarSheet）。
 * - 实时通过 AuthImage 展示 /api/v1/architect/avatar（经由统一传输层透明适配 Direct / Relay）；
 * - 支持通过 expo-image-picker 从手机相册选图或相机拍照上传替换候选头像，并显示实时上传进度。
 */

import React, { useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { Camera, ImagePlus, Sparkles } from 'lucide-react-native';
import { getArchitectAvatarUrl } from '@/api/endpoints';
import type { MultipartFilePart } from '@/api/types';
import { AuthImage, toast } from '@/components/common';
import { BottomSheetModal, PillBadge, PrimaryButton, SurfaceCard } from '@/components/ui';
import { useTheme } from '@/theme';
import { guessArchitectUploadMimeType } from './architectUtils';

export interface ArchitectAvatarThumbnailProps {
  hasAvatar: boolean;
  avatarVersion: string;
  fallbackMediaId?: string | null;
  displayName: string;
  size?: number;
  uploading?: boolean;
  onPress?: () => void;
  testID?: string;
}

/**
 * 构建师候选头像紧凑缩略图组件（用于顶栏与草稿审核页头部）。
 */
export function ArchitectAvatarThumbnail({
  hasAvatar,
  avatarVersion,
  fallbackMediaId,
  displayName,
  size = 44,
  uploading = false,
  onPress,
  testID,
}: ArchitectAvatarThumbnailProps) {
  const { colors } = useTheme();
  const avatarPath = hasAvatar ? getArchitectAvatarUrl(avatarVersion) : null;

  const content = (
    <View style={{ width: size, height: size, position: 'relative' }}>
      <AuthImage
        path={avatarPath}
        mediaId={!hasAvatar ? fallbackMediaId : undefined}
        fallbackText={displayName}
        borderRadius={size / 2}
        showLoadingIndicator
        style={{
          width: size,
          height: size,
          borderWidth: 1,
          borderColor: colors.border,
        }}
      />
      {uploading ? (
        <View
          style={[
            styles.thumbOverlay,
            {
              borderRadius: size / 2,
              backgroundColor: colors.overlay,
            },
          ]}
        >
          <ActivityIndicator size="small" color="#FFFFFF" />
        </View>
      ) : onPress ? (
        <View
          style={[
            styles.cameraDot,
            {
              backgroundColor: colors.primary,
              borderColor: colors.background,
            },
          ]}
        >
          <Camera size={10} color={colors.primaryFg} />
        </View>
      ) : null}
    </View>
  );

  if (onPress) {
    return (
      <Pressable
        testID={testID}
        onPress={onPress}
        disabled={uploading}
        accessibilityRole="button"
        accessibilityLabel="查看或更换候选头像"
        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
        style={({ pressed }) => [pressed && { opacity: 0.8 }]}
      >
        {content}
      </Pressable>
    );
  }

  return <View testID={testID}>{content}</View>;
}

export interface ArchitectAvatarSheetProps {
  visible: boolean;
  onClose: () => void;
  hasAvatar: boolean;
  avatarVersion: string;
  fallbackMediaId?: string | null;
  displayName: string;
  uploading: boolean;
  uploadProgress: number | null;
  onUploadAvatar: (
    file: Omit<MultipartFilePart, 'fieldName'> & { fieldName?: string },
  ) => void;
}

/**
 * 候选头像预览与上传替换底部抽屉。
 */
export function ArchitectAvatarSheet({
  visible,
  onClose,
  hasAvatar,
  avatarVersion,
  fallbackMediaId,
  displayName,
  uploading,
  uploadProgress,
  onUploadAvatar,
}: ArchitectAvatarSheetProps) {
  const { colors, radii, spacing } = useTheme();
  const [picking, setPicking] = useState(false);

  const avatarPath = hasAvatar ? getArchitectAvatarUrl(avatarVersion) : null;

  const dispatchPickedAsset = (asset: ImagePicker.ImagePickerAsset) => {
    const rawName =
      asset.fileName?.trim() ||
      `avatar-${Date.now()}.${asset.mimeType?.includes('png') ? 'png' : 'jpg'}`;
    const mimeType = guessArchitectUploadMimeType(rawName, asset.mimeType);
    onUploadAvatar({
      fieldName: 'avatar_file',
      fileUri: asset.uri,
      fileName: rawName,
      mimeType,
      sizeBytes: asset.fileSize ?? undefined,
    });
  };

  const handlePickFromLibrary = async () => {
    if (picking || uploading) {
      return;
    }
    setPicking(true);
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        toast.warn('未获得系统相册访问权限，请在系统设置中开启');
        return;
      }
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.9,
      });
      if (res.canceled || !res.assets || res.assets.length === 0) {
        return;
      }
      dispatchPickedAsset(res.assets[0]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '打开系统相册失败');
    } finally {
      setPicking(false);
    }
  };

  const handleTakePhoto = async () => {
    if (picking || uploading) {
      return;
    }
    setPicking(true);
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        toast.warn('未获得相机权限，请在系统设置中开启');
        return;
      }
      const res = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.9,
      });
      if (res.canceled || !res.assets || res.assets.length === 0) {
        return;
      }
      dispatchPickedAsset(res.assets[0]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '启动相机拍照失败');
    } finally {
      setPicking(false);
    }
  };

  return (
    <BottomSheetModal
      visible={visible}
      onClose={onClose}
      title="角色候选头像"
      subtitle="落盘时将自动作为该角色卡的正式头像写入媒体库"
      testID="architect-avatar-sheet"
    >
      <View style={{ gap: spacing.lg }}>
        <SurfaceCard variant="card" style={styles.previewCard}>
          <AuthImage
            path={avatarPath}
            mediaId={!hasAvatar ? fallbackMediaId : undefined}
            fallbackText={displayName}
            borderRadius={64}
            showLoadingIndicator
            style={{
              width: 128,
              height: 128,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          />

          <View style={styles.previewMeta}>
            <Text style={[styles.nameText, { color: colors.foreground }]}>
              {displayName}
            </Text>
            <PillBadge
              label={
                hasAvatar
                  ? '已提取/上传候选头像'
                  : fallbackMediaId
                    ? '当前沿用原卡头像'
                    : '暂未设置头像'
              }
              tone={hasAvatar ? 'online' : fallbackMediaId ? 'running' : 'neutral'}
              dot
            />
          </View>
        </SurfaceCard>

        {uploading ? (
          <View style={{ gap: 6 }}>
            <View style={styles.progressHeader}>
              <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
                正在上传候选头像...
              </Text>
              <Text
                style={{
                  fontSize: 12.5,
                  fontWeight: '600',
                  color: colors.accent,
                  fontFamily: 'monospace',
                }}
              >
                {uploadProgress !== null ? `${Math.round(uploadProgress)}%` : '传输中'}
              </Text>
            </View>
            <View
              style={[
                styles.progressTrack,
                {
                  backgroundColor: colors.sidebar,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <View
                style={[
                  styles.progressFill,
                  {
                    backgroundColor: colors.accent,
                    borderRadius: radii.pill,
                    width: `${Math.max(8, Math.min(100, uploadProgress ?? 30))}%`,
                  },
                ]}
              />
            </View>
          </View>
        ) : null}

        <View style={{ gap: spacing.sm }}>
          <PrimaryButton
            testID="architect-avatar-library-btn"
            label="从相册选择并裁剪"
            variant="primary"
            fullWidth
            loading={uploading}
            disabled={picking || uploading}
            icon={<ImagePlus size={17} color={colors.primaryFg} />}
            onPress={() => void handlePickFromLibrary()}
          />
          <PrimaryButton
            testID="architect-avatar-camera-btn"
            label="使用相机拍摄"
            variant="secondary"
            fullWidth
            disabled={picking || uploading}
            icon={<Camera size={17} color={colors.foreground} />}
            onPress={() => void handleTakePhoto()}
          />
        </View>

        <View
          style={[
            styles.tipRow,
            {
              backgroundColor: colors.card,
              borderColor: colors.borderSubtle,
              borderRadius: radii.md,
            },
          ]}
        >
          <Sparkles size={14} color={colors.accent} />
          <Text style={[styles.tipText, { color: colors.foregroundMuted }]}>
            导入酒馆 PNG 或 CharX 时已自动提取主头像；你可随时在此手工替换为任意新图片。
          </Text>
        </View>
      </View>
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  thumbOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cameraDot: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewCard: {
    alignItems: 'center',
    paddingVertical: 20,
    gap: 12,
  },
  previewMeta: {
    alignItems: 'center',
    gap: 6,
  },
  nameText: {
    fontSize: 16,
    fontWeight: '600',
  },
  progressHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  progressTrack: {
    height: 6,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
  },
  tipRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 10,
    borderWidth: 1,
  },
  tipText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
});
