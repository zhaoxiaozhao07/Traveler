import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  AlertTriangle,
  Archive,
  BookOpen,
  Cpu,
  Eye,
  FileJson2,
  FileText,
  FolderOpen,
  History,
  Menu,
  MoreHorizontal,
  PanelLeftOpen,
  Search,
  Settings2,
} from 'lucide-react';
import {
  exportCardBackupBlob,
  exportCardTurnsBlob,
  getModelSlots,
  queryKeys,
  rewindCard,
} from '@/api/endpoints';
import { GLOBAL_SCOPE_ID, type CardRecord, type TurnRecord } from '@/api/types';
import { PlayerBriefDialog } from '@/components/chat/PlayerBriefCard';
import { TurnSearchDialog } from '@/components/chat/TurnSearchDialog';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { cn } from '@/lib/utils';
import { useStateHighlightStore } from '@/stores/useStateHighlightStore';
import { useStreamStore } from '@/stores/useStreamStore';
import { useUIStore, type ActiveView } from '@/stores/useUIStore';

function triggerDownloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export interface TopBarProps {
  activeCard: CardRecord | null;
}

const VIEW_TITLES: Record<Exclude<ActiveView, 'chat'>, string> = {
  cardGallery: '角色卡画廊',
  media: '媒体库',
  scheduler: '任务与心跳',
  capabilities: '能力中心',
  architect: '角色卡构建师',
};

/**
 * 主区顶部极简状态栏：
 * - 移动端抽屉触发钮 / 桌面端侧边栏展开钮
 * - 当前视图名称或当前角色名 + 可点击直达模型槽位配置的 main 模型徽章
 * - 快捷命令面板入口 + 导演调试视角开关 + 单卡设置直达钮 + 右侧工作区文件抽屉开关
 */
