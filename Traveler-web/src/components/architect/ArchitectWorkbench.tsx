import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertTriangle,
  CheckCircle2,
  FolderTree,
  Loader2,
  MessageSquare,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  abortArchitectChat,
  commitArchitectSession,
  deleteArchitectSession,
  getArchitectSession,
  patchArchitectSession,
  queryKeys,
  sendArchitectChat,
  startArchitectSession,
  uploadArchitectAvatar,
} from '@/api/endpoints';
import type {
  ArchitectChatRequest,
  ArchitectCommitResponse,
  ArchitectGreetingItem,
  ArchitectPatchSessionRequest,
  ArchitectSession,
  ArchitectStage,
  ArchitectStartSessionParams,
  CardRecord,
} from '@/api/types';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { cn } from '@/lib/utils';
import { useArchitectStreamStore } from '@/stores/useArchitectStreamStore';
import { useUIStore } from '@/stores/useUIStore';
import { ArchitectChatPane } from './ArchitectChatPane';
import {
  ArchitectDraftPane,
  GREETINGS_VIRTUAL_PATH,
  type DraftRightTab,
} from './ArchitectDraftPane';
import { ArchitectLauncher } from './ArchitectLauncher';
import { ArchitectTopHeader } from './ArchitectTopHeader';
import {
  extractCommitConflict,
  extractDirtyDraftConflict,
  type CommitConflictInfo,
} from './architectUtils';

export interface ArchitectWorkbenchProps {
  cards: CardRecord[];
}

const DEFAULT_SPLIT_PERCENT = 45;
const MIN_SPLIT_PERCENT = 32;
const MAX_SPLIT_PERCENT = 62;

/**
 * 角色卡构建师工作台主容器：
 * - 管理「空状态启动页」与「活跃草稿左右可调分屏（桌面 45%/55%，移动端双 Tab）」切换；
 * - 处理来自单卡设置的改造直达预设、409 脏草稿覆写确认、409 乐观锁冲突确认、放弃草稿确认与落盘成功双选项弹窗。
 */
