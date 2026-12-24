import { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Activity,
  Archive,
  BarChart3,
  Blocks,
  BookOpen,
  Eye,
  FolderOpen,
  Image as ImageIcon,
  Moon,
  Plus,
  Search,
  Settings,
  Settings2,
  Sun,
  UserRound,
  X,
} from 'lucide-react';
import type { CardRecord } from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { cn, getInitials } from '@/lib/utils';
import { useUIStore, type ActiveView } from '@/stores/useUIStore';

export interface CommandPaletteProps {
  cards: CardRecord[];
  activeCard: CardRecord | null;
  onSelectCard: (card: CardRecord) => void;
  onSwitchView: (view: ActiveView) => void;
  onOpenArchitect: () => void;
}

interface PaletteItem {
  id: string;
  group: '角色卡' | '导航视图' | '快捷操作';
  label: string;
  subtitle?: string;
  keywords: string;
  icon: typeof Search;
  avatarMediaId?: string | null;
  badge?: string;
  run: () => void;
}

/**
 * 全局快捷命令面板（Ctrl/Cmd + K）：
 * 支持模糊搜索角色卡、功能视图与高频设置开关，全程键盘 ↑/↓/Enter/Esc 操作。
 */
export function CommandPalette({
  cards,
  activeCard,
  onSelectCard,
  onSwitchView,
  onOpenArchitect,
}: CommandPaletteProps) {
  const open = useUIStore((s) => s.commandPaletteOpen);
  const setOpen = useUIStore((s) => s.setCommandPaletteOpen);
  const resolvedTheme = useUIStore((s) => s.resolvedTheme);
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const workspaceDrawerOpen = useUIStore((s) => s.workspaceDrawerOpen);
  const draftsByCard = useUIStore((s) => s.draftsByCard);
  const toggleTheme = useUIStore((s) => s.toggleTheme);
  const toggleDirectorDebugMode = useUIStore((s) => s.toggleDirectorDebugMode);
  const setWorkspaceDrawerOpen = useUIStore((s) => s.setWorkspaceDrawerOpen);
  const openGlobalSettings = useUIStore((s) => s.openGlobalSettings);
  const openCardSettings = useUIStore((s) => s.openCardSettings);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    }
  }, [open]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];

    for (const card of cards) {
      const hasDraft = Boolean(draftsByCard[card.id]?.text?.trim());
      list.push({
        id: `card:${card.id}`,
        group: '角色卡',
        label: card.name,
        subtitle: card.id,
        keywords: `${card.name} ${card.id} 角色 对话 chat`,
        icon: UserRound,
        avatarMediaId: card.avatar_media_id,
        badge: hasDraft ? '草稿' : undefined,
        run: () => {
          setOpen(false);
          onSelectCard(card);
        },
      });
    }

    list.push(
      {
        id: 'view:architect',
        group: '导航视图',
        label: '角色卡构建师（新建 / 导入 / 改造）',
        subtitle: '四阶段草稿沙盒工作台',
        keywords: 'architect 构建师 新建 导入 改造 角色卡',
        icon: Plus,
        run: () => {
          setOpen(false);
          onOpenArchitect();
        },
      },
      {
        id: 'view:cardGallery',
        group: '导航视图',
        label: '酒馆角色卡画廊',
        subtitle: '浏览、上传、下载与导入原始酒馆卡',
        keywords: 'gallery 画廊 酒馆 原卡 png charx',
        icon: BookOpen,
        run: () => {
          setOpen(false);
          onSwitchView('cardGallery');
        },
      },
      {
        id: 'view:media',
        group: '导航视图',
        label: '媒体库',
        subtitle: '集中查看所有 AI 配图与用户上传图片',
        keywords: 'media 媒体库 图片 相册',
        icon: ImageIcon,
        run: () => {
          setOpen(false);
          onSwitchView('media');
        },
      },
      {
        id: 'view:scheduler',
        group: '导航视图',
        label: '任务与心跳',
        subtitle: '查看主动心跳、夜间做梦与后台任务队列',
        keywords: 'scheduler 任务 心跳 做梦 压缩 调度',
        icon: Activity,
        run: () => {
          setOpen(false);
          onSwitchView('scheduler');
        },
      },
      {
        id: 'view:capabilities',
        group: '导航视图',
        label: '能力中心（Skills & MCP）',
        subtitle: '管理技能包与 MCP 工具服务',
        keywords: 'capabilities 能力 技能 skill mcp 工具',
        icon: Blocks,
        run: () => {
          setOpen(false);
          onSwitchView('capabilities');
        },
      },
    );

    if (activeCard) {
      list.push(
        {
          id: 'action:card-settings',
          group: '快捷操作',
          label: `打开「${activeCard.name}」单卡设置`,
          subtitle: '模型覆写、导演触发、主动心跳、做梦与压缩',
          keywords: `单卡设置 card settings ${activeCard.name} 模型 心跳`,
          icon: Settings2,
          run: () => {
            setOpen(false);
            openCardSettings(activeCard.id);
          },
        },
        {
          id: 'action:workspace',
          group: '快捷操作',
          label: workspaceDrawerOpen ? '关闭右侧工作区抽屉' : '打开右侧工作区抽屉',
          subtitle: '查看角色状态快照与工作区文件（Ctrl/Cmd + \\）',
          keywords: 'workspace 工作区 文件 状态 记忆 世界书',
          icon: FolderOpen,
          run: () => {
            setOpen(false);
            setWorkspaceDrawerOpen(!workspaceDrawerOpen);
          },
        },
      );
    }

    list.push(
      {
        id: 'action:director-debug',
        group: '快捷操作',
        label: directorDebugMode ? '关闭导演调试视角' : '开启导演调试视角（含剧透）',
        subtitle: '查看幕后导演指令、隐藏状态与 BackAgentWorkSpace',
        keywords: 'director debug 导演 调试 剧透',
        icon: Eye,
        run: () => {
          setOpen(false);
          toggleDirectorDebugMode();
        },
      },
      {
        id: 'action:global-settings',
        group: '快捷操作',
        label: '打开全局设置',
        subtitle: '供应商、模型槽位、置顶提示词、运行策略与连接',
        keywords: 'global settings 全局设置 供应商 模型 提示词 token',
        icon: Settings,
        run: () => {
          setOpen(false);
          openGlobalSettings();
        },
      },
      {
        id: 'action:usage-stats',
        group: '快捷操作',
        label: '查看 Token 用量与费用统计',
        subtitle: '按日、角色卡与模型维度统计 Token 与估算费用',
        keywords: 'usage stats token cost 用量 统计 费用',
        icon: BarChart3,
        run: () => {
          setOpen(false);
          openGlobalSettings('usage');
        },
      },
      {
        id: 'action:backup-migration',
        group: '快捷操作',
        label: '数据备份与全量导出/导入',
        subtitle: '全量迁移供应商、模型配置、技能与全部角色卡',
        keywords: 'backup export import 备份 导出 导入 迁移 全量',
        icon: Archive,
        run: () => {
          setOpen(false);
          openGlobalSettings('backup');
        },
      },
      {
        id: 'action:theme',
        group: '快捷操作',
        label: resolvedTheme === 'dark' ? '切换为浅色主题' : '切换为深色主题',
        subtitle: '立即切换明暗外观',
        keywords: 'theme 主题 深色 浅色 dark light',
        icon: resolvedTheme === 'dark' ? Sun : Moon,
        run: () => {
          setOpen(false);
          toggleTheme();
        },
      },
    );

    return list;
  }, [
    activeCard,
    cards,
    directorDebugMode,
    draftsByCard,
    onOpenArchitect,
    onSelectCard,
    onSwitchView,
    openCardSettings,
    openGlobalSettings,
    resolvedTheme,
    setOpen,
    setWorkspaceDrawerOpen,
    toggleDirectorDebugMode,
    toggleTheme,
    workspaceDrawerOpen,
  ]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return allItems;
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    return allItems.filter((item) => {
      const haystack = `${item.label} ${item.subtitle ?? ''} ${item.keywords}`.toLowerCase();
      return tokens.every((tok) => haystack.includes(tok));
    });
  }, [allItems, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const safeIndex =
    filteredItems.length > 0
      ? Math.min(activeIndex, filteredItems.length - 1)
      : 0;

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[75] bg-black/45 backdrop-blur-[1px]" />
        <Dialog.Content
          aria-describedby={undefined}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              if (filteredItems.length > 0) {
                setActiveIndex((prev) => (prev + 1) % filteredItems.length);
              }
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              if (filteredItems.length > 0) {
                setActiveIndex(
                  (prev) =>
                    (prev - 1 + filteredItems.length) % filteredItems.length,
                );
              }
            } else if (e.key === 'Enter') {
              const target = filteredItems[safeIndex];
              if (target) {
                e.preventDefault();
                target.run();
              }
            }
          }}
          className="fixed left-1/2 top-[14vh] z-[76] flex max-h-[70vh] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-floating)] focus:outline-none"
        >
          <Dialog.Title className="sr-only">快捷跳转与命令面板</Dialog.Title>

          {/* 顶部搜索框 */}
          <div className="flex shrink-0 items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
            <Search className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索角色卡、功能视图或快捷操作…"
              className="min-w-0 flex-1 bg-transparent text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)]/70"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="清空搜索"
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
            <kbd className="hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] sm:inline-block">
              ESC
            </kbd>
          </div>

          {/* 候选项列表 */}
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {filteredItems.length === 0 ? (
              <div className="py-10 text-center text-xs text-[var(--text-secondary)]">
                未找到匹配的命令或角色卡
              </div>
            ) : (
              <div className="space-y-0.5">
                {filteredItems.map((item, idx) => {
                  const Icon = item.icon;
                  const isActive = idx === safeIndex;
                  const prevGroup = idx > 0 ? filteredItems[idx - 1].group : null;
                  const showGroupHeader = item.group !== prevGroup;

                  return (
                    <div key={item.id}>
                      {showGroupHeader && (
                        <div className="px-2.5 pb-1 pt-2 text-[10.5px] font-semibold tracking-wide text-[var(--text-secondary)]">
                          {item.group}
                        </div>
                      )}
                      <button
                        type="button"
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={item.run}
                        className={cn(
                          'flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors',
                          isActive
                            ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                            : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        {item.group === '角色卡' ? (
                          <div className="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[11px] font-semibold">
                            {item.avatarMediaId ? (
                              <AuthImage
                                mediaId={item.avatarMediaId}
                                alt={item.label}
                                compact
                                className="h-full w-full"
                              />
                            ) : (
                              getInitials(item.label)
                            )}
                          </div>
                        ) : (
                          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-surface-subtle)] text-[var(--accent)]">
                            <Icon className="h-3.5 w-3.5" />
                          </div>
                        )}

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium">
                              {item.label}
                            </span>
                            {item.badge && (
                              <span className="shrink-0 rounded-full bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                                {item.badge}
                              </span>
                            )}
                          </div>
                          {item.subtitle && (
                            <div className="truncate text-[11px] text-[var(--text-secondary)]">
                              {item.subtitle}
                            </div>
                          )}
                        </div>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 底部提示 */}
          <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/70 px-3.5 py-2 text-[11px] text-[var(--text-secondary)]">
            <span>↑↓ 选择 · Enter 确认</span>
            <span className="hidden sm:inline">Ctrl/Cmd + B 侧栏 · Ctrl/Cmd + \ 工作区</span>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