export function TopBar({ activeCard }: TopBarProps) {
  const queryClient = useQueryClient();
  const activeView = useUIStore((s) => s.activeView);
  const sidebarOpen = useUIStore((s) => s.sidebarOpen);
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const workspaceDrawerOpen = useUIStore((s) => s.workspaceDrawerOpen);
  const workspaceDirty = useUIStore((s) => s.workspaceDirty);
  const setSidebarOpen = useUIStore((s) => s.setSidebarOpen);
  const setMobileSidebarOpen = useUIStore((s) => s.setMobileSidebarOpen);
  const toggleDirectorDebugMode = useUIStore((s) => s.toggleDirectorDebugMode);
  const setWorkspaceDrawerOpen = useUIStore((s) => s.setWorkspaceDrawerOpen);
  const setWorkspaceDirty = useUIStore((s) => s.setWorkspaceDirty);
  const openCardSettings = useUIStore((s) => s.openCardSettings);
  const openGlobalSettings = useUIStore((s) => s.openGlobalSettings);
  const setCommandPaletteOpen = useUIStore((s) => s.setCommandPaletteOpen);

  const activeCardStream = useStreamStore((s) =>
    activeCard ? s.streamsByCard[activeCard.id] : undefined,
  );
  const isCardStreaming = Boolean(activeCardStream?.isStreaming);

  const [closeWorkspaceConfirmOpen, setCloseWorkspaceConfirmOpen] =
    useState(false);
  const [briefDialogOpen, setBriefDialogOpen] = useState(false);
  const [searchDialogOpen, setSearchDialogOpen] = useState(false);
  const [rewindZeroOpen, setRewindZeroOpen] = useState(false);

  const rewindZeroMutation = useMutation({
    mutationFn: (cardId: string) => rewindCard(cardId, 0),
    onSuccess: async (_res, cardId) => {
      setRewindZeroOpen(false);
      useStreamStore.getState().resetCardStream(cardId);
      useStateHighlightStore.getState().clearCardHighlights(cardId);
      queryClient.setQueriesData<TurnRecord[]>(
        { queryKey: queryKeys.turns(cardId) },
        (prev) => (prev ? prev.filter((t) => t.turn_index <= 1 && t.origin === 'proactive') : prev),
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.turns(cardId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.card(cardId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.cardStatePrefix(cardId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.cards }),
        queryClient.invalidateQueries({ queryKey: ['cards', cardId, 'files'] }),
        queryClient.invalidateQueries({ queryKey: ['cards', cardId, 'fileContent'] }),
        queryClient.invalidateQueries({ queryKey: ['jobs'] }),
      ]);
      toast.success('已回退至第 0 轮重新开局，初始开场白已自动保留');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '回退至第 0 轮失败');
    },
  });

  const handleExportTurns = async (format: 'markdown' | 'json') => {
    if (!activeCard) {
      return;
    }
    try {
      const blob = await exportCardTurnsBlob(activeCard.id, { format });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const ext = format === 'json' ? 'json' : 'md';
      triggerDownloadBlob(blob, `${activeCard.name}-chat-${stamp}.${ext}`);
      toast.success(`已导出「${activeCard.name}」的对话记录（.${ext}）`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出对话失败');
    }
  };

  const handleExportCardZip = async () => {
    if (!activeCard) {
      return;
    }
    try {
      toast.info(`正在打包导出「${activeCard.name}」…`);
      const blob = await exportCardBackupBlob(activeCard.id);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      triggerDownloadBlob(blob, `traveler-card-${activeCard.name}-${stamp}.zip`);
      toast.success(`已开始下载角色卡整包备份`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出角色卡备份失败');
    }
  };

  const isChatView = activeView === 'chat';
  const activeBrief = activeCard?.player_brief?.trim() || '';

  const handleToggleWorkspaceDrawer = () => {
    if (workspaceDrawerOpen) {
      if (workspaceDirty) {
        setCloseWorkspaceConfirmOpen(true);
        return;
      }
      setWorkspaceDrawerOpen(false);
    } else {
      setWorkspaceDrawerOpen(true);
    }
  };

  const { data: globalSlots } = useQuery({
    queryKey: queryKeys.modelSlots(GLOBAL_SCOPE_ID),
    queryFn: () => getModelSlots(GLOBAL_SCOPE_ID),
    enabled: isChatView && Boolean(activeCard),
    staleTime: 30_000,
  });

  const { data: cardSlots } = useQuery({
    queryKey: queryKeys.modelSlots(activeCard?.id ?? '__none__'),
    queryFn: () => getModelSlots(activeCard!.id),
    enabled: isChatView && Boolean(activeCard),
    staleTime: 30_000,
  });

  const effectiveMainModel = useMemo(() => {
    const cardMain = cardSlots?.find((s) => s.slot_name === 'main');
    if (cardMain?.model_id) {
      return { modelId: cardMain.model_id, isOverride: true };
    }
    const globalMain = globalSlots?.find((s) => s.slot_name === 'main');
    if (globalMain?.model_id) {
      return { modelId: globalMain.model_id, isOverride: false };
    }
    return null;
  }, [cardSlots, globalSlots]);

  const titleText = isChatView
    ? activeCard?.name ?? 'Traveler'
    : VIEW_TITLES[activeView];

  const handleClickModelBadge = () => {
    if (!activeCard) {
      return;
    }
    if (!effectiveMainModel) {
      openGlobalSettings('slots');
      return;
    }
    openCardSettings(activeCard.id, 'slots');
  };

  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)] px-3 sm:px-4">
      {/* 左侧：导航切换 + 标题与可点击生效主模型徽章 */}
      <div className="flex min-w-0 items-center gap-2">
        {/* 移动端左侧抽屉菜单钮 */}
        <button
          type="button"
          onClick={() => setMobileSidebarOpen(true)}
          aria-label="打开导航菜单"
          className="inline-flex rounded-lg p-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:hidden"
        >
          <Menu className="h-5 w-5" />
        </button>

        {/* 桌面端左侧栏收起时的展开钮 */}
        {!sidebarOpen && (
          <button
            type="button"
            onClick={() => setSidebarOpen(true)}
            aria-label="展开侧边栏"
            title="展开侧边栏（Ctrl/Cmd + B）"
            className="hidden rounded-lg p-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:inline-flex"
          >
            <PanelLeftOpen className="h-4.5 w-4.5" />
          </button>
        )}

        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-[15px] font-semibold text-[var(--text-primary)]">
            {titleText}
          </h1>

          {isChatView && activeCard && (
            <button
              type="button"
              onClick={handleClickModelBadge}
              title={
                effectiveMainModel
                  ? effectiveMainModel.isOverride
                    ? `单卡主模型覆写：${effectiveMainModel.modelId}（点击配置槽位与参数）`
                    : `继承全局主模型：${effectiveMainModel.modelId}（点击配置单卡槽位覆写）`
                  : '尚未配置主模型槽位，点击前往全局默认模型槽位配置'
              }
              className={cn(
                'hidden max-w-[220px] items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors sm:inline-flex',
                effectiveMainModel
                  ? effectiveMainModel.isOverride
                    ? 'border-[var(--accent)]/35 bg-[var(--accent-soft)]/50 text-[var(--accent)] hover:bg-[var(--accent-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  : 'border-[var(--warning)]/40 bg-[var(--warning-bg)]/60 text-[var(--warning)] hover:bg-[var(--warning-bg)]',
              )}
            >
              <Cpu className="h-3 w-3 shrink-0 text-[var(--accent)]" />
              <span className="truncate">
                {effectiveMainModel ? effectiveMainModel.modelId : '未配置主模型'}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* 右侧：快捷命令面板 + 导演调试视角开关 + 单卡设置直达 + 工作区文件抽屉开关 */}
      <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          aria-label="打开快捷跳转面板"
          title="快捷跳转与命令面板（Ctrl/Cmd + K）"
          className="hidden items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] lg:inline-flex"
        >
          <Search className="h-3.5 w-3.5 shrink-0" />
          <span className="text-[11px]">快速跳转</span>
          <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-1 py-0.2 font-mono text-[10px]">
            ⌘K
          </kbd>
        </button>

        {isChatView && activeCard && (
          <>
            {activeBrief && (
              <button
                type="button"
                onClick={() => setBriefDialogOpen(true)}
                aria-label={`查看「${activeCard.name}」前情背景`}
                title="随时展开查看角色前情背景与已知关系"
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <span className="hidden md:inline">前情背景</span>
              </button>
            )}

            <button
              type="button"
              role="switch"
              aria-checked={directorDebugMode}
              onClick={toggleDirectorDebugMode}
              title={
                directorDebugMode
                  ? '已开启导演调试视角：可查看导演干预详情与 BackAgentWorkSpace（含剧透）'
                  : '开启导演调试视角以查看导演详情与幕后工作区'
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-xs font-medium transition-colors',
                directorDebugMode
                  ? 'border-[color-mix(in_srgb,var(--director-warn)_45%,transparent)] bg-[var(--director-warn-bg)] text-[var(--director-warn)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              {directorDebugMode ? (
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <Eye className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="hidden sm:inline">
                {directorDebugMode ? '导演视角 · 含剧透' : '导演视角'}
              </span>
              {directorDebugMode && (
                <span className="inline text-[11px] font-semibold sm:hidden">
                  含剧透
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => openCardSettings(activeCard.id)}
              aria-label={`${activeCard.name} 单卡设置`}
              title={`打开「${activeCard.name}」单卡设置（模型、导演触发、心跳、做梦）`}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Settings2 className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden md:inline">单卡设置</span>
            </button>

            <button
              type="button"
              onClick={handleToggleWorkspaceDrawer}
              aria-pressed={workspaceDrawerOpen}
              aria-label={workspaceDrawerOpen ? '关闭工作区文件抽屉' : '打开工作区文件抽屉'}
              title={
                workspaceDrawerOpen
                  ? '关闭工作区文件抽屉（Ctrl/Cmd + \\）'
                  : '打开工作区文件抽屉（Ctrl/Cmd + \\）'
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-xs font-medium transition-colors',
                workspaceDrawerOpen
                  ? 'border-[color-mix(in_srgb,var(--accent)_40%,transparent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">工作区</span>
            </button>

            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label="更多对话操作"
                  title="搜索对话、导出记录、导出整包或重新开局"
                  className="inline-flex items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus:outline-none"
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={6}
                  className="z-[60] min-w-[210px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-xs text-[var(--text-primary)] shadow-[var(--shadow-floating)]"
                >
                  <DropdownMenu.Item
                    onSelect={() => setSearchDialogOpen(true)}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 outline-none transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <Search className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>搜索历史对话</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={() => void handleExportTurns('markdown')}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 outline-none transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <FileText className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                    <span>导出对话（Markdown）</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={() => void handleExportTurns('json')}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 outline-none transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <FileJson2 className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                    <span>导出对话（JSON）</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={() => void handleExportCardZip()}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 outline-none transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <Archive className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                    <span>导出角色卡整包（.zip）</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator className="my-1 h-px bg-[var(--border-subtle)]" />
                  <DropdownMenu.Item
                    disabled={isCardStreaming || rewindZeroMutation.isPending}
                    onSelect={() => setRewindZeroOpen(true)}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-[var(--danger)] outline-none transition-colors hover:bg-[var(--danger-bg)] data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45"
                  >
                    <History className="h-3.5 w-3.5" />
                    <span>回退至第 0 轮重新开局</span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </>
        )}
      </div>

      {/* 顶栏随时唤起的前情背景弹窗 */}
      {isChatView && activeCard && activeBrief && (
        <PlayerBriefDialog
          open={briefDialogOpen}
          onOpenChange={setBriefDialogOpen}
          cardName={activeCard.name}
          brief={activeBrief}
        />
      )}

      {/* 对话历史搜索弹窗 */}
      {isChatView && activeCard && (
        <TurnSearchDialog
          open={searchDialogOpen}
          onOpenChange={setSearchDialogOpen}
          cardId={activeCard.id}
          cardName={activeCard.name}
        />
      )}

      {/* 回退至第 0 轮重新开局二次确认 */}
      <ConfirmDialog
        open={rewindZeroOpen && Boolean(activeCard)}
        onOpenChange={(open) => {
          if (!open && !rewindZeroMutation.isPending) {
            setRewindZeroOpen(false);
          }
        }}
        variant="danger"
        title="确认回退至第 0 轮重新开局？"
        description={
          activeCard
            ? `将清除「${activeCard.name}」的全部历史对话、记忆更新与状态变动，通过 Git 同步回档至初始状态，并自动保留默认开场白（initial_greeting）。此操作不可撤销。`
            : undefined
        }
        confirmText="确认重新开局"
        cancelText="取消"
        loading={rewindZeroMutation.isPending}
        onConfirm={() => {
          if (activeCard) {
            rewindZeroMutation.mutate(activeCard.id);
          }
        }}
      />

      {/* 关闭右侧工作区抽屉前存在未保存文件时的二次确认 */}
      <ConfirmDialog
        open={closeWorkspaceConfirmOpen}
        onOpenChange={setCloseWorkspaceConfirmOpen}
        variant="danger"
        title="放弃未保存的工作区修改？"
        description="右侧工作区编辑器中存在未保存的文件改动，关闭抽屉后这些修改将会丢失，确定关闭吗？"
        confirmText="放弃并关闭"
        cancelText="继续编辑"
        onConfirm={() => {
          setCloseWorkspaceConfirmOpen(false);
          setWorkspaceDirty(false);
          setWorkspaceDrawerOpen(false);
        }}
      />
    </header>
  );
}
