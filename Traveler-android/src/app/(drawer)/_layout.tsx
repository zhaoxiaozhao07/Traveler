import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Drawer } from 'expo-router/drawer';
import { useRouter } from 'expo-router';
import type { DrawerContentComponentProps } from '@react-navigation/drawer';
import { FlashList } from '@shopify/flash-list';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  Activity,
  ArrowUpDown,
  Blocks,
  BookOpen,
  Image as ImageIcon,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sun,
  UserRound,
  X,
} from 'lucide-react-native';
import {
  deleteCard,
  getArchitectSession,
  listCards,
  markCardRead,
  queryKeys,
  rescanCards,
} from '@/api/endpoints';
import type { CardRecord } from '@/api/types';
import {
  AuthImage,
  ConfirmDialog,
  ConnectionStatusPill,
  toast,
} from '@/components/common';
import { HostSwitcherSheet } from '@/components/connection';
import { PillBadge } from '@/components/ui';
import { cleanupDeletedCardState } from '@/lib/cardCleanup';
import {
  getCardUiUnreadCount,
  useHostStore,
  useStreamStore,
  useUIStore,
  type ActiveView,
  type SidebarSortMode,
} from '@/stores';

const SORT_MODE_META: Record<
  SidebarSortMode,
  { label: string; next: SidebarSortMode }
> = {
  smart: { label: '智能排序', next: 'name' },
  name: { label: '按名称', next: 'default' },
  default: { label: '默认顺序', next: 'smart' },
};
import { useTheme, useThemeMode } from '@/theme';

const APP_ICON = require('../../../assets/icon.png');
const EMPTY_CARDS: CardRecord[] = [];

const SHORTCUT_ITEMS: Array<{
  route: 'card-gallery' | 'media' | 'scheduler' | 'capabilities';
  view: Exclude<ActiveView, 'chat' | 'architect' | 'settings'>;
  label: string;
  shortDesc: string;
  testID: string;
  icon: typeof ImageIcon;
}> = [
  {
    route: 'card-gallery',
    view: 'cardGallery',
    label: '角色卡画廊',
    shortDesc: '酒馆原卡',
    testID: 'drawer-shortcut-card-gallery',
    icon: BookOpen,
  },
  {
    route: 'media',
    view: 'media',
    label: '媒体库',
    shortDesc: '图片',
    testID: 'drawer-shortcut-media',
    icon: ImageIcon,
  },
  {
    route: 'scheduler',
    view: 'scheduler',
    label: '任务与心跳',
    shortDesc: '调度',
    testID: 'drawer-shortcut-scheduler',
    icon: Activity,
  },
  {
    route: 'capabilities',
    view: 'capabilities',
    label: '能力中心',
    shortDesc: 'Skills & MCP',
    testID: 'drawer-shortcut-capabilities',
    icon: Blocks,
  },
];

/**
 * 左侧滑出导航抽屉内容：
 * - 极简明亮 sidebar 背景；
 * - 顶部品牌与「扫描新卡」、角色搜索框、构建师建卡主入口（含未提交草稿提示）；
 * - 三项快捷能力紧凑卡片组；
 * - FlashList 高性能角色卡列表（40dp 圆形 AuthImage + 未读红点 + 44dp 单卡设置齿轮热区）；
 * - 底部连接状态胶囊（唤起 HostSwitcherSheet）+ 明暗主题快切 + 全局设置入口。
 */
