import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  BookOpen,
  Cpu,
  Eye,
  FolderOpen,
  Menu,
  PanelLeftOpen,
  Search,
  Settings2,
} from 'lucide-react';
import { getModelSlots, queryKeys } from '@/api/endpoints';
import { GLOBAL_SCOPE_ID, type CardRecord } from '@/api/types';
import { PlayerBriefDialog } from '@/components/chat/PlayerBriefCard';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { cn } from '@/lib/utils';
import { useUIStore, type ActiveView } from '@/stores/useUIStore';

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

  const [closeWorkspaceConfirmOpen, setCloseWorkspaceConfirmOpen] =
    useState(false);
  const [briefDialogOpen, setBriefDialogOpen] = useState(false);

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
