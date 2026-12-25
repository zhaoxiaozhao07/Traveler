import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Activity,
  ArrowUpDown,
  Blocks,
  BookOpen,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Moon,
  PanelLeftClose,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sun,
  Trash2,
  UserRound,
  WifiOff,
  X,
} from 'lucide-react';
import {
  deleteCard,
  getArchitectSession,
  markCardRead,
  queryKeys,
  rescanCards,
} from '@/api/endpoints';
import type { CardRecord, WsConnectionStatus } from '@/api/types';
import { wsManager } from '@/api/ws';
import { AuthImage } from '@/components/common/AuthImage';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { cleanupDeletedCardState } from '@/lib/cardCleanup';
import { cn, getInitials } from '@/lib/utils';
import { useStreamStore } from '@/stores/useStreamStore';
import {
  getCardUiUnreadCount,
  useUIStore,
  type ActiveView,
  type SidebarSortMode,
} from '@/stores/useUIStore';

const SORT_MODE_META: Record<
  SidebarSortMode,
  { label: string; next: SidebarSortMode; title: string }
> = {
  smart: {
    label: '智能排序',
    next: 'name',
    title: '当前：未读/流式/草稿置顶（点击切换为按名称排序）',
  },
  name: {
    label: '按名称',
    next: 'default',
    title: '当前：按角色名称排序（点击切换为默认顺序）',
  },
  default: {
    label: '默认顺序',
    next: 'smart',
    title: '当前：服务端默认顺序（点击切换为未读/活跃置顶）',
  },
};

export interface SidebarProps {
  cards: CardRecord[];
  isLoadingCards?: boolean;
  isMobile?: boolean;
  onManualSync?: () => void;
}

const SHORTCUT_ITEMS: Array<{
  view: Exclude<ActiveView, 'chat' | 'architect'>;
  label: string;
  icon: typeof ImageIcon;
}> = [
  { view: 'cardGallery', label: '角色卡画廊', icon: BookOpen },
  { view: 'media', label: '媒体库', icon: ImageIcon },
  { view: 'scheduler', label: '任务与心跳', icon: Activity },
  { view: 'capabilities', label: '能力中心', icon: Blocks },
];

function getConnectionMeta(status: WsConnectionStatus): {
  label: string;
  dotClass: string;
  textClass: string;
  spinning?: boolean;
} {
  switch (status) {
    case 'connected':
      return {
        label: '直连已就绪',
        dotClass: 'bg-[var(--success)]',
        textClass: 'text-[var(--text-primary)]',
      };
    case 'connecting':
    case 'reconnecting':
      return {
        label: '重连同步中',
        dotClass: 'bg-[var(--warning)]',
        textClass: 'text-[var(--warning)]',
        spinning: true,
      };
    case 'disconnected':
    default:
      return {
        label: '已断开',
        dotClass: 'bg-[var(--danger)]',
        textClass: 'text-[var(--danger)]',
      };
  }
}

/**
 * 左侧导航边栏：顶部品牌与搜索、快捷功能入口、角色卡列表与底部连接/主题/设置栏。
 */