function TravelerDrawerContent(props: DrawerContentComponentProps) {
  const { navigation, state } = props;
  const router = useRouter();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();
  const { colors, radii, spacing, touchTarget } = useTheme();
  const { isDark, setMode } = useThemeMode();

  const [searchQuery, setSearchQuery] = useState('');
  const [hostSheetOpen, setHostSheetOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<CardRecord | null>(null);

  const activeProfile = useHostStore((s) =>
    s.activeProfileId
      ? s.profiles.find((p) => p.id === s.activeProfileId) ?? null
      : null,
  );
  const connectionStatus = useHostStore((s) => s.connectionStatus);

  const activeCardId = useUIStore((s) => s.activeCardId);
  const unreadCounts = useUIStore((s) => s.unreadCounts);
  const draftsByCard = useUIStore((s) => s.draftsByCard);
  const sidebarSortMode = useUIStore((s) => s.sidebarSortMode);
  const selectCard = useUIStore((s) => s.selectCard);
  const setActiveView = useUIStore((s) => s.setActiveView);
  const setSidebarSortMode = useUIStore((s) => s.setSidebarSortMode);
  const setUITheme = useUIStore((s) => s.setTheme);
  const syncUnreadFromCards = useUIStore((s) => s.syncUnreadFromCards);
  const setArchitectEntryPreset = useUIStore((s) => s.setArchitectEntryPreset);

  const streamsByCard = useStreamStore((s) => s.streamsByCard);

  const currentRouteName = state.routes[state.index]?.name ?? 'index';

  const {
    data: cardsData,
    isLoading: isLoadingCards,
    isSuccess: isCardsSuccess,
  } = useQuery({
    queryKey: queryKeys.cards,
    queryFn: listCards,
    enabled: Boolean(activeProfile),
    staleTime: 10_000,
  });
  const cards = cardsData ?? EMPTY_CARDS;

  // 仅在真正拉取到服务端角色卡列表后同步未读数与选中态，避免未就绪或断网失败期空数组引用抖动引发死循环或误清空选中卡
  useEffect(() => {
    if (!isCardsSuccess || !cardsData) {
      return;
    }
    syncUnreadFromCards(cardsData);
    const ui = useUIStore.getState();
    const currentSelected = ui.activeCardId;
    if (cardsData.length === 0) {
      if (currentSelected !== null) {
        ui.setActiveCardId(null);
      }
      return;
    }
    if (!currentSelected || !cardsData.some((c) => c.id === currentSelected)) {
      ui.setActiveCardId(cardsData[0].id);
    }
  }, [cardsData, isCardsSuccess, syncUnreadFromCards]);

  // 检测角色卡构建师是否存在未落盘草稿
  const { data: architectSessionRes } = useQuery({
    queryKey: queryKeys.architectSession,
    queryFn: getArchitectSession,
    enabled: Boolean(activeProfile),
    staleTime: 30_000,
  });

  const hasPendingArchitectDraft = Boolean(
    architectSessionRes?.session &&
      (architectSessionRes.session.has_dirty_changes ||
        architectSessionRes.session.status === 'drafting'),
  );

  const rescanMutation = useMutation({
    mutationFn: rescanCards,
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.cards, res.cards);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(`扫描完成，当前共 ${res.count} 张角色卡`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '扫描角色卡失败');
    },
  });

  const deleteCardMutation = useMutation({
    mutationFn: (card: CardRecord) => deleteCard(card.id),
    onSuccess: (_res, card) => {
      setDeleteTarget(null);
      cleanupDeletedCardState(queryClient, card.id);
      toast.success(`已彻底删除角色卡「${card.name}」`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除角色卡失败');
    },
  });

  const filteredCards = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matched = q
      ? cards.filter(
          (c) =>
            c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q),
        )
      : [...cards];

    if (sidebarSortMode === 'name') {
      return [...matched].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    }

    if (sidebarSortMode === 'smart') {
      const score = (c: CardRecord): number => {
        const streaming = Boolean(streamsByCard[c.id]?.isStreaming);
        const unread =
          c.id in unreadCounts ? unreadCounts[c.id] : getCardUiUnreadCount(c);
        const hasDraft = Boolean(draftsByCard[c.id]?.text?.trim());
        let s = 0;
        if (streaming) s += 4;
        if (unread > 0) s += 2;
        if (hasDraft) s += 1;
        return s;
      };
      return [...matched].sort((a, b) => score(b) - score(a));
    }

    return matched;
  }, [cards, draftsByCard, searchQuery, sidebarSortMode, streamsByCard, unreadCounts]);

  const sortMeta = SORT_MODE_META[sidebarSortMode];

  const handleSelectCard = useCallback(
    (card: CardRecord) => {
      void Haptics.selectionAsync().catch(() => {});
      const serverUnread = getCardUiUnreadCount(card);
      const localUnread = unreadCounts[card.id] ?? 0;
      const hasUnread = serverUnread > 0 || localUnread > 0;

      selectCard(card.id);
      navigation.closeDrawer();
      router.navigate('/(drawer)');

      if (hasUnread) {
        queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
          prev?.map((item) =>
            item.id === card.id
              ? { ...item, ui_unread_proactive_count: 0 }
              : item,
          ),
        );
        void markCardRead(card.id).catch(() => {});
      }
    },
    [navigation, queryClient, router, selectCard, unreadCounts],
  );

  const handleOpenCardSettings = useCallback(
    (cardId: string) => {
      void Haptics.selectionAsync().catch(() => {});
      navigation.closeDrawer();
      router.push({
        pathname: '/(drawer)/card-settings/[cardId]' as never,
        params: { cardId } as never,
      });
    },
    [navigation, router],
  );

  const handleOpenArchitect = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    setArchitectEntryPreset(null);
    setActiveView('architect');
    navigation.closeDrawer();
    router.navigate('/(drawer)/architect' as never);
  }, [navigation, router, setActiveView, setArchitectEntryPreset]);

  const handleOpenShortcut = useCallback(
    (route: 'card-gallery' | 'media' | 'scheduler' | 'capabilities', view: ActiveView) => {
      void Haptics.selectionAsync().catch(() => {});
      setActiveView(view);
      navigation.closeDrawer();
      router.navigate(`/(drawer)/${route}` as never);
    },
    [navigation, router, setActiveView],
  );

  const handleOpenGlobalSettings = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    setActiveView('settings');
    navigation.closeDrawer();
    router.navigate('/(drawer)/settings' as never);
  }, [navigation, router, setActiveView]);

  const handleToggleTheme = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    const next = isDark ? 'light' : 'dark';
    setMode(next);
    setUITheme(next);
  }, [isDark, setMode, setUITheme]);

  const renderCardItem = useCallback(
    ({ item: card }: { item: CardRecord }) => {
      const isSelected =
        currentRouteName === 'index' && activeCardId === card.id;
      const serverUnread = getCardUiUnreadCount(card);
      const unread =
        card.id in unreadCounts ? unreadCounts[card.id] : serverUnread;
      const isStreaming = Boolean(streamsByCard[card.id]?.isStreaming);

      return (
        <View
          style={[
            styles.cardRowOuter,
            {
              backgroundColor: isSelected
                ? colors.surfaceActive
                : 'transparent',
              borderRadius: radii.card,
            },
          ]}
        >
          <Pressable
            testID={`drawer-card-item-${card.id}`}
            accessibilityRole="button"
            accessibilityLabel={`选择角色 ${card.name}，长按可删除`}
            onPress={() => handleSelectCard(card)}
            onLongPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
              setDeleteTarget(card);
            }}
            style={({ pressed }) => [
              styles.cardRowMain,
              pressed && !isSelected && { backgroundColor: colors.surfaceActive },
            ]}
          >
            {/* 40dp 圆形头像 */}
            <View style={styles.avatarWrap}>
              <AuthImage
                mediaId={card.avatar_media_id}
                fallbackText={card.name}
                borderRadius={20}
                style={styles.avatarImage}
              />
              {isStreaming ? (
                <View
                  style={[
                    styles.streamingDot,
                    {
                      backgroundColor: colors.accent,
                      borderColor: colors.sidebar,
                    },
                  ]}
                />
              ) : null}
            </View>

            {/* 角色名与草稿徽标 */}
            <View style={styles.cardNameWrap}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text
                  numberOfLines={1}
                  style={{
                    flexShrink: 1,
                    fontSize: 14.5,
                    fontWeight: isSelected ? '600' : '500',
                    color: colors.foreground,
                  }}
                >
                  {card.name}
                </Text>
                {Boolean(draftsByCard[card.id]?.text?.trim()) ? (
                  <View
                    style={{
                      backgroundColor: colors.warnSoft,
                      borderRadius: radii.sm,
                      paddingHorizontal: 5,
                      paddingVertical: 1,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 10,
                        fontWeight: '600',
                        color: colors.directorWarn,
                      }}
                    >
                      草稿
                    </Text>
                  </View>
                ) : null}
              </View>
            </View>

            {/* 未读红点徽标 */}
            {unread > 0 ? (
              <View
                testID={`drawer-card-unread-${card.id}`}
                style={[
                  styles.unreadBadge,
                  {
                    backgroundColor: colors.danger,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text style={styles.unreadText}>
                  {unread > 99 ? '99+' : unread}
                </Text>
              </View>
            ) : null}
          </Pressable>

          {/* 右侧 44dp 命中热区单卡设置齿轮按钮 */}
          <Pressable
            testID={`drawer-card-settings-${card.id}`}
            accessibilityRole="button"
            accessibilityLabel={`${card.name} 单卡设置`}
            onPress={() => handleOpenCardSettings(card.id)}
            hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
            style={({ pressed }) => [
              styles.cardSettingsBtn,
              {
                borderRadius: radii.md,
                backgroundColor: pressed ? colors.background : 'transparent',
              },
            ]}
          >
            <Settings size={16} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      );
    },
    [
      activeCardId,
      colors,
      currentRouteName,
      handleOpenCardSettings,
      handleSelectCard,
      radii,
      streamsByCard,
      unreadCounts,
    ],
  );

  return (
    <View
      testID="drawer-content"
      style={[
        styles.drawerRoot,
        {
          backgroundColor: colors.sidebar,
          paddingTop: insets.top + spacing.sm,
        },
      ]}
    >
      {/* 1. 顶栏：品牌标题 + 扫描新卡 */}
      <View style={[styles.topBar, { paddingHorizontal: spacing.md }]}>
        <Pressable
          onPress={() => {
            setActiveView('chat');
            navigation.closeDrawer();
            router.navigate('/(drawer)');
          }}
          style={styles.brandRow}
        >
          <View
            style={[
              styles.brandIcon,
              {
                borderColor: colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <Image
              source={APP_ICON}
              style={styles.brandIconImage}
              resizeMode="cover"
            />
          </View>
          <Text
            style={{
              fontSize: 17,
              fontWeight: '700',
              color: colors.foreground,
              letterSpacing: -0.2,
            }}
          >
            Traveler
          </Text>
        </Pressable>

        <Pressable
          testID="drawer-rescan-btn"
          accessibilityRole="button"
          accessibilityLabel="扫描新角色卡"
          disabled={rescanMutation.isPending}
          onPress={() => rescanMutation.mutate()}
          hitSlop={touchTarget.hitSlop}
          style={({ pressed }) => [
            styles.rescanBtn,
            {
              backgroundColor: pressed ? colors.surfaceActive : colors.background,
              borderColor: colors.border,
              borderRadius: radii.pill,
              opacity: rescanMutation.isPending ? 0.65 : 1,
            },
          ]}
        >
          {rescanMutation.isPending ? (
            <ActivityIndicator size="small" color={colors.accent} />
          ) : (
            <RefreshCw size={13} color={colors.foregroundMuted} />
          )}
          <Text
            style={{
              fontSize: 12,
              fontWeight: '500',
              color: colors.foreground,
            }}
          >
            扫描新卡
          </Text>
        </Pressable>
      </View>

      {/* 2. 角色即时搜索框 */}
      <View style={{ paddingHorizontal: spacing.md, marginTop: spacing.sm }}>
        <View
          style={[
            styles.searchBox,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              borderRadius: radii.md,
            },
          ]}
        >
          <Search size={15} color={colors.foregroundExtraMuted} />
          <TextInput
            testID="drawer-search-input"
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="搜索角色名称或标识..."
            placeholderTextColor={colors.foregroundExtraMuted}
            returnKeyType="search"
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.searchInput, { color: colors.foreground }]}
          />
          {searchQuery.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="清空搜索"
              onPress={() => setSearchQuery('')}
              hitSlop={touchTarget.hitSlop}
            >
              <X size={15} color={colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* 3. 明亮主按钮：新建 / 导入角色卡（角色卡构建师入口） */}
      <View style={{ paddingHorizontal: spacing.md, marginTop: spacing.sm }}>
        <Pressable
          testID="drawer-architect-btn"
          accessibilityRole="button"
          accessibilityLabel="新建或导入角色卡"
          onPress={handleOpenArchitect}
          style={({ pressed }) => [
            styles.architectBtn,
            {
              backgroundColor:
                currentRouteName === 'architect'
                  ? colors.accentSoft
                  : pressed
                    ? colors.surfaceActive
                    : colors.background,
              borderColor:
                currentRouteName === 'architect' ? colors.accent : colors.border,
              borderRadius: radii.card,
            },
          ]}
        >
          <View style={styles.architectLeft}>
            <View
              style={[
                styles.architectPlus,
                {
                  backgroundColor: colors.primary,
                  borderRadius: radii.sm,
                },
              ]}
            >
              <Plus size={14} color={colors.primaryFg} />
            </View>
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                fontSize: 13.5,
                fontWeight: '600',
                color:
                  currentRouteName === 'architect'
                    ? colors.accent
                    : colors.foreground,
              }}
            >
              新建 / 导入角色卡
            </Text>
          </View>

          {hasPendingArchitectDraft ? (
            <PillBadge label="继续草稿" tone="warn" dot />
          ) : null}
        </Pressable>
      </View>

      {/* 4. 三项快捷能力入口紧凑卡片组 */}
      <View
        style={[
          styles.shortcutsGrid,
          { paddingHorizontal: spacing.md, marginTop: spacing.sm },
        ]}
      >
        {SHORTCUT_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = currentRouteName === item.route;
          return (
            <Pressable
              key={item.route}
              testID={item.testID}
              accessibilityRole="button"
              accessibilityLabel={item.label}
              onPress={() => handleOpenShortcut(item.route, item.view)}
              style={({ pressed }) => [
                styles.shortcutCard,
                {
                  backgroundColor: active
                    ? colors.accentSoft
                    : pressed
                      ? colors.surfaceActive
                      : colors.background,
                  borderColor: active ? colors.accent : colors.border,
                  borderRadius: radii.md,
                },
              ]}
            >
              <Icon
                size={16}
                color={active ? colors.accent : colors.foregroundMuted}
              />
              <Text
                numberOfLines={1}
                style={{
                  marginTop: 4,
                  fontSize: 11.5,
                  fontWeight: '600',
                  color: active ? colors.accent : colors.foreground,
                }}
              >
                {item.label}
              </Text>
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 10,
                  color: colors.foregroundExtraMuted,
                }}
              >
                {item.shortDesc}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* 5. 角色卡列表头与 FlashList */}
      <View
        style={[
          styles.sectionHeader,
          {
            paddingHorizontal: spacing.md,
            marginTop: spacing.md,
            borderTopColor: colors.borderSubtle,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
          },
        ]}
      >
        <Text
          style={{
            fontSize: 11.5,
            fontWeight: '600',
            color: colors.foregroundMuted,
          }}
        >
          角色卡（{filteredCards.length}）
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`切换排序方式，当前${sortMeta.label}`}
          hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          onPress={() => {
            void Haptics.selectionAsync().catch(() => {});
            setSidebarSortMode(sortMeta.next);
          }}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
        >
          <ArrowUpDown size={12} color={colors.foregroundMuted} />
          <Text
            style={{
              fontSize: 11,
              fontWeight: '600',
              color: colors.foregroundMuted,
            }}
          >
            {sortMeta.label}
          </Text>
        </Pressable>
      </View>

      <View style={styles.listContainer}>
        {isLoadingCards && cards.length === 0 ? (
          <View style={styles.listEmptyBox}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text
              style={{
                marginTop: 8,
                fontSize: 12.5,
                color: colors.foregroundMuted,
              }}
            >
              正在加载角色卡...
            </Text>
          </View>
        ) : filteredCards.length === 0 ? (
          <View style={styles.listEmptyBox}>
            <UserRound size={24} color={colors.foregroundExtraMuted} />
            <Text
              style={{
                marginTop: 8,
                fontSize: 12.5,
                lineHeight: 18,
                color: colors.foregroundMuted,
                textAlign: 'center',
              }}
            >
              {searchQuery.trim()
                ? '没有匹配的角色卡'
                : '暂未发现角色卡，请点击右上角「扫描新卡」或新建角色'}
            </Text>
          </View>
        ) : (
          <FlashList
            data={filteredCards}
            keyExtractor={(item) => item.id}
            renderItem={renderCardItem}
            estimatedItemSize={56}
            extraData={{ activeCardId, currentRouteName, unreadCounts, streamsByCard }}
            contentContainerStyle={{
              paddingHorizontal: spacing.sm,
              paddingBottom: spacing.md,
            }}
            showsVerticalScrollIndicator={false}
          />
        )}
      </View>

      {/* 6. 底部固定栏：连接状态胶囊 + 主题快切 + 全局设置 */}
      <View
        style={[
          styles.bottomBar,
          {
            borderTopColor: colors.border,
            backgroundColor: colors.sidebar,
            paddingHorizontal: spacing.md,
            paddingTop: spacing.sm,
            paddingBottom: Math.max(insets.bottom, spacing.sm) + 4,
          },
        ]}
      >
        <View style={styles.bottomLeft}>
          <ConnectionStatusPill
            testID="drawer-connection-pill"
            status={connectionStatus}
            mode={activeProfile?.mode ?? 'direct'}
            onPress={() => setHostSheetOpen(true)}
          />
        </View>

        <View style={styles.bottomRight}>
          <Pressable
            testID="drawer-theme-toggle-btn"
            accessibilityRole="button"
            accessibilityLabel={isDark ? '切换浅色主题' : '切换深色主题'}
            onPress={handleToggleTheme}
            style={({ pressed }) => [
              styles.bottomIconBtn,
              {
                borderRadius: radii.md,
                backgroundColor: pressed ? colors.surfaceActive : 'transparent',
              },
            ]}
          >
            {isDark ? (
              <Sun size={18} color={colors.foreground} />
            ) : (
              <Moon size={18} color={colors.foreground} />
            )}
          </Pressable>

          <Pressable
            testID="drawer-settings-btn"
            accessibilityRole="button"
            accessibilityLabel="全局设置"
            onPress={handleOpenGlobalSettings}
            style={({ pressed }) => [
              styles.bottomIconBtn,
              {
                borderRadius: radii.md,
                backgroundColor:
                  currentRouteName === 'settings'
                    ? colors.accentSoft
                    : pressed
                      ? colors.surfaceActive
                      : 'transparent',
              },
            ]}
          >
            <Settings
              size={18}
              color={
                currentRouteName === 'settings'
                  ? colors.accent
                  : colors.foreground
              }
            />
          </Pressable>
        </View>
      </View>

      {/* 删除角色卡高危二次确认弹窗（长按列表项触发） */}
      <ConfirmDialog
        testID="drawer-delete-card-dialog"
        visible={deleteTarget !== null}
        destructive
        title={
          deleteTarget
            ? `确认永久删除角色卡「${deleteTarget.name}」？`
            : '确认删除角色卡？'
        }
        description={
          deleteTarget
            ? `标识：${deleteTarget.id}。此操作将彻底删除该角色卡的全部历史对话、记忆与世界书文件、结构化状态、关联媒体与待执行定时任务，且无法撤销（若关联酒馆画廊原卡归档，原卡文件会被保留）。`
            : undefined
        }
        confirmLabel="确认永久删除"
        cancelLabel="取消"
        loading={deleteCardMutation.isPending}
        onCancel={() => {
          if (!deleteCardMutation.isPending) {
            setDeleteTarget(null);
          }
        }}
        onConfirm={() => {
          if (deleteTarget) {
            deleteCardMutation.mutate(deleteTarget);
          }
        }}
      />

      {/* 主机切换底部抽屉 */}
      <HostSwitcherSheet
        visible={hostSheetOpen}
        onClose={() => setHostSheetOpen(false)}
        onManualSync={() => {
          void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
          void queryClient.invalidateQueries({ queryKey: queryKeys.architectSession });
        }}
        onOpenConnectPage={() => {
          navigation.closeDrawer();
          router.push('/connect');
        }}
      />
    </View>
  );
}

