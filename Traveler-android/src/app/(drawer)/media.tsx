/**
 * 媒体库视图（src/app/(drawer)/media.tsx）。
 * 100% 对齐 Traveler-web/src/components/views/MediaGalleryView.tsx 与移动端开发手册 4.6 节：
 * - 顶部角色卡横向筛选胶囊条（全部 + 各卡片名）+ 来源/状态筛选；
 * - 双列圆角网格缩略图（FlashList numColumns={2}），触底自动分页拉取 listMediaPage，支持下拉刷新；
 * - 实时融合 useStreamStore.mediaStatusMap，展示 pending 骨架 / failed / ready（AuthImage）；
 * - 点击 ready 图片解析本地缓存 URI 并调用 useUIStore.openLightbox 打开全屏 ImageLightbox 查看 Prompt 与保存相册。
 */

import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { DrawerActions, useNavigation } from '@react-navigation/native';
import { useRouter, type Href } from 'expo-router';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { FlashList } from '@shopify/flash-list';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  Clock,
  Image as ImageIcon,
  Menu,
  RefreshCw,
  Sparkles,
  Upload,
} from 'lucide-react-native';
import { listCards, listMediaPage, queryKeys } from '@/api/endpoints';
import { mediaCache } from '@/api/mediaCache';
import type {
  MediaAssetWithUrl,
  MediaSourceFilter,
  MediaStatus,
} from '@/api/types';
import { AuthImage, LoadingSpinner, toast } from '@/components/common';
import { EmptyState, PillBadge } from '@/components/ui';
import { formatTimestamp } from '@/lib/utils';
import { useStreamStore } from '@/stores/useStreamStore';
import { useUIStore } from '@/stores/useUIStore';
import { useTheme } from '@/theme';

type MediaFilterKind = 'all' | 'generated' | 'uploaded' | 'pending';

const MEDIA_PAGE_SIZE = 24;

const SOURCE_FILTERS: ReadonlyArray<{
  id: MediaFilterKind;
  label: string;
  testID: string;
}> = [
  { id: 'all', label: '全部', testID: 'media-source-all' },
  { id: 'generated', label: 'AI 生图', testID: 'media-source-generated' },
  { id: 'uploaded', label: '用户上传', testID: 'media-source-uploaded' },
  { id: 'pending', label: '生成中', testID: 'media-source-pending' },
];

interface ResolvedMediaItem extends MediaAssetWithUrl {
  isAi: boolean;
}

function isAiGeneratedAsset(
  asset: MediaAssetWithUrl,
  resolvedStatus: MediaStatus,
): boolean {
  return Boolean(asset.prompt_used?.trim()) || resolvedStatus !== 'ready';
}