export function Sidebar({
  cards,
  isLoadingCards = false,
  isMobile = false,
  onManualSync,
}: SidebarProps) {
  const queryClient = useQueryClient();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<CardRecord | null>(null);
  const [pendingNavAction, setPendingNavAction] = useState<{
    description: string;
    run: () => void;
  } | null>(null);

  const activeView = useUIStore((s) => s.activeView);
  const activeCardId = useUIStore((s) => s.activeCardId);
  const resolvedTheme = useUIStore((s) => s.resolvedTheme);
  const unreadCounts = useUIStore((s) => s.unreadCounts);
  const draftsByCard = useUIStore((s) => s.draftsByCard);
  const sidebarSortMode = useUIStore((s) => s.sidebarSortMode);
  const workspaceDirty = useUIStore((s) => s.workspaceDirty);
  const setActiveView = useUIStore((s) => s.setActiveView);
  const selectCard = useUIStore((s) => s.selectCard);
  const setSidebarSortMode = useUIStore((s) => s.setSidebarSortMode);
  const setWorkspaceDirty = useUIStore((s) => s.setWorkspaceDirty);
  const toggleSidebar = useUIStore((s) => s.toggleSidebar);
  const setMobileSidebarOpen = useUIStore((s) => s.setMobileSidebarOpen);
  const toggleTheme = useUIStore((s) => s.toggleTheme);
  const openGlobalSettings = useUIStore((s) => s.openGlobalSettings);
  const openCardSettings = useUIStore((s) => s.openCardSettings);
  const openArchitect = useUIStore((s) => s.openArchitect);

  const wsStatus = useStreamStore((s) => s.wsStatus);
  const streamsByCard = useStreamStore((s) => s.streamsByCard);

  // 轻量检测构建师是否存在未落盘草稿，用于在侧边栏按钮展示继续提示角标
  const { data: architectSessionRes } = useQuery({
    queryKey: queryKeys.architectSession,
    queryFn: getArchitectSession,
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
      toast.success(`已完成扫描，当前共 ${res.count} 张角色卡`);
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
      return [...matched].sort((a, b) => {
        const diff = score(b) - score(a);
        if (diff !== 0) {
          return diff;
        }
        return 0;
      });
    }

    return matched;
  }, [cards, searchQuery, sidebarSortMode, streamsByCard, unreadCounts, draftsByCard]);

  const sortMeta = SORT_MODE_META[sidebarSortMode];

  const connMeta = getConnectionMeta(wsStatus);

  const handleCloseSidebar = () => {
    if (isMobile) {
      setMobileSidebarOpen(false);
    } else {
      toggleSidebar();
    }
  };

  const handleReconnectAndSync = () => {
    wsManager.reconnectNow();
    onManualSync?.();
    toast.info('正在重新连接并同步离线事件…');
  };

  /**
   * 选中角色卡并同步清零前端 UI 未读红点（不影响后台心跳熔断计数）。
   */
  const executeSelectCard = (card: CardRecord) => {
    const serverUnread = getCardUiUnreadCount(card);
    const localUnread = unreadCounts[card.id] ?? 0;
    const hasUnread = serverUnread > 0 || localUnread > 0;

    selectCard(card.id);

    if (hasUnread) {
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) =>
          item.id === card.id ? { ...item, ui_unread_proactive_count: 0 } : item,
        ),
      );
      void markCardRead(card.id).catch(() => {
        // 标记已读失败时静默容错，下次重连或同步自动对齐
      });
    }
  };

  /**
   * 切换角色卡前检查工作区是否存在未保存修改，有脏改动时弹出二次确认。
   */
  const handleSelectCard = (card: CardRecord) => {
    const willSwitchCard = activeView === 'chat' && activeCardId !== card.id;
    if (workspaceDirty && willSwitchCard) {
      setPendingNavAction({
        description: `右侧工作区编辑器中存在未保存的修改。切换至角色「${card.name}」后未保存内容将丢失，确认继续吗？`,
        run: () => {
          setWorkspaceDirty(false);
          executeSelectCard(card);
        },
      });
      return;
    }
    executeSelectCard(card);
  };

  /**
   * 切换主功能视图前检查工作区是否存在未保存修改，有脏改动时弹出二次确认。
   */
  const handleSwitchView = (view: ActiveView) => {
    if (activeView === view) {
      setMobileSidebarOpen(false);
      return;
    }
    if (workspaceDirty && activeView === 'chat' && view !== 'chat') {
      setPendingNavAction({
        description:
          '右侧工作区编辑器中存在未保存的修改。离开当前对话视图后未保存内容将丢失，确认继续切换吗？',
        run: () => {
          setWorkspaceDirty(false);
          setActiveView(view);
        },
      });
      return;
    }
    setActiveView(view);
  };

  /**
   * 进入角色卡构建师工作台（离开有未保存工作区的对话视图前弹出确认）。
   */
  const handleOpenArchitect = () => {
    if (activeView === 'architect') {
      setMobileSidebarOpen(false);
      return;
    }
    if (workspaceDirty && activeView === 'chat') {
      setPendingNavAction({
        description:
          '右侧工作区编辑器中存在未保存的修改。进入角色卡构建师后未保存内容将丢失，确认继续切换吗？',
        run: () => {
          setWorkspaceDirty(false);
          openArchitect(null);
        },
      });
      return;
    }
    openArchitect(null);
  };

  return (
    <aside className="flex h-full w-full flex-col bg-[var(--bg-sidebar)] text-[var(--text-primary)] select-none">
      {/* 1. 顶部工具栏：应用标题 + 搜索切换 + 折叠钮 */}
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 px-3">
        <button
          type="button"
          onClick={() => {
            if (activeCardId) {
              const target = cards.find((c) => c.id === activeCardId);
              if (target) {
                handleSelectCard(target);
              } else {
                selectCard(activeCardId);
              }
            } else {
              handleSwitchView('chat');
            }
          }}
          className="flex min-w-0 items-center gap-2 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
        >
          <img
            src="/icon.png"
            alt="Traveler"
            className="h-7 w-7 shrink-0 rounded-lg object-cover ring-1 ring-[var(--border-subtle)]"
          />
          <span className="truncate text-[15px] font-semibold tracking-tight">
            Traveler
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setSearchOpen((prev) => {
                if (prev) {
                  setSearchQuery('');
                }
                return !prev;
              });
            }}
            aria-label={searchOpen ? '关闭角色搜索' : '搜索角色卡'}
            title={searchOpen ? '关闭角色搜索' : '搜索角色卡'}
            className={cn(
              'rounded-lg p-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
              searchOpen && 'bg-[var(--bg-hover)] text-[var(--text-primary)]',
            )}
          >
            <Search className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={handleCloseSidebar}
            aria-label={isMobile ? '关闭侧边栏' : '折叠侧边栏'}
            title={isMobile ? '关闭侧边栏' : '折叠侧边栏'}
            className="rounded-lg p-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {isMobile ? (
              <X className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </button>
        </div>
      </div>

      {/* 可切换角色卡搜索输入框（支持 Esc 关闭与 Enter 快速进入首个匹配） */}
      {searchOpen && (
        <div className="shrink-0 px-3 pb-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setSearchQuery('');
                  setSearchOpen(false);
                } else if (e.key === 'Enter' && filteredCards.length > 0) {
                  e.preventDefault();
                  handleSelectCard(filteredCards[0]);
                  setSearchQuery('');
                  setSearchOpen(false);
                }
              }}
              placeholder="筛选角色名称或标识…（Enter 直达）"
              autoFocus
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5 pl-8 pr-7 text-xs text-[var(--text-primary)] outline-none transition-colors placeholder:text-[var(--text-secondary)]/75 focus:border-[var(--accent)]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="清空搜索词"
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* 中间统一纵向滚动区：包含快捷入口、构建师入口与角色卡列表，确保矮视口与横屏下完整可滑动 */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      {/* 2. 快捷功能入口 */}
      <nav aria-label="快捷入口" className="space-y-0.5 px-2.5 pt-1">
        {SHORTCUT_ITEMS.map(({ view, label, icon: Icon }) => {
          const isActive = activeView === view;
          return (
            <button
              key={view}
              type="button"
              onClick={() => handleSwitchView(view)}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-[13px] font-medium transition-colors',
                isActive
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-primary)]/90 hover:bg-[var(--bg-hover)]',
              )}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="truncate">{label}</span>
            </button>
          );
        })}
      </nav>

      {/* 分隔线 */}
      <div className="mx-3 my-2.5 border-t border-[var(--border-subtle)]" />

      {/* 3. 角色卡构建师入口 + 角色卡列表头部与滚动区 */}
      <div className="px-2.5 pb-2">
        <button
          type="button"
          onClick={handleOpenArchitect}
          className={cn(
            'group flex w-full flex-col gap-1 rounded-xl border px-3 py-2 text-left transition-all',
            activeView === 'architect'
              ? 'border-[var(--accent)]/50 bg-[var(--accent-soft)] text-[var(--accent)] shadow-xs'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--accent)]/40 hover:bg-[var(--bg-hover)]',
          )}
        >
          <span className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2 text-[13px] font-semibold">
              <span
                className={cn(
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-md transition-colors',
                  activeView === 'architect'
                    ? 'bg-[var(--accent)] text-white dark:text-[#131314]'
                    : 'bg-[var(--accent-soft)] text-[var(--accent)]',
                )}
              >
                <Plus className="h-3.5 w-3.5" />
              </span>
              <span className="truncate">新建 / 导入角色卡</span>
            </span>
          </span>
          {hasPendingArchitectDraft && (
            <span className="inline-flex w-fit items-center gap-1.5 rounded-full bg-[var(--warning-bg)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--warning)]">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)] animate-pulse" />
              继续未完成草稿
            </span>
          )}
        </button>
      </div>

      <div className="sticky top-0 z-10 flex items-center justify-between gap-1 bg-[var(--bg-sidebar)]/95 px-4 py-1.5 backdrop-blur-xs">
        <span className="text-[11px] font-medium tracking-wide text-[var(--text-secondary)]">
          角色卡 ({cards.length})
        </span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => setSidebarSortMode(sortMeta.next)}
            title={sortMeta.title}
            aria-label={sortMeta.title}
            className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ArrowUpDown className="h-3 w-3" />
            <span>{sortMeta.label}</span>
          </button>
          <button
            type="button"
            onClick={() => rescanMutation.mutate()}
            disabled={rescanMutation.isPending}
            title="扫描新卡（POST /api/v1/cards/rescan）"
            className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
          >
            <RefreshCw
              className={cn(
                'h-3 w-3',
                rescanMutation.isPending && 'animate-spin',
              )}
            />
            扫描
          </button>
        </div>
      </div>

      <div className="px-2.5 pb-2">
        {isLoadingCards && cards.length === 0 ? (
          <div className="space-y-1.5 pt-1">
            {[1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="flex items-center gap-2.5 rounded-xl px-2.5 py-2"
              >
                <div className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-[var(--bg-hover)]" />
                <div className="h-3.5 flex-1 animate-pulse rounded bg-[var(--bg-hover)]" />
              </div>
            ))}
          </div>
        ) : filteredCards.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl px-3 py-8 text-center text-xs text-[var(--text-secondary)]">
            <UserRound className="mb-2 h-6 w-6 opacity-50" />
            <p className="leading-relaxed">
              {searchQuery.trim()
                ? '没有匹配的角色卡'
                : '暂未发现角色卡，请点击上方「扫描新卡」'}
            </p>
          </div>
        ) : (
          <ul className="space-y-0.5">
            {filteredCards.map((card) => {
              const isSelected =
                activeView === 'chat' && activeCardId === card.id;
              const serverUnread = getCardUiUnreadCount(card);
              const unread =
                card.id in unreadCounts ? unreadCounts[card.id] : serverUnread;
              const isStreaming = Boolean(streamsByCard[card.id]?.isStreaming);

              return (
                <li key={card.id} className="group/card relative">
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => handleSelectCard(card)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectCard(card);
                      }
                    }}
                    className={cn(
                      'flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 pr-16 text-left transition-colors',
                      isSelected
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                    )}
                  >
                    {/* 圆形头像 */}
                    <div className="relative h-8 w-8 shrink-0">
                      {card.avatar_media_id ? (
                        <AuthImage
                          mediaId={card.avatar_media_id}
                          alt={card.name}
                          compact
                          className="h-8 w-8 rounded-full border border-[var(--border-subtle)]"
                        />
                      ) : (
                        <div
                          className={cn(
                            'flex h-8 w-8 items-center justify-center rounded-full text-xs font-semibold',
                            isSelected
                              ? 'bg-[var(--accent)] text-white dark:text-[#131314]'
                              : 'bg-[var(--bg-surface)] text-[var(--text-primary)] ring-1 ring-[var(--border-subtle)]',
                          )}
                        >
                          {getInitials(card.name)}
                        </div>
                      )}
                      {isStreaming && (
                        <span
                          title="正在生成回复"
                          className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--bg-sidebar)] bg-[var(--accent)] animate-pulse"
                        />
                      )}
                    </div>

                    {/* 角色名称与草稿标 */}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-medium leading-tight">
                          {card.name}
                        </span>
                        {Boolean(draftsByCard[card.id]?.text?.trim()) && (
                          <span
                            title="存在未发送的输入草稿"
                            className="shrink-0 rounded bg-[var(--warning-bg)] px-1 py-0.2 text-[10px] font-medium text-[var(--warning)]"
                          >
                            草稿
                          </span>
                        )}
                      </div>
                    </div>

                    {/* 主动消息未读徽标 */}
                    {unread > 0 && (
                      <span
                        title={`${unread} 条未读主动消息`}
                        className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] px-1.5 text-[10px] font-semibold text-white dark:text-[#131314]"
                      >
                        {unread > 99 ? '99+' : unread}
                      </span>
                    )}
                  </div>

                  {/* 单卡快捷操作条：单卡设置 + 删除角色卡（独立点击，不强制切换当前对话） */}
                  <div
                    data-visible={isSelected ? 'true' : 'false'}
                    className="message-action-bar absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5"
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openCardSettings(card.id);
                      }}
                      aria-label={`${card.name} 单卡设置`}
                      title="单卡设置"
                      className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                    >
                      <Settings className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setDeleteTarget(card);
                      }}
                      aria-label={`删除角色卡 ${card.name}`}
                      title="删除角色卡"
                      className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--danger-bg)] hover:text-[var(--danger)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      </div>

      {/* 4. 底部固定栏：连接状态胶囊 + 深浅主题切换 + 全局设置 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              title="查看连接状态、手动重连或修改访问 Token"
              className="flex min-w-0 items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] focus:outline-none"
            >
              {connMeta.spinning ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--warning)]" />
              ) : wsStatus === 'disconnected' ? (
                <WifiOff className="h-3 w-3 shrink-0 text-[var(--danger)]" />
              ) : (
                <span
                  className={cn(
                    'h-2 w-2 shrink-0 rounded-full',
                    connMeta.dotClass,
                  )}
                />
              )}
              <span className={cn('truncate', connMeta.textClass)}>
                {connMeta.label}
              </span>
            </button>
          </DropdownMenu.Trigger>

          <DropdownMenu.Portal>
            <DropdownMenu.Content
              side="top"
              align="start"
              sideOffset={6}
              className="z-[60] min-w-[184px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-xs text-[var(--text-primary)] shadow-[var(--shadow-floating)]"
            >
              <DropdownMenu.Item
                onSelect={handleReconnectAndSync}
                className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 outline-none transition-colors hover:bg-[var(--bg-hover)]"
              >
                <RefreshCw className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>立即重连并同步</span>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                onSelect={() => openGlobalSettings('appearance')}
                className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 outline-none transition-colors hover:bg-[var(--bg-hover)]"
              >
                <KeyRound className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>修改访问 Token</span>
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={
              resolvedTheme === 'dark' ? '切换为浅色主题' : '切换为深色主题'
            }
            title={
              resolvedTheme === 'dark' ? '切换为浅色主题' : '切换为深色主题'
            }
            className="rounded-lg p-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {resolvedTheme === 'dark' ? (
              <Sun className="h-4 w-4" />
            ) : (
              <Moon className="h-4 w-4" />
            )}
          </button>

          <button
            type="button"
            onClick={() => openGlobalSettings()}
            aria-label="全局设置"
            title="全局设置"
            className="rounded-lg p-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Settings className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* 删除角色卡高危二次确认弹窗 */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleteCardMutation.isPending) {
            setDeleteTarget(null);
          }
        }}
        variant="danger"
        title={
          deleteTarget
            ? `确认永久删除角色卡「${deleteTarget.name}」？`
            : '确认删除角色卡？'
        }
        description={
          deleteTarget
            ? `标识：${deleteTarget.id}。此操作将彻底删除该角色卡的全部对话记录、工作区记忆与世界书文件、结构化状态、关联媒体与待执行定时任务，且无法撤销（若该卡关联有酒馆画廊原卡归档，原卡文件会被保留）。${
                streamsByCard[deleteTarget.id]?.isStreaming
                  ? '当前角色正在生成回复，删除将先中断本次生成。'
                  : ''
              }`
            : undefined
        }
        confirmText="确认永久删除"
        cancelText="取消"
        loading={deleteCardMutation.isPending}
        onConfirm={() => {
          if (deleteTarget) {
            deleteCardMutation.mutate(deleteTarget);
          }
        }}
      />

      {/* 工作区存在未保存修改时的切换二次确认弹窗 */}
      <ConfirmDialog
        open={Boolean(pendingNavAction)}
        onOpenChange={(open) => {
          if (!open) {
            setPendingNavAction(null);
          }
        }}
        variant="danger"
        title="工作区存在未保存的修改"
        description={pendingNavAction?.description}
        confirmText="放弃修改并切换"
        cancelText="留在当前"
        onConfirm={() => {
          const action = pendingNavAction;
          setPendingNavAction(null);
          action?.run();
        }}
      />
    </aside>
  );
}