/**
 * 主应用左侧滑出导航抽屉宿主：
 * 注册全部业务页面，统一隐藏原生 header，由各子页自绘沉浸式安全区 TopBar。
 */
export default function DrawerLayout() {
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const drawerWidth = Math.min(326, Math.round(width * 0.84));
  const renderDrawerContent = useCallback(
    (drawerProps: DrawerContentComponentProps) => (
      <TravelerDrawerContent {...drawerProps} />
    ),
    [],
  );

  return (
    <Drawer
      drawerContent={renderDrawerContent}
      screenOptions={{
        headerShown: false,
        drawerType: 'front',
        drawerStyle: {
          width: drawerWidth,
          backgroundColor: colors.sidebar,
        },
        overlayStyle: {
          backgroundColor: colors.overlay,
        },
        swipeEdgeWidth: 36,
      }}
    >
      <Drawer.Screen name="index" options={{ title: '对话' }} />
      <Drawer.Screen
        name="workspace/[cardId]"
        options={{ title: '角色工作区', swipeEnabled: false }}
      />
      <Drawer.Screen
        name="card-settings/[cardId]"
        options={{ title: '单卡设置', swipeEnabled: false }}
      />
      <Drawer.Screen name="architect" options={{ title: '角色卡构建师' }} />
      <Drawer.Screen name="card-gallery" options={{ title: '角色卡画廊' }} />
      <Drawer.Screen name="media" options={{ title: '媒体库' }} />
      <Drawer.Screen name="scheduler" options={{ title: '任务与心跳' }} />
      <Drawer.Screen name="capabilities" options={{ title: '能力中心' }} />
      <Drawer.Screen name="settings" options={{ title: '全局设置' }} />
    </Drawer>
  );
}

