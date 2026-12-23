/**
 * 酒馆原始角色卡画廊（src/app/(drawer)/card-gallery.tsx）。
 * - 展示所有通过构建师导入或直接上传归档的酒馆角色卡（PNG / JSON / .charx）；
 * - 支持封面预览、详情查看（场景、开场白预览、世界书目录）、直接上传与下载保存到本机。
 */

import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { DrawerActions, useNavigation } from '@react-navigation/native';
import { useRouter, type Href } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FlashList } from '@shopify/flash-list';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import * as MediaLibrary from 'expo-media-library';
import {
  BookOpen,
  Download,
  Eye,
  FileArchive,
  FileJson2,
  Menu,
  Search,
  Trash2,
  Upload,
  Wand2,
} from 'lucide-react-native';
import {
  deleteGalleryCard,
  downloadGalleryCardToFile,
  listCards,
  listGalleryCards,
  queryKeys,
  uploadGalleryCard,
} from '@/api/endpoints';
import type { STCardGalleryItem } from '@/api/types';
import {
  AuthImage,
  ConfirmDialog,
  LoadingSpinner,
  toast,
} from '@/components/common';
import {
  BottomSheetModal,
  EmptyState,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
import {
  ALLOWED_ST_EXT_RE,
  MAX_ST_UPLOAD_BYTES,
  guessArchitectUploadMimeType,
} from '@/components/architect/architectUtils';
import { formatFileSize, formatTimestamp } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { useTheme } from '@/theme';

export default function CardGalleryScreen() {
  const { colors, radii, spacing, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const router = useRouter();
  const queryClient = useQueryClient();
  const selectCard = useUIStore((s) => s.selectCard);
  const setArchitectEntryPreset = useUIStore((s) => s.setArchitectEntryPreset);
  const setActiveView = useUIStore((s) => s.setActiveView);

  const [searchQuery, setSearchQuery] = useState('');
  const [detailItem, setDetailItem] = useState<STCardGalleryItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<STCardGalleryItem | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [importingId, setImportingId] = useState<string | null>(null);

  const { data: cards = [] } = useQuery({
    queryKey: queryKeys.cards,
    queryFn: listCards,
    staleTime: 20_000,
  });

  const {
    data,
    isLoading,
    isRefetching,
    error,
    refetch,
  } = useQuery({
    queryKey: queryKeys.galleryCards,
    queryFn: () => listGalleryCards({ limit: 200, offset: 0 }),
    staleTime: 15_000,
  });

  const items = data?.items ?? [];

  const cardNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of cards) {
      map.set(c.id, c.name);
    }
    return map;
  }, [cards]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return items;
    }
    return items.filter(
      (it) =>
        it.card_name.toLowerCase().includes(q) ||
        it.original_filename.toLowerCase().includes(q) ||
        it.creator.toLowerCase().includes(q) ||
        it.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [items, searchQuery]);

  const uploadMutation = useMutation({
    mutationFn: async () => {
      const result = await DocumentPicker.getDocumentAsync({
        type: ['image/png', 'application/json', 'application/octet-stream', '*/*'],
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (result.canceled || !result.assets || result.assets.length === 0) {
        return null;
      }
      const asset = result.assets[0];
      const fileName = asset.name || 'character.png';
      if (!ALLOWED_ST_EXT_RE.test(fileName)) {
        throw new Error('仅支持上传 .png、.json 或 .charx 格式的酒馆角色卡');
      }
      if (typeof asset.size === 'number' && asset.size > MAX_ST_UPLOAD_BYTES) {
        throw new Error('上传文件超过 30MB 体积上限');
      }
      return uploadGalleryCard({
        fileUri: asset.uri,
        fileName,
        mimeType: guessArchitectUploadMimeType(fileName, asset.mimeType),
        sizeBytes: asset.size,
      });
    },
    onSuccess: (created) => {
      if (!created) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.galleryCards });
      toast.success(`已归档酒馆原卡「${created.card_name}」`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '上传酒馆原卡失败');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (itemId: string) => deleteGalleryCard(itemId),
    onSuccess: () => {
      const removedId = deleteTarget?.id;
      setDeleteTarget(null);
      if (detailItem && removedId && detailItem.id === removedId) {
        setDetailItem(null);
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.galleryCards });
      toast.success('已删除画廊归档');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除失败');
    },
  });

  const handleDownload = async (item: STCardGalleryItem) => {
    if (downloadingId) {
      return;
    }
    setDownloadingId(item.id);
    try {
      const safeExt = item.source_format || 'png';
      const safeName = (item.original_filename || `${item.card_name}.${safeExt}`).replace(
        /[\\/:*?"<>|]/g,
        '_',
      );
      const baseDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory ?? '';
      const localUri = `${baseDir}gallery_${item.id}_${safeName}`;
      await downloadGalleryCardToFile(item.id, localUri);

      if (item.has_cover_image && Platform.OS !== 'web') {
        const perm = await MediaLibrary.requestPermissionsAsync();
        if (perm.granted) {
          await MediaLibrary.saveToLibraryAsync(localUri);
          toast.success(`已保存原卡图片「${safeName}」至系统相册`);
          return;
        }
      }

      if (Platform.OS === 'android' && FileSystem.StorageAccessFramework) {
        const perm =
          await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
        if (perm.granted) {
          const destUri = await FileSystem.StorageAccessFramework.createFileAsync(
            perm.directoryUri,
            safeName,
            item.mime_type || 'application/octet-stream',
          );
          const b64 = await FileSystem.readAsStringAsync(localUri, {
            encoding: FileSystem.EncodingType.Base64,
          });
          await FileSystem.writeAsStringAsync(destUri, b64, {
            encoding: FileSystem.EncodingType.Base64,
          });
          toast.success(`已导出原卡「${safeName}」到所选目录`);
          return;
        }
      }

      const docDir = FileSystem.documentDirectory;
      if (docDir) {
        const persisted = `${docDir}${safeName}`;
        await FileSystem.copyAsync({ from: localUri, to: persisted });
        toast.success(`已下载至应用文档目录：${safeName}`);
      } else {
        toast.success(`已下载至本地缓存：${safeName}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '下载原卡失败');
    } finally {
      setDownloadingId(null);
    }
  };

  const handleSendToArchitect = async (item: STCardGalleryItem) => {
    if (importingId) {
      return;
    }
    setImportingId(item.id);
    try {
      const safeExt = item.source_format || 'png';
      const safeName = (
        item.original_filename || `${item.card_name}.${safeExt}`
      ).replace(/[\\/:*?"<>|]/g, '_');
      const baseDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory ?? '';
      const localUri = `${baseDir}architect_import_${item.id}_${safeName}`;
      await downloadGalleryCardToFile(item.id, localUri);

      setDetailItem(null);
      setArchitectEntryPreset({
        mode: 'import_st',
        importFile: {
          fileUri: localUri,
          fileName: safeName,
          mimeType: guessArchitectUploadMimeType(safeName, item.mime_type),
          sizeBytes: item.file_size,
        },
      });
      setActiveView('architect');
      router.navigate('/(drawer)/architect' as Href);
      toast.success(`已将「${item.card_name}」送入构建师导入`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '载入原卡至构建师失败');
    } finally {
      setImportingId(null);
    }
  };

  return (
    <View
      testID="card-gallery-screen"
      style={[styles.screen, { backgroundColor: colors.background }]}
    >
      {/* 顶栏 */}
      <View
        style={[
          styles.topBar,
          {
            paddingTop: insets.top + 8,
            borderBottomColor: colors.borderSubtle,
            backgroundColor: colors.background,
          },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="打开导航菜单"
          hitSlop={touchTarget.hitSlop}
          onPress={() => {
            void Haptics.selectionAsync().catch(() => {});
            navigation.dispatch(DrawerActions.openDrawer());
          }}
          style={styles.iconBtn}
        >
          <Menu size={20} color={colors.foreground} />
        </Pressable>

        <View style={{ flex: 1, minWidth: 0 }}>
          <Text
            numberOfLines={1}
            style={{ fontSize: 16, fontWeight: '700', color: colors.foreground }}
          >
            角色卡画廊 ({items.length})
          </Text>
          <Text
            numberOfLines={1}
            style={{ fontSize: 11.5, color: colors.foregroundMuted }}
          >
            查看与下载已上传的酒馆原卡
          </Text>
        </View>

        <Pressable
          testID="card-gallery-upload-btn"
          accessibilityRole="button"
          accessibilityLabel="上传酒馆原卡"
          disabled={uploadMutation.isPending}
          onPress={() => uploadMutation.mutate()}
          style={[
            styles.uploadBtn,
            {
              backgroundColor: colors.primary,
              borderRadius: radii.pill,
              opacity: uploadMutation.isPending ? 0.65 : 1,
            },
          ]}
        >
          {uploadMutation.isPending ? (
            <ActivityIndicator size="small" color={colors.primaryFg} />
          ) : (
            <Upload size={14} color={colors.primaryFg} />
          )}
          <Text
            style={{
              fontSize: 12,
              fontWeight: '600',
              color: colors.primaryFg,
            }}
          >
            上传原卡
          </Text>
        </Pressable>
      </View>

      {/* 搜索条 */}
      <View style={{ paddingHorizontal: spacing.md, paddingVertical: 10 }}>
        <View
          style={[
            styles.searchBox,
            {
              backgroundColor: colors.sidebar,
              borderColor: colors.border,
              borderRadius: radii.md,
            },
          ]}
        >
          <Search size={15} color={colors.foregroundMuted} />
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="搜索角色卡名、作者或标签..."
            placeholderTextColor={colors.foregroundExtraMuted}
            style={[styles.searchInput, { color: colors.foreground }]}
          />
        </View>
      </View>

      {/* 主列表 */}
      {isLoading ? (
        <LoadingSpinner fullScreen label="正在加载酒馆角色卡画廊..." />
      ) : error ? (
        <EmptyState
          icon={<BookOpen size={28} color={colors.danger} />}
          title="加载画廊失败"
          description={error instanceof Error ? error.message : '请检查网络连接'}
          actionLabel="重新加载"
          onAction={() => void refetch()}
        />
      ) : filteredItems.length === 0 ? (
        <EmptyState
          icon={<BookOpen size={28} color={colors.foregroundMuted} />}
          title={items.length === 0 ? '画廊暂无酒馆角色卡' : '未找到匹配的原卡'}
          description="通过构建师导入酒馆原卡时会自动归档到这里，也可以点击右上角「上传原卡」直接收藏。"
          actionLabel="上传酒馆原卡"
          onAction={() => uploadMutation.mutate()}
        />
      ) : (
        <FlashList
          data={filteredItems}
          keyExtractor={(it) => it.id}
          estimatedItemSize={220}
          contentContainerStyle={{
            paddingHorizontal: spacing.md,
            paddingBottom: insets.bottom + 24,
          }}
          refreshControl={
            <RefreshControl
              refreshing={isRefetching}
              onRefresh={() => void refetch()}
              tintColor={colors.accent}
            />
          }
          renderItem={({ item }) => {
            const linkedName = item.card_id ? cardNameMap.get(item.card_id) : null;
            return (
              <SurfaceCard variant="card" style={{ marginBottom: 12, gap: 10 }}>
                <View style={{ flexDirection: 'row', gap: 12 }}>
                  <View
                    style={[
                      styles.coverThumb,
                      {
                        backgroundColor: colors.sidebar,
                        borderColor: colors.borderSubtle,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    {item.has_cover_image && item.cover_url ? (
                      <AuthImage
                        path={item.cover_url}
                        fallbackText={item.card_name}
                        borderRadius={radii.md}
                        style={{ width: '100%', height: '100%' }}
                      />
                    ) : item.source_format === 'charx' ? (
                      <FileArchive size={26} color={colors.foregroundMuted} />
                    ) : (
                      <FileJson2 size={26} color={colors.foregroundMuted} />
                    )}
                  </View>

                  <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          fontSize: 15,
                          fontWeight: '700',
                          color: colors.foreground,
                        }}
                      >
                        {item.card_name}
                      </Text>
                      <PillBadge
                        label={(item.card_spec || item.source_format).toUpperCase()}
                        tone="neutral"
                      />
                    </View>
                    <Text
                      numberOfLines={1}
                      style={{ fontSize: 12, color: colors.foregroundMuted }}
                    >
                      {item.creator ? `作者：${item.creator}` : item.original_filename}
                      {item.character_version ? ` · v${item.character_version}` : ''}
                    </Text>
                    <Text
                      style={{ fontSize: 11.5, color: colors.foregroundExtraMuted }}
                    >
                      开场白 {item.greetings_count} · 世界书 {item.worldbook_count} ·{' '}
                      {formatFileSize(item.file_size)}
                    </Text>
                    {linkedName && item.card_id ? (
                      <Pressable
                        onPress={() => {
                          selectCard(item.card_id!);
                          router.navigate('/(drawer)' as Href);
                        }}
                        style={{ alignSelf: 'flex-start', marginTop: 2 }}
                      >
                        <PillBadge label={`已建卡：${linkedName}`} tone="accent" />
                      </Pressable>
                    ) : null}
                  </View>
                </View>

                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <View style={{ flex: 1 }}>
                    <PrimaryButton
                      label="导入建卡"
                      variant="primary"
                      size="sm"
                      fullWidth
                      loading={importingId === item.id}
                      icon={<Wand2 size={14} color={colors.primaryFg} />}
                      onPress={() => void handleSendToArchitect(item)}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <PrimaryButton
                      label="详情"
                      variant="secondary"
                      size="sm"
                      fullWidth
                      icon={<Eye size={14} color={colors.foreground} />}
                      onPress={() => setDetailItem(item)}
                    />
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="下载原始角色卡文件"
                    disabled={downloadingId === item.id}
                    onPress={() => void handleDownload(item)}
                    style={[
                      styles.deleteBtn,
                      {
                        borderColor: colors.border,
                        borderRadius: radii.md,
                        opacity: downloadingId === item.id ? 0.55 : 1,
                      },
                    ]}
                  >
                    {downloadingId === item.id ? (
                      <ActivityIndicator size="small" color={colors.accent} />
                    ) : (
                      <Download size={15} color={colors.foreground} />
                    )}
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="删除画廊归档"
                    onPress={() => setDeleteTarget(item)}
                    style={[
                      styles.deleteBtn,
                      {
                        borderColor: colors.border,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    <Trash2 size={15} color={colors.danger} />
                  </Pressable>
                </View>
              </SurfaceCard>
            );
          }}
        />
      )}

      {/* 详情底部抽屉 */}
      <BottomSheetModal
        visible={Boolean(detailItem)}
        onClose={() => setDetailItem(null)}
        title={detailItem?.card_name ?? '原卡详情'}
      >
        {detailItem ? (
          <ScrollView
            style={{ maxHeight: 520 }}
            contentContainerStyle={{ gap: 12, paddingBottom: 16 }}
          >
            {detailItem.has_cover_image && detailItem.cover_url ? (
              <View style={{ alignItems: 'center' }}>
                <AuthImage
                  path={detailItem.cover_url}
                  fallbackText={detailItem.card_name}
                  borderRadius={radii.card}
                  style={{ width: 180, height: 240 }}
                />
              </View>
            ) : null}

            <SurfaceCard variant="card" style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                原文件：{detailItem.original_filename}
              </Text>
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                作者：{detailItem.creator || '未标注'} · 版本：{detailItem.character_version || '-'}
              </Text>
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                体积：{formatFileSize(detailItem.file_size)} · 上传于{' '}
                {formatTimestamp(detailItem.created_at)}
              </Text>
              {detailItem.scenario ? (
                <Text
                  style={{
                    fontSize: 12.5,
                    color: colors.foreground,
                    marginTop: 4,
                    lineHeight: 18,
                  }}
                >
                  {detailItem.scenario}
                </Text>
              ) : null}
            </SurfaceCard>

            {detailItem.metadata?.greetings_preview &&
            detailItem.metadata.greetings_preview.length > 0 ? (
              <SurfaceCard variant="card" style={{ gap: 8 }}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: colors.foreground }}>
                  开场白预览 ({detailItem.metadata.greetings_preview.length})
                </Text>
                {detailItem.metadata.greetings_preview.map((g) => (
                  <View
                    key={g.index}
                    style={{
                      padding: 10,
                      borderRadius: radii.md,
                      backgroundColor: colors.sidebar,
                      gap: 4,
                    }}
                  >
                    <Text
                      style={{ fontSize: 12, fontWeight: '600', color: colors.foreground }}
                    >
                      #{g.index + 1} · {g.label}
                    </Text>
                    <Text
                      numberOfLines={4}
                      style={{ fontSize: 11.5, color: colors.foregroundMuted, lineHeight: 17 }}
                    >
                      {g.preview}
                    </Text>
                  </View>
                ))}
              </SurfaceCard>
            ) : null}

            <View style={{ gap: 8 }}>
              <PrimaryButton
                label="送入构建师导入建卡"
                variant="primary"
                fullWidth
                loading={importingId === detailItem.id}
                icon={<Wand2 size={16} color={colors.primaryFg} />}
                onPress={() => void handleSendToArchitect(detailItem)}
              />
              <PrimaryButton
                label="下载原始角色卡文件"
                variant="secondary"
                fullWidth
                loading={downloadingId === detailItem.id}
                icon={<Download size={16} color={colors.foreground} />}
                onPress={() => void handleDownload(detailItem)}
              />
            </View>
          </ScrollView>
        ) : null}
      </BottomSheetModal>

      <ConfirmDialog
        visible={Boolean(deleteTarget)}
        title="删除画廊原卡归档"
        description={`确认删除「${deleteTarget?.card_name ?? ''}」的原始酒馆文件归档吗？不会影响已建好的 Traveler 角色卡。`}
        confirmLabel="确认删除"
        destructive
        loading={deleteMutation.isPending}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) {
            deleteMutation.mutate(deleteTarget.id);
          }
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  uploadBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    height: 40,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: {
    flex: 1,
    fontSize: 13.5,
    paddingVertical: 0,
  },
  coverThumb: {
    width: 72,
    height: 96,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
  },
  deleteBtn: {
    width: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
  },
});