export default function MediaGalleryScreen() {
  const { colors, radii, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const router = useRouter();

  const [selectedCardId, setSelectedCardId] = useState<string>('');
  const [filterKind, setFilterKind] = useState<MediaFilterKind>('all');
  const [openingId, setOpeningId] = useState<string | null>(null);

  const mediaStatusMap = useStreamStore((s) => s.mediaStatusMap);
  const openLightbox = useUIStore((s) => s.openLightbox);

  const { data: cards = [] } = useQuery({
    queryKey: queryKeys.cards,
    queryFn: listCards,
    staleTime: 20_000,
  });

  const queryParams = useMemo(() => {
    const source: MediaSourceFilter | undefined =
      filterKind === 'generated'
        ? 'generated'
        : filterKind === 'uploaded'
          ? 'uploaded'
          : undefined;
    const status: MediaStatus | undefined =
      filterKind === 'pending'
        ? 'pending'
        : filterKind === 'uploaded'
          ? 'ready'
          : undefined;
    return {
      card_id: selectedCardId || undefined,
      status,
      source,
      limit: MEDIA_PAGE_SIZE,
    };
  }, [selectedCardId, filterKind]);

  const {
    data,
    isLoading,
    isFetching,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
    error,
    refetch,
  } = useInfiniteQuery({
    queryKey: queryKeys.media(queryParams),
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      listMediaPage({
        ...queryParams,
        offset: pageParam,
      }),
    getNextPageParam: (lastPage, allPages) => {
      const loadedCount = allPages.reduce(
        (sum, page) => sum + page.items.length,
        0,
      );
      if (lastPage.items.length === 0) {
        return undefined;
      }
      if (typeof lastPage.has_more === 'boolean') {
        return lastPage.has_more ? loadedCount : undefined;
      }
      if (typeof lastPage.total === 'number') {
        return loadedCount < lastPage.total ? loadedCount : undefined;
      }
      return lastPage.items.length >= MEDIA_PAGE_SIZE ? loadedCount : undefined;
    },
    staleTime: 15_000,
  });

  const assets = useMemo(() => {
    const seen = new Set<string>();
    const merged: MediaAssetWithUrl[] = [];
    for (const page of data?.pages ?? []) {
      for (const item of page.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
    }
    return merged;
  }, [data]);

  const totalCount = useMemo(() => {
    const pages = data?.pages ?? [];
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const total = pages[i]?.total;
      if (typeof total === 'number') {
        return total;
      }
    }
    return undefined;
  }, [data]);

  const cardNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of cards) {
      map.set(c.id, c.name);
    }
    return map;
  }, [cards]);

  const displayedAssets = useMemo<ResolvedMediaItem[]>(() => {
    return assets
      .map((item) => {
        const realtime = mediaStatusMap[item.id];
        const status: MediaStatus = realtime?.status ?? item.status;
        const promptUsed = realtime?.promptUsed ?? item.prompt_used;
        return {
          ...item,
          status,
          prompt_used: promptUsed,
          isAi: isAiGeneratedAsset(
            { ...item, prompt_used: promptUsed },
            status,
          ),
        };
      })
      .filter((item) => {
        if (filterKind === 'all') {
          return true;
        }
        if (filterKind === 'pending') {
          return item.status === 'pending';
        }
        if (filterKind === 'generated') {
          return item.isAi;
        }
        return !item.isAi && item.status === 'ready';
      });
  }, [assets, mediaStatusMap, filterKind]);

  const handleOpenMenu = () => {
    try {
      navigation.dispatch(DrawerActions.openDrawer());
    } catch {
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/(drawer)' as Href);
      }
    }
  };

  const handleOpenLightbox = async (item: ResolvedMediaItem) => {
    if (item.status !== 'ready' || openingId === item.id) {
      return;
    }
    const cardName = cardNameMap.get(item.card_id) ?? item.card_id;
    const typeLabel = item.isAi ? 'AI 生图' : '用户上传';
    setOpeningId(item.id);
    try {
      // 优先通过 mediaCache 获取本地缓存 file:// URI，保障 Direct 与 Relay 加密模式下灯箱稳定渲染与保存相册
      const localUri = await mediaCache.getCachedMediaUri(item.id);
      openLightbox({
        uri: localUri,
        title: `${cardName} · ${typeLabel}`,
        caption: item.prompt_used ?? undefined,
        mediaId: item.id,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载原图失败');
    } finally {
      setOpeningId(null);
    }
  };

  return (
    <View
      testID="media-gallery-screen"
      style={[styles.screen, { backgroundColor: colors.background }]}
    >
      {/* 顶部安全区标题栏 */}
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
          testID="media-menu-btn"
          accessibilityRole="button"
          accessibilityLabel="打开导航菜单"
          hitSlop={touchTarget.hitSlop}
          onPress={handleOpenMenu}
          style={({ pressed }) => [
            styles.iconBtn,
            {
              backgroundColor: pressed ? colors.surfaceActive : 'transparent',
              borderRadius: radii.pill,
            },
          ]}
        >
          <Menu size={20} color={colors.foreground} />
        </Pressable>

        <View style={styles.titleBox}>
          <Text style={[styles.headerTitle, { color: colors.foreground }]}>
            媒体库
          </Text>
          <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            {typeof totalCount === 'number'
              ? `已加载 ${displayedAssets.length} / 共 ${totalCount} 项`
              : `已加载 ${displayedAssets.length} 项`}
          </Text>
        </View>

        <Pressable
          testID="media-refresh-btn"
          accessibilityRole="button"
          accessibilityLabel="刷新媒体库"
          hitSlop={touchTarget.hitSlop}
          disabled={isFetching && !isFetchingNextPage}
          onPress={() => void refetch()}
          style={({ pressed }) => [
            styles.iconBtn,
            {
              backgroundColor: pressed ? colors.surfaceActive : colors.sidebar,
              borderRadius: radii.pill,
              opacity: isFetching && !isFetchingNextPage ? 0.55 : 1,
            },
          ]}
        >
          {isFetching && !isFetchingNextPage ? (
            <ActivityIndicator size="small" color={colors.accent} />
          ) : (
            <RefreshCw size={16} color={colors.foregroundMuted} />
          )}
        </Pressable>
      </View>

      {/* 顶部筛选控制区：角色卡横向胶囊 + 来源筛选 */}
      <View
        style={[
          styles.filterBar,
          {
            backgroundColor: colors.card,
            borderBottomColor: colors.borderSubtle,
          },
        ]}
      >
        {/* 角色卡筛选胶囊条 */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterScroll}
        >
          <Pressable
            testID="media-filter-all"
            accessibilityRole="button"
            accessibilityLabel="筛选全部角色卡媒体"
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              setSelectedCardId('');
            }}
            style={[
              styles.cardPill,
              {
                backgroundColor:
                  selectedCardId === '' ? colors.primary : colors.background,
                borderColor:
                  selectedCardId === '' ? colors.primary : colors.border,
                borderRadius: radii.pill,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 12.5,
                fontWeight: '600',
                color:
                  selectedCardId === ''
                    ? colors.primaryFg
                    : colors.foregroundMuted,
              }}
            >
              全部角色 ({cards.length})
            </Text>
          </Pressable>

          {cards.map((card) => {
            const active = selectedCardId === card.id;
            return (
              <Pressable
                key={card.id}
                testID={`media-filter-card-${card.id}`}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setSelectedCardId(card.id);
                }}
                style={[
                  styles.cardPill,
                  {
                    backgroundColor: active
                      ? colors.accentSoft
                      : colors.background,
                    borderColor: active ? colors.accent : colors.border,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 12.5,
                    fontWeight: active ? '600' : '500',
                    color: active ? colors.accent : colors.foreground,
                    maxWidth: 120,
                  }}
                >
                  {card.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        {/* 来源 / 状态筛选条 */}
        <View style={styles.sourceRow}>
          {SOURCE_FILTERS.map((opt) => {
            const active = filterKind === opt.id;
            return (
              <Pressable
                key={opt.id}
                testID={opt.testID}
                accessibilityRole="button"
                accessibilityLabel={`筛选${opt.label}`}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setFilterKind(opt.id);
                }}
                style={[
                  styles.sourceChip,
                  {
                    backgroundColor: active
                      ? colors.accentSoft
                      : colors.background,
                    borderColor: active ? colors.accent : colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: active ? '600' : '500',
                    color: active ? colors.accent : colors.foregroundMuted,
                  }}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* 双列圆角媒体网格 */}
      <View style={styles.listWrap}>
        {error ? (
          <EmptyState
            icon={<AlertCircle size={24} color={colors.danger} />}
            title="加载媒体资源失败"
            description={error instanceof Error ? error.message : '未知错误'}
            actionLabel="重试"
            onAction={() => void refetch()}
          />
        ) : isLoading ? (
          <LoadingSpinner fullScreen label="正在加载媒体库..." />
        ) : displayedAssets.length === 0 ? (
          <EmptyState
            icon={<ImageIcon size={24} color={colors.foregroundMuted} />}
            title="暂无符合条件的媒体资源"
            description="在对话中上传图片或由角色主动生成配图后，所有媒体资产会自动汇集在此方便回看与保存到相册。"
          />
        ) : (
          <FlashList
            data={displayedAssets}
            numColumns={2}
            estimatedItemSize={230}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.gridContent}
            refreshControl={
              <RefreshControl
                refreshing={isFetching && !isFetchingNextPage}
                onRefresh={() => void refetch()}
                tintColor={colors.accent}
              />
            }
            onEndReachedThreshold={0.45}
            onEndReached={() => {
              if (hasNextPage && !isFetchingNextPage) {
                void fetchNextPage();
              }
            }}
            ListFooterComponent={
              isFetchingNextPage ? (
                <LoadingSpinner label="正在加载更多媒体..." />
              ) : (
                <Text
                  style={{
                    textAlign: 'center',
                    paddingVertical: 16,
                    fontSize: 11.5,
                    color: colors.foregroundExtraMuted,
                  }}
                >
                  {hasNextPage ? '上拉加载更多' : '已展示全部媒体资产'}
                </Text>
              )
            }
            renderItem={({ item, index }) => {
              const cardName = cardNameMap.get(item.card_id) ?? item.card_id;
              const isLeftCol = index % 2 === 0;
              const typeLabel =
                item.status === 'pending'
                  ? '生成中'
                  : item.status === 'failed'
                    ? '生成失败'
                    : item.isAi
                      ? 'AI 生图'
                      : '用户上传';

              return (
                <View
                  style={[
                    styles.gridCell,
                    {
                      paddingLeft: isLeftCol ? 12 : 5,
                      paddingRight: isLeftCol ? 5 : 12,
                    },
                  ]}
                >
                  <Pressable
                    testID={`media-card-${item.id}`}
                    disabled={item.status !== 'ready'}
                    onPress={() => void handleOpenLightbox(item)}
                    style={({ pressed }) => [
                      styles.mediaCard,
                      {
                        backgroundColor: colors.card,
                        borderColor: colors.border,
                        borderRadius: radii.card,
                        opacity:
                          pressed && item.status === 'ready' ? 0.88 : 1,
                      },
                    ]}
                  >
                    {/* 缩略图区域 */}
                    <View
                      style={[
                        styles.thumbBox,
                        { backgroundColor: colors.sidebar },
                      ]}
                    >
                      {item.status === 'pending' ? (
                        <View style={styles.statePlaceholder}>
                          <ActivityIndicator
                            size="small"
                            color={colors.accent}
                          />
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            正在后台绘制配图...
                          </Text>
                          <Text
                            style={{
                              fontSize: 11,
                              color: colors.foregroundMuted,
                            }}
                          >
                            完成后自动刷新
                          </Text>
                        </View>
                      ) : item.status === 'failed' ? (
                        <View
                          style={[
                            styles.statePlaceholder,
                            { backgroundColor: colors.dangerSoft },
                          ]}
                        >
                          <AlertCircle size={20} color={colors.danger} />
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: '600',
                              color: colors.danger,
                            }}
                          >
                            生图任务失败
                          </Text>
                        </View>
                      ) : (
                        <AuthImage
                          mediaId={item.id}
                          fallbackText={cardName}
                          showLoadingIndicator
                          borderRadius={0}
                          style={styles.thumbImage}
                        />
                      )}

                      {/* 左上角类型徽标 */}
                      <View style={styles.cornerBadge}>
                        <PillBadge
                          label={typeLabel}
                          tone={
                            item.status === 'pending'
                              ? 'running'
                              : item.status === 'failed'
                                ? 'danger'
                                : item.isAi
                                  ? 'accent'
                                  : 'neutral'
                          }
                          icon={
                            item.isAi ? (
                              <Sparkles size={10} color={colors.accent} />
                            ) : (
                              <Upload
                                size={10}
                                color={colors.foregroundMuted}
                              />
                            )
                          }
                        />
                      </View>

                      {openingId === item.id ? (
                        <View style={styles.openingOverlay}>
                          <ActivityIndicator size="small" color="#FFFFFF" />
                        </View>
                      ) : null}
                    </View>

                    {/* 底部角色与 Prompt 元信息 */}
                    <View style={styles.metaArea}>
                      <View style={styles.metaTopRow}>
                        <Text
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            fontSize: 12,
                            fontWeight: '600',
                            color: colors.foreground,
                          }}
                        >
                          {cardName}
                        </Text>
                        <View style={styles.timeRow}>
                          <Clock size={10} color={colors.foregroundExtraMuted} />
                          <Text
                            style={{
                              fontSize: 10.5,
                              color: colors.foregroundExtraMuted,
                            }}
                          >
                            {formatTimestamp(item.created_at, 'datetime')}
                          </Text>
                        </View>
                      </View>
                      <Text
                        numberOfLines={2}
                        style={{
                          marginTop: 4,
                          fontSize: 11,
                          lineHeight: 15.5,
                          color: colors.foregroundMuted,
                        }}
                      >
                        {item.prompt_used
                          ? item.prompt_used
                          : item.isAi
                            ? '无附带提示词记录'
                            : '对话上传图片附件'}
                      </Text>
                    </View>
                  </Pressable>
                </View>
              );
            }}
          />
        )}
      </View>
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
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    gap: 8,
  },
  iconBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleBox: {
    flex: 1,
    alignItems: 'center',
  },
  headerTitle: {
    fontSize: 16.5,
    fontWeight: '600',
  },
  filterBar: {
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    paddingTop: 10,
    paddingBottom: 10,
    gap: 8,
  },
  filterScroll: {
    paddingHorizontal: 12,
    gap: 8,
  },
  cardPill: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  sourceRow: {
    flexDirection: 'row',
    paddingHorizontal: 12,
    gap: 6,
  },
  sourceChip: {
    flex: 1,
    borderWidth: 1,
    paddingVertical: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listWrap: {
    flex: 1,
  },
  gridContent: {
    paddingTop: 12,
    paddingBottom: 24,
  },
  gridCell: {
    width: '100%',
    paddingBottom: 10,
  },
  mediaCard: {
    overflow: 'hidden',
    borderWidth: 1,
  },
  thumbBox: {
    width: '100%',
    aspectRatio: 4 / 3,
    position: 'relative',
    overflow: 'hidden',
  },
  thumbImage: {
    width: '100%',
    height: '100%',
  },
  statePlaceholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
    gap: 6,
  },
  cornerBadge: {
    position: 'absolute',
    left: 8,
    top: 8,
  },
  openingOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaArea: {
    padding: 10,
  },
  metaTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  timeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
});