const styles = StyleSheet.create({
  drawerRoot: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    minHeight: 44,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  brandIcon: {
    width: 32,
    height: 32,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
  },
  brandIconImage: {
    width: '100%',
    height: '100%',
  },
  rescanBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth * 2,
    minHeight: 32,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    height: 38,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  searchInput: {
    flex: 1,
    fontSize: 13.5,
    paddingVertical: 0,
  },
  architectBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: StyleSheet.hairlineWidth * 2,
    minHeight: 44,
  },
  architectLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  architectPlus: {
    width: 22,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  shortcutsGrid: {
    flexDirection: 'row',
    gap: 8,
  },
  shortcutCard: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 9,
    paddingHorizontal: 6,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  sectionHeader: {
    paddingTop: 10,
    paddingBottom: 6,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
  listContainer: {
    flex: 1,
    minHeight: 120,
  },
  listEmptyBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    paddingVertical: 32,
  },
  cardRowOuter: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 2,
    overflow: 'hidden',
  },
  cardRowMain: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingLeft: 8,
    paddingVertical: 7,
    minHeight: 54,
  },
  avatarWrap: {
    width: 40,
    height: 40,
    position: 'relative',
  },
  avatarImage: {
    width: 40,
    height: 40,
  },
  streamingDot: {
    position: 'absolute',
    right: -1,
    bottom: -1,
    width: 11,
    height: 11,
    borderRadius: 6,
    borderWidth: 2,
  },
  cardNameWrap: {
    flex: 1,
    minWidth: 0,
  },
  unreadBadge: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
  cardSettingsBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
  bottomLeft: {
    flex: 1,
    minWidth: 0,
  },
  bottomRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  bottomIconBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