export function ArchitectWorkbench({ cards }: ArchitectWorkbenchProps) {
  const queryClient = useQueryClient();
  const architectEntryPreset = useUIStore((s) => s.architectEntryPreset);
  const clearArchitectEntryPreset = useUIStore(
    (s) => s.clearArchitectEntryPreset,
  );
  const selectCard = useUIStore((s) => s.selectCard);

  const isStreamActive = useArchitectStreamStore((s) => s.isStreaming);
  const beginLocalStream = useArchitectStreamStore((s) => s.beginLocalStream);
  const resetStream = useArchitectStreamStore((s) => s.resetStream);

  // 拉取全局唯一活跃构建师草稿会话
  const {
    data: sessionRes,
    isLoading: isLoadingSession,
    error: sessionError,
    refetch: refetchSession,
  } = useQuery({
    queryKey: queryKeys.architectSession,
    queryFn: getArchitectSession,
    staleTime: 10_000,
  });

  const session: ArchitectSession | null = sessionRes?.session ?? null;

  // 工作台 UI 状态
  const [showLauncher, setShowLauncher] = useState(false);
  const [launcherPresetFile, setLauncherPresetFile] = useState<File | null>(null);
  const [launcherPresetMode, setLauncherPresetMode] = useState<
    'import_st' | 'from_scratch' | 'refactor'
  >('import_st');
  const [launcherPresetCardId, setLauncherPresetCardId] = useState<
    string | undefined
  >(undefined);
  const [splitPercent, setSplitPercent] = useState(DEFAULT_SPLIT_PERCENT);
  const [isResizing, setIsResizing] = useState(false);
  const [mobileTab, setMobileTab] = useState<'chat' | 'draft'>('chat');
  const [rightTab, setRightTab] = useState<DraftRightTab>('files');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [avatarVersion, setAvatarVersion] = useState<number>(1);
  const [resetStateValues, setResetStateValues] = useState<boolean>(false);
  const [stateEnabled, setStateEnabled] = useState<boolean>(true);

  useEffect(() => {
    if (session && typeof session.state_enabled === 'boolean') {
      setStateEnabled(session.state_enabled);
    }
  }, [session?.id, session?.state_enabled]);

  // 四类弹窗状态
  const [dirtyConflictPending, setDirtyConflictPending] = useState<{
    params: ArchitectStartSessionParams;
    message: string;
  } | null>(null);
  const [commitConflict, setCommitConflict] = useState<CommitConflictInfo | null>(
    null,
  );
  const [discardDialogOpen, setDiscardDialogOpen] = useState(false);
  const [commitSuccessResult, setCommitSuccessResult] =
    useState<ArchitectCommitResponse | null>(null);

  const splitContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDirtyConflictPending(null);
    setCommitConflict(null);
    setDiscardDialogOpen(false);
  }, [session?.id, session?.revision]);
  useEffect(() => {
    setSelectedPath(null);
    setResetStateValues(false);
  }, [session?.id]);

  const targetCard = useMemo(() => {
    if (!session?.target_card_id) {
      return null;
    }
    return cards.find((c) => c.id === session.target_card_id) ?? null;
  }, [cards, session?.target_card_id]);

  // ---------------------------------------------------------------------------
  // Mutations
  // ---------------------------------------------------------------------------

  const startMutation = useMutation({
    mutationFn: (params: ArchitectStartSessionParams) =>
      startArchitectSession(params, session),
    onSuccess: (res, vars) => {
      resetStream();
      queryClient.setQueryData(queryKeys.architectSession, res);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectFilesPrefix,
      });
      setShowLauncher(false);
      setLauncherPresetFile(null);
      setDirtyConflictPending(null);
      setCommitConflict(null);
      setResetStateValues(false);
      setSelectedPath(null);
      setRightTab(res.session?.stage === 3 ? 'worldbook' : 'files');
      setAvatarVersion((v) => v + 1);
      toast.success(
        vars.mode === 'import_st'
          ? '已解析酒馆角色卡并建立虚拟草稿箱'
          : vars.mode === 'refactor'
            ? '已载入目标角色卡进入二次改造工作台'
            : '已创建从零建卡虚拟草稿箱',
      );
    },
    onError: (err, vars) => {
      const conflict = extractDirtyDraftConflict(err);
      if (conflict && !vars.force) {
        setDirtyConflictPending({
          params: vars,
          message: conflict.message,
        });
        return;
      }
      void refetchSession();
      toast.error(err instanceof Error ? err.message : '开启构建师会话失败');
    },
  });

  const patchSessionMutation = useMutation({
    mutationFn: (body: ArchitectPatchSessionRequest) => patchArchitectSession(body, session!),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.architectSession, res);
    },
    onError: (err) => {
      void refetchSession();
      toast.error(err instanceof Error ? err.message : '更新会话配置失败');
    },
  });

  const uploadAvatarMutation = useMutation({
    mutationFn: (file: File) => uploadArchitectAvatar(file, session!),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.architectSession, res);
      setAvatarVersion((v) => v + 1);
      toast.success('候选头像已更新');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '上传候选头像失败');
    },
  });

  const chatMutation = useMutation({
    mutationFn: (body: ArchitectChatRequest) => sendArchitectChat(body, session!),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.architectSession, {
        session: res.session,
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectFilesPrefix,
      });
      // 若本次请求同步返回并已结束生成，确保本地流式态及时收口
      if (!res.session.is_generating) {
        const streamStore = useArchitectStreamStore.getState();
        streamStore.clearPendingUserMessage();
        if (streamStore.isStreaming) {
          streamStore.resetStream();
        }
      }
    },
    onError: (err) => {
      resetStream();
      void refetchSession();
      toast.error(err instanceof Error ? err.message : '发送构建师消息失败');
    },
  });

  const abortMutation = useMutation({
    mutationFn: () => abortArchitectChat(session!),
    onSuccess: () => {
      toast.info('已请求停止构建师生成');
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectSession,
      });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '停止生成失败');
    },
  });

  const commitMutation = useMutation({
    mutationFn: (opts?: { force?: boolean }) =>
      commitArchitectSession({
        force: Boolean(opts?.force),
        reset_state_values: resetStateValues,
        state_enabled: stateEnabled,
      }, session!),
    onSuccess: (res) => {
      setCommitConflict(null);
      setCommitSuccessResult(res);
      queryClient.setQueryData(queryKeys.architectSession, {
        session: res.session,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.card(res.card_id),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.cardStatePrefix(res.card_id),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectFilesPrefix,
      });
    },
    onError: (err, vars) => {
      const conflict = extractCommitConflict(err);
      if (conflict && !vars?.force) {
        setCommitConflict(conflict);
        return;
      }
      void refetchSession();
      toast.error(err instanceof Error ? err.message : '落盘角色卡失败');
    },
  });

  const discardMutation = useMutation({
    mutationFn: () => deleteArchitectSession(session!),
    onSuccess: () => {
      resetStream();
      setDiscardDialogOpen(false);
      setShowLauncher(false);
      setSelectedPath(null);
      setCommitConflict(null);
      setResetStateValues(false);
      queryClient.setQueryData(queryKeys.architectSession, { session: null });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectFilesPrefix,
      });
      toast.success('已放弃并清空当前构建师草稿');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '清空草稿失败');
    },
  });

  // ---------------------------------------------------------------------------
  // 消费来自单卡设置抽屉等入口的一次性改造预设
  // ---------------------------------------------------------------------------

  useEffect(() => {
    if (isLoadingSession || !architectEntryPreset) {
      return;
    }
    const preset = architectEntryPreset;
    clearArchitectEntryPreset();

    if (preset.mode === 'refactor' && preset.cardId) {
      // 若当前已处于该目标卡的改造草稿中，直接回到工作台不重复覆盖
      if (
        session &&
        session.mode === 'refactor' &&
        session.target_card_id === preset.cardId
      ) {
        setShowLauncher(false);
        return;
      }
      startMutation.mutate({
        mode: 'refactor',
        card_id: preset.cardId,
        force: false,
      });
    } else if (preset.mode === 'import_st' && preset.importFile) {
      setLauncherPresetMode('import_st');
      setLauncherPresetFile(preset.importFile);
      setShowLauncher(true);
    } else if (preset.mode) {
      setLauncherPresetMode(preset.mode);
      setLauncherPresetCardId(preset.cardId);
      setShowLauncher(true);
    }
  }, [
    architectEntryPreset,
    clearArchitectEntryPreset,
    isLoadingSession,
    session,
    startMutation,
  ]);

  // ---------------------------------------------------------------------------
  // 桌面端可拖拽中线分屏逻辑（32% ~ 62%）
  // ---------------------------------------------------------------------------

  const handleStartResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      setIsResizing(true);
    },
    [],
  );

  useEffect(() => {
    if (!isResizing) {
      return;
    }

    const onMouseMove = (e: MouseEvent) => {
      const container = splitContainerRef.current;
      if (!container) {
        return;
      }
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) {
        return;
      }
      const rawPct = ((e.clientX - rect.left) / rect.width) * 100;
      const clamped = Math.min(
        MAX_SPLIT_PERCENT,
        Math.max(MIN_SPLIT_PERCENT, rawPct),
      );
      setSplitPercent(clamped);
    };

    const onMouseUp = () => {
      setIsResizing(false);
    };

    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);

    return () => {
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [isResizing]);

  // ---------------------------------------------------------------------------
  // 业务回调
  // ---------------------------------------------------------------------------

  const handleSelectStage = (nextStage: ArchitectStage) => {
    if (!session || session.stage === nextStage) {
      return;
    }
    patchSessionMutation.mutate(
      { stage: nextStage },
      {
        onSuccess: () => {
          if (nextStage === 3 && (session.worldbook_entries?.length ?? 0) > 0) {
            setRightTab('worldbook');
          } else if (nextStage === 4) {
            setRightTab('files');
          }
          toast.info(`已切换至阶段 ${nextStage}`);
        },
      },
    );
  };

  const handleSelectModel = (modelId: string | null) => {
    patchSessionMutation.mutate(
      { model_id: modelId },
      {
        onSuccess: () => {
          toast.success(
            modelId
              ? `已切换构建师模型为 ${modelId}`
              : '已恢复跟随全局 architect 槽位',
          );
        },
      },
    );
  };

  const handleSendMessage = async (message: string): Promise<boolean> => {
    if (!session) {
      return false;
    }
    beginLocalStream(session.id, message);
    try {
      await chatMutation.mutateAsync({
        message,
        model_id: session.model_id,
        stage: session.stage,
      });
      return true;
    } catch {
      return false;
    }
  };

  const handleChangePlayerName = (playerName: string | null) => {
    patchSessionMutation.mutate(
      { player_name: playerName },
      {
        onSuccess: () => {
          toast.success(
            playerName ? `已将 {{user}} 玩家姓名设为「${playerName}」` : '已清空预设玩家姓名',
          );
        },
      },
    );
  };

  const handlePatchGreetings = async (payload: {
    greetings?: ArchitectGreetingItem[];
    selected_greeting: string | null;
    selected_greeting_index: number | null;
  }) => {
    await patchSessionMutation.mutateAsync(payload);
    toast.success('开场白设置已更新');
  };

  const handleToolNavigate = (target: {
    kind: 'file' | 'worldbook' | 'greetings';
    path?: string;
  }) => {
    setMobileTab('draft');
    if (target.kind === 'worldbook') {
      setRightTab('worldbook');
      return;
    }
    setRightTab('files');
    if (target.kind === 'greetings') {
      setSelectedPath(GREETINGS_VIRTUAL_PATH);
      return;
    }
    if (target.path) {
      setSelectedPath(target.path);
    }
  };

  // ---------------------------------------------------------------------------
  // 渲染分发
  // ---------------------------------------------------------------------------

  if (isLoadingSession) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-[var(--bg-canvas)] text-sm text-[var(--text-secondary)]">
        <Loader2 className="h-6 w-6 animate-spin text-[var(--accent)]" />
        <span>正在加载角色卡构建师草稿会话…</span>
      </div>
    );
  }

  if (sessionError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-[var(--bg-canvas)] p-6 text-center text-sm text-[var(--text-secondary)]">
        <AlertTriangle className="h-7 w-7 text-[var(--danger)]" />
        <p className="font-medium text-[var(--text-primary)]">
          获取构建师会话失败
        </p>
        <p className="max-w-md text-xs">
          {sessionError instanceof Error ? sessionError.message : '请检查后端服务状态'}
        </p>
        <button
          type="button"
          onClick={() => void refetchSession()}
          className="rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white dark:text-[#131314]"
        >
          重试加载
        </button>
      </div>
    );
  }

  const shouldShowLauncher = !session || showLauncher;
  const isBusyGenerating =
    isStreamActive || Boolean(session?.is_generating) || chatMutation.isPending;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {shouldShowLauncher ? (
        <ArchitectLauncher
          cards={cards}
          existingSession={session}
          initialMode={launcherPresetMode}
          initialCardId={launcherPresetCardId}
          initialFile={launcherPresetFile}
          isStarting={startMutation.isPending}
          onStart={(params) => startMutation.mutate(params)}
          onReturnToActiveSession={
            session ? () => setShowLauncher(false) : undefined
          }
        />
      ) : (
        <>
          {/* 顶部阶段条、头像预览、模型快切与草稿操作栏 */}
          <ArchitectTopHeader
            session={session}
            targetCard={targetCard}
            avatarVersion={avatarVersion}
            isUpdatingSession={patchSessionMutation.isPending}
            isUploadingAvatar={uploadAvatarMutation.isPending}
            isStreaming={isBusyGenerating}
            onSelectStage={handleSelectStage}
            onSelectModel={handleSelectModel}
            onChangePlayerName={handleChangePlayerName}
            onUploadAvatar={(file) => uploadAvatarMutation.mutate(file)}
            onOpenLauncher={() => setShowLauncher(true)}
            onRequestDiscard={() => setDiscardDialogOpen(true)}
          />

          {/* 移动端双 Tab 切换条（< lg 断点展示） */}
          <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-1.5 lg:hidden">
            <button
              type="button"
              onClick={() => setMobileTab('chat')}
              className={cn(
                'flex flex-1 items-center justify-center gap-1.5 rounded-xl py-1.5 text-xs font-medium transition-colors',
                mobileTab === 'chat'
                  ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs ring-1 ring-[var(--border-subtle)]'
                  : 'text-[var(--text-secondary)]',
              )}
            >
              <MessageSquare className="h-3.5 w-3.5" />
              <span>构建师对话</span>
            </button>
            <button
              type="button"
              onClick={() => setMobileTab('draft')}
              className={cn(
                'flex flex-1 items-center justify-center gap-1.5 rounded-xl py-1.5 text-xs font-medium transition-colors',
                mobileTab === 'draft'
                  ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs ring-1 ring-[var(--border-subtle)]'
                  : 'text-[var(--text-secondary)]',
              )}
            >
              <FolderTree className="h-3.5 w-3.5" />
              <span>草稿文件 ({session.files?.length ?? 0})</span>
            </button>
          </div>

          {/* 桌面端可拖拽左右分屏 + 移动端按 Tab 显隐 */}
          <div
            ref={splitContainerRef}
            className="flex min-h-0 flex-1 overflow-hidden"
          >
            {/* 左侧对话区 */}
            <div
              style={{ '--arch-left-width': `${splitPercent}%` } as React.CSSProperties}
              className={cn(
                'min-h-0 min-w-0 flex-col overflow-hidden lg:flex lg:w-[var(--arch-left-width)] lg:shrink-0',
                mobileTab === 'chat' ? 'flex w-full' : 'hidden',
              )}
            >
              <ArchitectChatPane
                key={session.id}
                session={session}
                isSending={chatMutation.isPending}
                isAborting={abortMutation.isPending}
                onSendMessage={handleSendMessage}
                onAbort={() => abortMutation.mutate()}
                onToolNavigate={handleToolNavigate}
              />
            </div>

            {/* 桌面端可拖拽中线分隔条 */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调节对话区与草稿区宽度比例（双击恢复默认 45% / 55%）"
              title="拖动调节分屏比例，双击恢复默认"
              onMouseDown={handleStartResize}
              onDoubleClick={() => setSplitPercent(DEFAULT_SPLIT_PERCENT)}
              className={cn(
                'group relative hidden w-1.5 shrink-0 cursor-col-resize items-center justify-center border-x border-[var(--border-subtle)]/70 bg-[var(--bg-surface-subtle)] transition-colors hover:bg-[var(--accent-soft)] lg:flex',
                isResizing && 'bg-[var(--accent-soft)]',
              )}
            >
              <span className="h-8 w-0.5 rounded-full bg-[var(--border-subtle)] transition-colors group-hover:bg-[var(--accent)]" />
            </div>

            {/* 右侧草稿审核与编辑区 */}
            <div
              className={cn(
                'min-h-0 min-w-0 flex-1 flex-col overflow-hidden lg:flex',
                mobileTab === 'draft' ? 'flex w-full' : 'hidden',
              )}
            >
              <ArchitectDraftPane
                key={session.id}
                session={session}
                rightTab={rightTab}
                selectedPath={selectedPath}
                isStreaming={isBusyGenerating}
                isUpdatingSession={patchSessionMutation.isPending}
                isCommitting={commitMutation.isPending}
                resetStateValues={resetStateValues}
                stateEnabled={stateEnabled}
                onChangeRightTab={setRightTab}
                onSelectPath={setSelectedPath}
                onResetStateValuesChange={setResetStateValues}
                onStateEnabledChange={(enabled) => {
                  setStateEnabled(enabled);
                  patchSessionMutation.mutate({ state_enabled: enabled });
                }}
                onPatchGreetings={handlePatchGreetings}
                onMoveStage={handleSelectStage}
                onRequestCommit={() => commitMutation.mutate({ force: false })}
              />
            </div>
          </div>
        </>
      )}

      {/* 弹窗 1：409 脏草稿覆写二次确认 */}
      <ConfirmDialog
        open={Boolean(dirtyConflictPending)}
        onOpenChange={(open) => {
          if (!open) {
            setDirtyConflictPending(null);
          }
        }}
        variant="danger"
        title="覆盖尚未落盘的构建师草稿？"
        description={dirtyConflictPending?.message}
        confirmText="覆盖并开启新任务"
        cancelText="保留现有草稿"
        loading={startMutation.isPending}
        onConfirm={() => {
          if (!dirtyConflictPending) {
            return;
          }
          startMutation.mutate({
            ...dirtyConflictPending.params,
            force: true,
          });
        }}
      />

      {/* 弹窗 2：409 乐观锁冲突确认（展示冲突文件列表 + 强制应用选项） */}
      <ConfirmDialog
        open={Boolean(commitConflict)}
        onOpenChange={(open) => {
          if (!open) {
            setCommitConflict(null);
          }
        }}
        variant="danger"
        title="检测到目标角色卡文件冲突"
        description={commitConflict?.message}
        confirmText="强制覆盖并应用更新"
        cancelText="暂不应用"
        loading={commitMutation.isPending}
        onConfirm={() => commitMutation.mutate({ force: true })}
      >
        {commitConflict && commitConflict.conflictFiles.length > 0 && (
          <div className="rounded-xl border border-[var(--danger)]/30 bg-[var(--danger-bg)]/50 p-3 text-xs">
            <div className="mb-1.5 font-semibold text-[var(--danger)]">
              冲突文件清单（共 {commitConflict.conflictFiles.length} 个）：
            </div>
            <ul className="max-h-36 space-y-1 overflow-y-auto font-mono text-[11.5px] text-[var(--text-primary)]">
              {commitConflict.conflictFiles.map((path) => (
                <li key={path} className="truncate">
                  {path}
                </li>
              ))}
            </ul>
          </div>
        )}
      </ConfirmDialog>

      {/* 弹窗 3：放弃草稿确认 */}
      <ConfirmDialog
        open={discardDialogOpen}
        onOpenChange={setDiscardDialogOpen}
        variant="danger"
        title="放弃并清空当前草稿？"
        description="此操作将彻底清空当前构建师对话记录、所有未落盘虚拟草稿文件以及临时候选头像，已落盘的正式角色卡不受影响。"
        confirmText="确认放弃草稿"
        cancelText="继续编辑"
        loading={discardMutation.isPending}
        onConfirm={() => discardMutation.mutate()}
      />

      {/* 弹窗 4：落盘成功双选项弹窗（「立即前往对话」/「留在此处继续微调」） */}
      <Dialog.Root
        open={Boolean(commitSuccessResult)}
        onOpenChange={(open) => {
          if (!open) {
            setCommitSuccessResult(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[1px]" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-[71] max-h-[88dvh] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto overscroll-contain rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-floating)] focus:outline-none sm:p-6">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--success-bg)] text-[var(--success)]">
                  <CheckCircle2 className="h-5 w-5" />
                </div>
                <div>
                  <Dialog.Title className="text-base font-semibold text-[var(--text-primary)]">
                    {commitSuccessResult?.mode === 'refactor'
                      ? '角色卡更新已原子应用'
                      : '角色卡已正式创建'}
                  </Dialog.Title>
                  <Dialog.Description className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                    角色「{commitSuccessResult?.card?.name ?? commitSuccessResult?.card_id}」已完成 Git 快照提交、FTS5 世界书索引重建与系统前缀预热。
                  </Dialog.Description>
                </div>
              </div>

              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="关闭弹窗"
                  className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>

            {commitSuccessResult && (
              <div className="mt-4 space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 text-xs text-[var(--text-secondary)]">
                <div className="flex items-center justify-between gap-2">
                  <span>角色卡标识</span>
                  <span className="font-mono font-medium text-[var(--text-primary)]">
                    {commitSuccessResult.card_id}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span>Git 快照提交</span>
                  <span className="font-mono text-[var(--text-primary)]">
                    {commitSuccessResult.commit_sha.slice(0, 10)}
                  </span>
                </div>
                {commitSuccessResult.created_initial_greeting && (
                  <div className="flex items-center justify-between gap-2">
                    <span>初始开场白</span>
                    <span className="font-medium text-[var(--success)]">
                      已自动写入首轮对话
                    </span>
                  </div>
                )}
              </div>
            )}

            <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={() => setCommitSuccessResult(null)}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-sm font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
              >
                <SlidersHorizontal className="h-4 w-4" />
                <span>留在此处继续微调</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const cardId = commitSuccessResult?.card_id;
                  setCommitSuccessResult(null);
                  if (cardId) {
                    selectCard(cardId);
                  }
                }}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-92 dark:text-[#131314]"
              >
                <MessageSquare className="h-4 w-4" />
                <span>立即前往对话</span>
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
