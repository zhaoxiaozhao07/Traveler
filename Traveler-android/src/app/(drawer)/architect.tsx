/**
 * Traveler Android 移动端角色卡构建师（Architect）四阶段全流程工作台主页面。
 * 100% 对齐 Traveler-web/src/components/architect/ 与开发手册 4.5 节交互规范：
 * - 无活跃草稿（或新建）展示三模式启动器（导入酒馆角色卡 / 从零灵感建卡 / 改造已有角色卡）；
 * - 活跃草稿展示紧凑顶栏、四阶段步进器、竖屏双主视图（构建对话 | 草稿审核）与底部固定阶段行动栏；
 * - 完整处理 409 dirty_draft_exists 脏草稿覆盖、409 commit_conflict 乐观锁冲突、受保护记忆解锁与头像替换。
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter, type Href } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  Cpu,
  FolderTree,
  MessageSquare,
  MoreVertical,
  Plus,
  Trash2,
  UserRound,
} from 'lucide-react-native';
import {
  abortArchitectChat,
  commitArchitectSession,
  deleteArchitectSession,
  getArchitectAvatarUrl,
  getArchitectSession,
  getModelSlots,
  listCards,
  listModels,
  listProviders,
  patchArchitectSession,
  queryKeys,
  sendArchitectChat,
  startArchitectSession,
  updateArchitectFile,
  uploadArchitectAvatar,
} from '@/api/endpoints';
import { mediaCache } from '@/api/mediaCache';
import {
  GLOBAL_SCOPE_ID,
  type ArchitectChatRequest,
  type ArchitectCommitRequest,
  type ArchitectCommitResponse,
  type ArchitectDraftFileDetail,
  type ArchitectGreetingItem,
  type ArchitectMode,
  type ArchitectPatchSessionRequest,
  type ArchitectSession,
  type ArchitectStage,
  type ArchitectStartSessionParams,
  type ArchitectWorldbookEntryView,
  type MultipartFilePart,
} from '@/api/types';
import {
  ConfirmDialog,
  LoadingSpinner,
  toast,
} from '@/components/common';
import {
  BottomSheetModal,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
import { formatTokenCount } from '@/lib/utils';
import { useArchitectStreamStore } from '@/stores/useArchitectStreamStore';
import { useUIStore, type ArchitectPresetImportFile } from '@/stores/useUIStore';
import { useTheme } from '@/theme';
import {
  ArchitectAvatarSheet,
  ArchitectChatTab,
  ArchitectDraftTab,
  ArchitectLauncher,
  CommitConfirmModal,
  DraftFileEditorModal,
  StageStepper,
  extractCommitConflict,
  extractDirtyDraftConflict,
  getStageAdvancePrompt,
  groupModelsByProvider,
  isPendingAiSupplementedFile,
  isStateSchemaPath,
  resolveSessionDisplayName,
  type ArchitectDraftSubTab,
  type ArchitectToolNavTarget,
  type CommitConflictInfo,
} from '@/components/architect';

type MainTabKey = 'chat' | 'draft';

/**
 * 角色卡构建师移动端工作台页面。
 */
export default function ArchitectScreen() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();
  const { colors, radii, spacing, touchTarget } = useTheme();

  const architectEntryPreset = useUIStore((s) => s.architectEntryPreset);
  const setArchitectEntryPreset = useUIStore((s) => s.setArchitectEntryPreset);
  const setActiveView = useUIStore((s) => s.setActiveView);
  const selectCard = useUIStore((s) => s.selectCard);

  const isStreamActive = useArchitectStreamStore((s) => s.isStreaming);
  const beginLocalStream = useArchitectStreamStore((s) => s.beginLocalStream);
  const resetStream = useArchitectStreamStore((s) => s.resetStream);

  // ---------------------------------------------------------------------------
  // 远端状态查询
  // ---------------------------------------------------------------------------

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

  const { data: cards = [] } = useQuery({
    queryKey: queryKeys.cards,
    queryFn: listCards,
    staleTime: 20_000,
  });

  const { data: models = [] } = useQuery({
    queryKey: queryKeys.models(),
    queryFn: () => listModels(),
    staleTime: 30_000,
  });

  const { data: providers = [] } = useQuery({
    queryKey: queryKeys.providers,
    queryFn: listProviders,
    staleTime: 30_000,
  });

  const { data: globalSlots = [] } = useQuery({
    queryKey: queryKeys.modelSlots(GLOBAL_SCOPE_ID),
    queryFn: () => getModelSlots(GLOBAL_SCOPE_ID),
    staleTime: 20_000,
  });

  const session: ArchitectSession | null = sessionRes?.session ?? null;

  // ---------------------------------------------------------------------------
  // 本地交互状态
  // ---------------------------------------------------------------------------

  const [showLauncher, setShowLauncher] = useState(false);
  const [launcherPreset, setLauncherPreset] = useState<{
    mode?: ArchitectMode;
    cardId?: string;
    importFile?: ArchitectPresetImportFile | null;
  }>({});
  const [launcherModelId, setLauncherModelId] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<MainTabKey>('chat');
  const [draftSubTab, setDraftSubTab] = useState<ArchitectDraftSubTab>('files');
  const [editingFilePath, setEditingFilePath] = useState<string | null>(null);
  const [editingFileInitialMode, setEditingFileInitialMode] = useState<
    'preview' | 'edit' | 'diff'
  >('preview');
  const [avatarVersion, setAvatarVersion] = useState<number>(1);
  const [startUploadProgress, setStartUploadProgress] = useState<number | null>(
    null,
  );
  const [avatarUploadProgress, setAvatarUploadProgress] = useState<number | null>(
    null,
  );

  const [stateEnabled, setStateEnabled] = useState<boolean>(true);
  const [resetStateValues, setResetStateValues] = useState<boolean>(false);
  const [togglingWorldbookPath, setTogglingWorldbookPath] = useState<
    string | null
  >(null);

  // 弹窗与底部抽屉开关
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const [avatarSheetOpen, setAvatarSheetOpen] = useState(false);
  const [discardDialogOpen, setDiscardDialogOpen] = useState(false);
  const [unlockConfirmPath, setUnlockConfirmPath] = useState<string | null>(null);

  // 409 脏草稿冲突、落盘确认/冲突/成功弹窗状态
  const [dirtyConflictPending, setDirtyConflictPending] = useState<{
    params: ArchitectStartSessionParams;
    message: string;
  } | null>(null);
  const [commitModalOpen, setCommitModalOpen] = useState(false);
  const [commitConflict, setCommitConflict] =
    useState<CommitConflictInfo | null>(null);
  const [commitSuccessResult, setCommitSuccessResult] =
    useState<ArchitectCommitResponse | null>(null);

  // 软键盘状态：对话输入法弹出时收起底部阶段行动栏，保障键盘上沿视野充裕
  const [isKeyboardVisible, setIsKeyboardVisible] = useState(false);

  useEffect(() => {
    setActiveView('architect');
  }, [setActiveView]);

  useEffect(() => {
    const showSub = Keyboard.addListener('keyboardDidShow', () => {
      setIsKeyboardVisible(true);
    });
    const hideSub = Keyboard.addListener('keyboardDidHide', () => {
      setIsKeyboardVisible(false);
    });
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  useEffect(() => {
    if (session && typeof session.state_enabled === 'boolean') {
      setStateEnabled(session.state_enabled);
    }
  }, [session?.id, session?.state_enabled]);

  useEffect(() => {
    setEditingFilePath(null);
    setCommitModalOpen(false);
    setCommitSuccessResult(null);
    setResetStateValues(false);
    setAvatarSheetOpen(false);
  }, [session?.id]);
  useEffect(() => {
    setDirtyConflictPending(null);
    setCommitConflict(null);
    setDiscardDialogOpen(false);
    setUnlockConfirmPath(null);
  }, [session?.id, session?.revision]);

  // 消费来自单卡设置页等入口的一次性改造预设
  useEffect(() => {
    if (isLoadingSession || !architectEntryPreset) {
      return;
    }
    const preset = architectEntryPreset;
    setArchitectEntryPreset(null);

    if (preset.mode === 'refactor' && preset.cardId) {
      if (
        session &&
        session.mode === 'refactor' &&
        session.target_card_id === preset.cardId
      ) {
        setShowLauncher(false);
        return;
      }
      setLauncherPreset({ mode: 'refactor', cardId: preset.cardId });
      setShowLauncher(true);
    } else if (preset.mode === 'import_st' && preset.importFile) {
      setLauncherPreset({ mode: 'import_st', importFile: preset.importFile });
      setShowLauncher(true);
    } else if (preset.mode) {
      setLauncherPreset({ mode: preset.mode, cardId: preset.cardId });
      setShowLauncher(true);
    }
  }, [
    architectEntryPreset,
    isLoadingSession,
    session,
    setArchitectEntryPreset,
  ]);

  // ---------------------------------------------------------------------------
  // 衍生计算
  // ---------------------------------------------------------------------------

  const targetCard = useMemo(() => {
    if (!session?.target_card_id) {
      return null;
    }
    return cards.find((c) => c.id === session.target_card_id) ?? null;
  }, [cards, session?.target_card_id]);

  const globalArchitectModelId = useMemo(
    () =>
      globalSlots.find((slot) => slot.slot_name === 'architect')?.model_id ??
      null,
    [globalSlots],
  );

  const groupedModels = useMemo(
    () => groupModelsByProvider(models, providers),
    [models, providers],
  );

  const files = session?.files ?? [];

  const pendingAiFiles = useMemo(
    () => files.filter((f) => isPendingAiSupplementedFile(f)),
    [files],
  );

  const hasStateSchemaFile = useMemo(
    () => files.some((f) => isStateSchemaPath(f.rel_path) && !f.is_deleted),
    [files],
  );

  const hasSchemaModifiedInRefactor = useMemo(() => {
    if (!session || session.mode !== 'refactor') {
      return false;
    }
    return files.some(
      (f) =>
        isStateSchemaPath(f.rel_path) &&
        !f.is_deleted &&
        (f.source_type !== 'existing' || f.is_modified_from_base),
    );
  }, [files, session]);

  const editingFileMeta = useMemo(() => {
    if (!editingFilePath) {
      return null;
    }
    return files.find((f) => f.rel_path === editingFilePath) ?? null;
  }, [editingFilePath, files]);

  // ---------------------------------------------------------------------------
  // Mutations
  // ---------------------------------------------------------------------------

  const startMutation = useMutation({
    mutationFn: (params: ArchitectStartSessionParams) =>
      startArchitectSession({
        ...params,
        onProgress: (sent, total) => {
          if (total > 0) {
            setStartUploadProgress(Math.min(100, (sent / total) * 100));
          }
        },
      }, session),
    onMutate: () => {
      setStartUploadProgress(0);
    },
    onSuccess: (res, vars) => {
      setStartUploadProgress(null);
      resetStream();
      queryClient.setQueryData(queryKeys.architectSession, res);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectFilesPrefix,
      });
      setShowLauncher(false);
      setLauncherPreset({});
      setDirtyConflictPending(null);
      setCommitConflict(null);
      setCommitSuccessResult(null);
      setResetStateValues(false);
      setEditingFilePath(null);
      setActiveTab('chat');
      setDraftSubTab(res.session?.stage === 3 ? 'worldbook' : 'files');
      setAvatarVersion((v) => v + 1);
      toast.success(
        vars.mode === 'import_st'
          ? '已解析酒馆角色卡并建立虚拟草稿箱'
          : vars.mode === 'refactor'
            ? '已载入目标角色卡进入改造工作台'
            : '已创建从零建卡虚拟草稿箱',
      );
    },
    onError: (err, vars) => {
      setStartUploadProgress(null);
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
    mutationFn: (
      file: Omit<MultipartFilePart, 'fieldName'> & { fieldName?: string },
    ) =>
      uploadArchitectAvatar(file, session!, {
        onProgress: (sent, total) => {
          if (total > 0) {
            setAvatarUploadProgress(Math.min(100, (sent / total) * 100));
          }
        },
      }),
    onMutate: () => {
      setAvatarUploadProgress(0);
    },
    onSuccess: async (res) => {
      setAvatarUploadProgress(null);
      const prevVersionKey = session
        ? `${session.updated_at}-${avatarVersion}`
        : String(avatarVersion);
      await mediaCache.evictPath(getArchitectAvatarUrl(prevVersionKey));
      queryClient.setQueryData(queryKeys.architectSession, res);
      setAvatarVersion((v) => v + 1);
      toast.success('候选头像已更新');
    },
    onError: (err) => {
      setAvatarUploadProgress(null);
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
      toast.info('已请求中断构建师生成');
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectSession,
      });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '停止生成失败');
    },
  });

  const unlockFileMutation = useMutation({
    mutationFn: (relPath: string) =>
      updateArchitectFile(relPath, {
        is_locked: false,
        unlock_confirm: true,
      }, session!),
    onSuccess: (res, relPath) => {
      const detail: ArchitectDraftFileDetail | null = res.file
        ? res.file
        : res.rel_path
          ? (res as ArchitectDraftFileDetail)
          : null;
      if (detail) {
        queryClient.setQueryData(queryKeys.architectFile(relPath, res.session), detail);
      } else {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.architectFile(relPath),
        });
      }
      if (res.session) {
        queryClient.setQueryData(queryKeys.architectSession, {
          session: res.session,
        });
      } else {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.architectSession,
        });
      }
      setUnlockConfirmPath(null);
      toast.success(`已解锁 ${relPath}，现在可编辑`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '解锁文件失败');
    },
  });

  const commitMutation = useMutation({
    mutationFn: (payload: ArchitectCommitRequest) =>
      commitArchitectSession(payload, session!),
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
      if (conflict && !vars.force) {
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
      setEditingFilePath(null);
      setCommitModalOpen(false);
      setCommitConflict(null);
      setCommitSuccessResult(null);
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
  // 业务操作回调
  // ---------------------------------------------------------------------------

  const shouldShowLauncher = !session || showLauncher;
  const isBusyGenerating =
    isStreamActive || Boolean(session?.is_generating) || chatMutation.isPending;

  const handleGoBack = () => {
    if (showLauncher && session) {
      setShowLauncher(false);
      return;
    }
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(drawer)' as Href);
    }
  };

  const handleSelectStageOnly = (nextStage: ArchitectStage) => {
    if (!session || session.stage === nextStage) {
      return;
    }
    patchSessionMutation.mutate(
      { stage: nextStage },
      {
        onSuccess: () => {
          if (nextStage === 3 && (session.worldbook_entries?.length ?? 0) > 0) {
            setDraftSubTab('worldbook');
          } else if (nextStage === 4) {
            setDraftSubTab('greetings');
          }
          toast.info(`已切换至阶段 ${nextStage}`);
        },
      },
    );
  };

  const handleSendMessage = useCallback(
    async (
      message: string,
      opts?: { stage?: ArchitectStage; autoTrigger?: boolean },
    ): Promise<boolean> => {
      if (!session) {
        return false;
      }
      beginLocalStream(session.id, message);
      try {
        await chatMutation.mutateAsync({
          message,
          model_id: session.model_id,
          stage: opts?.stage ?? session.stage,
          auto_trigger: opts?.autoTrigger,
        });
        return true;
      } catch {
        return false;
      }
    },
    [beginLocalStream, chatMutation, session],
  );

  /**
   * 底部行动栏「确认并进入下一阶段」：
   * chat 请求同时推进 stage，避免 PATCH 更新版本后再用旧版本发起生成。
   */
  const handleAdvanceToNextStage = async () => {
    if (!session || session.stage >= 4 || isBusyGenerating) {
      return;
    }
    const nextStage = (session.stage + 1) as ArchitectStage;
    if (nextStage === 3 && session.worldbook_entries.length) setDraftSubTab('worldbook');
    else if (nextStage === 4) setDraftSubTab('greetings');
    setActiveTab('chat');
    handleSendMessage(getStageAdvancePrompt(nextStage), { stage: nextStage, autoTrigger: true });
  };

  const [playerNameDraft, setPlayerNameDraft] = useState(session?.player_name ?? '');
  useEffect(() => {
    setPlayerNameDraft(session?.player_name ?? '');
  }, [session?.id, session?.player_name]);

  const handleCommitPlayerName = () => {
    if (!session || patchSessionMutation.isPending || isBusyGenerating) {
      return;
    }
    const trimmed = playerNameDraft.trim();
    const current = (session.player_name ?? '').trim();
    if (trimmed === current) {
      return;
    }
    patchSessionMutation.mutate(
      { player_name: trimmed || null },
      {
        onSuccess: () => {
          toast.success(
            trimmed ? `已将 {{user}} 玩家姓名设为「${trimmed}」` : '已清空预设玩家姓名',
          );
        },
      },
    );
  };

  const handleSelectModel = (modelId: string | null) => {
    setModelPickerOpen(false);
    if (shouldShowLauncher) {
      setLauncherModelId(modelId);
      return;
    }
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

  const handleToolNavigate = (target: ArchitectToolNavTarget) => {
    setActiveTab('draft');
    if (target.kind === 'worldbook') {
      setDraftSubTab('worldbook');
      return;
    }
    if (target.kind === 'greetings') {
      setDraftSubTab('greetings');
      return;
    }
    setDraftSubTab('files');
    if (target.path) {
      setEditingFilePath(target.path);
    }
  };

  const handleToggleWorldbookUnlock = async (
    entry: ArchitectWorldbookEntryView,
    unlock: boolean,
  ) => {
    setTogglingWorldbookPath(entry.back_path);
    try {
      const res = await updateArchitectFile(entry.back_path, {
        worldbook_unlock_to_main: unlock,
      }, session!);
      if (res.session) {
        queryClient.setQueryData(queryKeys.architectSession, {
          session: res.session,
        });
      } else {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.architectSession,
        });
      }
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectFilesPrefix,
      });
      toast.success(
        unlock
          ? `已将「${entry.title || entry.slug}」开局解封到 MainAgentWorkSpace`
          : `已将「${entry.title || entry.slug}」收归仅幕后隐藏`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换世界书分层失败');
    } finally {
      setTogglingWorldbookPath(null);
    }
  };

  const handlePatchGreetings = async (payload: {
    greetings?: ArchitectGreetingItem[];
    selected_greeting: string | null;
    selected_greeting_index: number | null;
  }) => {
    await patchSessionMutation.mutateAsync(payload);
    toast.success('开场白设置已更新');
  };

  const handleGoToChat = (cardId: string) => {
    setCommitModalOpen(false);
    setCommitSuccessResult(null);
    selectCard(cardId);
    router.replace('/(drawer)' as Href);
  };

  // ---------------------------------------------------------------------------
  // 渲染加载与错误态
  // ---------------------------------------------------------------------------

  if (isLoadingSession) {
    return (
      <View
        style={[
          styles.screen,
          {
            backgroundColor: colors.background,
            paddingTop: insets.top,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        <LoadingSpinner fullScreen label="正在加载角色卡构建师工作台..." />
      </View>
    );
  }

  if (sessionError) {
    return (
      <View
        style={[
          styles.screen,
          styles.errorScreen,
          {
            backgroundColor: colors.background,
            paddingTop: insets.top,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        <AlertTriangle size={30} color={colors.danger} />
        <Text style={[styles.errorTitle, { color: colors.foreground }]}>
          获取构建师会话失败
        </Text>
        <Text style={[styles.errorDesc, { color: colors.foregroundMuted }]}>
          {sessionError instanceof Error
            ? sessionError.message
            : '请检查当前后端连接状态后重试'}
        </Text>
        <View style={styles.errorActions}>
          <PrimaryButton
            label="返回"
            variant="secondary"
            onPress={handleGoBack}
          />
          <PrimaryButton
            label="重试加载"
            variant="primary"
            onPress={() => void refetchSession()}
          />
        </View>
      </View>
    );
  }

  // ---------------------------------------------------------------------------
  // 顶栏当前模型展示文本
  // ---------------------------------------------------------------------------

  const currentModelId = shouldShowLauncher
    ? launcherModelId
    : session?.model_id ?? null;

  const currentModelRecord = currentModelId
    ? models.find((m) => m.id === currentModelId) ?? null
    : null;

  const compactModelLabel = currentModelId
    ? currentModelRecord?.model_name ?? currentModelId
    : globalArchitectModelId
      ? `默认: ${globalArchitectModelId}`
      : '选择模型';

  const hasEffectiveModel = Boolean(currentModelId || globalArchitectModelId);
  const displayName = session
    ? resolveSessionDisplayName(session, targetCard?.name)
    : '角色卡构建师';
  const avatarVersionKey = session
    ? `${session.updated_at}-${avatarVersion}`
    : String(avatarVersion);

  const showBottomStageBar =
    !shouldShowLauncher &&
    Boolean(session) &&
    !(activeTab === 'chat' && isKeyboardVisible);

  return (
    <View
      style={[
        styles.screen,
        {
          backgroundColor: colors.background,
          paddingTop: insets.top,
        },
      ]}
    >
      {/* 紧凑顶栏 */}
      <View
        style={[
          styles.topHeader,
          {
            backgroundColor: colors.background,
            borderBottomColor: colors.border,
          },
        ]}
      >
        <Pressable
          testID="architect-back-btn"
          onPress={handleGoBack}
          hitSlop={touchTarget.hitSlop}
          accessibilityRole="button"
          accessibilityLabel="返回上一页"
          style={({ pressed }) => [
            styles.headerIconBtn,
            pressed && { backgroundColor: colors.surfaceActive },
          ]}
        >
          <ArrowLeft size={20} color={colors.foreground} />
        </Pressable>

        {shouldShowLauncher ? (
          <View style={styles.launcherTitleBox}>
            <Text
              numberOfLines={1}
              style={[styles.topTitle, { color: colors.foreground }]}
            >
              角色卡构建师
            </Text>
          </View>
        ) : (
          <View style={styles.activeHeaderCenter}>
            <Text
              numberOfLines={1}
              style={[styles.topTitle, { color: colors.foreground }]}
            >
              {displayName}
            </Text>
            <Pressable
              testID="architect-model-switcher-btn"
              disabled={patchSessionMutation.isPending || isBusyGenerating}
              onPress={() => setModelPickerOpen(true)}
              accessibilityRole="button"
              accessibilityLabel={`切换构建师模型，当前：${compactModelLabel}`}
              style={({ pressed }) => [
                styles.modelCapsule,
                {
                  backgroundColor: hasEffectiveModel
                    ? colors.sidebar
                    : colors.warnSoft,
                  borderColor: hasEffectiveModel
                    ? colors.border
                    : colors.directorWarn,
                  borderRadius: radii.pill,
                  opacity:
                    patchSessionMutation.isPending || isBusyGenerating
                      ? 0.55
                      : pressed
                        ? 0.78
                        : 1,
                },
              ]}
            >
              <Cpu
                size={12}
                color={hasEffectiveModel ? colors.accent : colors.directorWarn}
              />
              <Text
                numberOfLines={1}
                style={[
                  styles.modelCapsuleText,
                  {
                    color: hasEffectiveModel
                      ? colors.foreground
                      : colors.directorWarn,
                  },
                ]}
              >
                {compactModelLabel}
              </Text>
              <ChevronDown
                size={12}
                color={
                  hasEffectiveModel
                    ? colors.foregroundMuted
                    : colors.directorWarn
                }
              />
            </Pressable>
          </View>
        )}

        {!shouldShowLauncher ? (
          <Pressable
            testID="architect-more-menu-btn"
            onPress={() => setActionMenuOpen(true)}
            hitSlop={touchTarget.hitSlop}
            accessibilityRole="button"
            accessibilityLabel="打开构建师操作菜单"
            style={({ pressed }) => [
              styles.headerIconBtn,
              pressed && { backgroundColor: colors.surfaceActive },
            ]}
          >
            <MoreVertical size={20} color={colors.foreground} />
          </Pressable>
        ) : (
          <View style={styles.headerIconPlaceholder} />
        )}
      </View>

      {/* 启动器 OR 活跃草稿四阶段工作台 */}
      {shouldShowLauncher ? (
        <View style={{ flex: 1, paddingBottom: insets.bottom }}>
          <ArchitectLauncher
            cards={cards}
            models={models}
            providers={providers}
            globalArchitectModelId={globalArchitectModelId}
            existingSession={session}
            initialMode={launcherPreset.mode ?? 'import_st'}
            initialCardId={launcherPreset.cardId}
            initialFile={launcherPreset.importFile ?? null}
            selectedModelId={launcherModelId}
            isStarting={startMutation.isPending}
            uploadProgress={startUploadProgress}
            onOpenModelPicker={() => setModelPickerOpen(true)}
            onStart={(params) => startMutation.mutate(params)}
            onReturnToActiveSession={
              session ? () => setShowLauncher(false) : undefined
            }
          />
        </View>
      ) : session ? (
        <View style={styles.workbenchBody}>
          {/* 四阶段步进条 */}
          <StageStepper
            currentStage={session.stage}
            disabled={patchSessionMutation.isPending || isBusyGenerating}
            onSelectStage={handleSelectStageOnly}
          />

          {/* {{user}} 玩家姓名快捷条 */}
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: colors.borderSubtle,
              backgroundColor: colors.sidebar,
            }}
          >
            <UserRound size={14} color={colors.accent} />
            <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
              {'{{user}}'} 姓名
            </Text>
            <TextInput
              testID="architect-workbench-player-name-input"
              value={playerNameDraft}
              onChangeText={setPlayerNameDraft}
              onEndEditing={handleCommitPlayerName}
              onSubmitEditing={handleCommitPlayerName}
              editable={!patchSessionMutation.isPending && !isBusyGenerating}
              placeholder="留空默认「用户」"
              placeholderTextColor={colors.foregroundExtraMuted}
              returnKeyType="done"
              style={{
                flex: 1,
                fontSize: 12.5,
                color: colors.foreground,
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: radii.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.border,
                backgroundColor: colors.background,
              }}
            />
          </View>

          {/* 竖屏双主视图分段切换器（构建对话 | 草稿审核 (N)） */}
          <View
            style={[
              styles.mainTabWrapper,
              {
                backgroundColor: colors.background,
                borderBottomColor: colors.borderSubtle,
              },
            ]}
          >
            <View
              style={[
                styles.mainTabTrack,
                {
                  backgroundColor: colors.sidebar,
                  borderColor: colors.borderSubtle,
                  borderRadius: radii.card,
                },
              ]}
            >
              <Pressable
                testID="architect-tab-chat"
                accessibilityRole="tab"
                accessibilityLabel="构建对话"
                accessibilityState={{ selected: activeTab === 'chat' }}
                onPress={() => {
                  if (activeTab !== 'chat') {
                    void Haptics.selectionAsync().catch(() => {});
                    setActiveTab('chat');
                  }
                }}
                style={[
                  styles.mainTabBtn,
                  {
                    borderRadius: radii.md,
                    backgroundColor:
                      activeTab === 'chat' ? colors.background : 'transparent',
                    borderColor:
                      activeTab === 'chat' ? colors.border : 'transparent',
                    borderWidth:
                      activeTab === 'chat' ? StyleSheet.hairlineWidth * 2 : 0,
                  },
                ]}
              >
                <MessageSquare
                  size={15}
                  color={
                    activeTab === 'chat'
                      ? colors.accent
                      : colors.foregroundMuted
                  }
                />
                <Text
                  style={{
                    fontSize: 13.5,
                    fontWeight: activeTab === 'chat' ? '700' : '500',
                    color:
                      activeTab === 'chat'
                        ? colors.foreground
                        : colors.foregroundMuted,
                  }}
                >
                  构建对话
                </Text>
              </Pressable>

              <Pressable
                testID="architect-tab-draft"
                accessibilityRole="tab"
                accessibilityLabel={`草稿审核 (${files.length})`}
                accessibilityState={{ selected: activeTab === 'draft' }}
                onPress={() => {
                  if (activeTab !== 'draft') {
                    void Haptics.selectionAsync().catch(() => {});
                    setActiveTab('draft');
                  }
                }}
                style={[
                  styles.mainTabBtn,
                  {
                    borderRadius: radii.md,
                    backgroundColor:
                      activeTab === 'draft' ? colors.background : 'transparent',
                    borderColor:
                      activeTab === 'draft' ? colors.border : 'transparent',
                    borderWidth:
                      activeTab === 'draft' ? StyleSheet.hairlineWidth * 2 : 0,
                  },
                ]}
              >
                <FolderTree
                  size={15}
                  color={
                    activeTab === 'draft'
                      ? colors.accent
                      : colors.foregroundMuted
                  }
                />
                <Text
                  style={{
                    fontSize: 13.5,
                    fontWeight: activeTab === 'draft' ? '700' : '500',
                    color:
                      activeTab === 'draft'
                        ? colors.foreground
                        : colors.foregroundMuted,
                  }}
                >
                  草稿审核 ({files.length})
                </Text>
                {pendingAiFiles.length > 0 ? (
                  <View
                    style={[
                      styles.pendingDot,
                      { backgroundColor: colors.directorWarn },
                    ]}
                  />
                ) : null}
              </Pressable>
            </View>
          </View>

          {/* 主视图内容区 */}
          <View style={styles.paneHost}>
            {activeTab === 'chat' ? (
              <ArchitectChatTab
                key={session.id}
                session={session}
                isSending={chatMutation.isPending}
                isAborting={abortMutation.isPending}
                onSendMessage={(msg) => handleSendMessage(msg)}
                onAbort={() => abortMutation.mutate()}
                onToolNavigate={handleToolNavigate}
              />
            ) : (
              <ArchitectDraftTab
                key={session.id}
                session={session}
                targetCard={targetCard}
                avatarVersion={avatarVersionKey}
                isUploadingAvatar={uploadAvatarMutation.isPending}
                subTab={draftSubTab}
                togglingWorldbookPath={togglingWorldbookPath}
                stateEnabled={stateEnabled}
                isUpdatingSession={patchSessionMutation.isPending}
                onChangeSubTab={setDraftSubTab}
                onOpenAvatarSheet={() => setAvatarSheetOpen(true)}
                onOpenFileModal={(relPath) => setEditingFilePath(relPath)}
                onRequestUnlockFile={(relPath) => setUnlockConfirmPath(relPath)}
                onToggleWorldbookUnlock={(entry, unlock) =>
                  void handleToggleWorldbookUnlock(entry, unlock)
                }
                onStateEnabledChange={(enabled) => {
                  setStateEnabled(enabled);
                  patchSessionMutation.mutate({ state_enabled: enabled });
                }}
                onPatchGreetings={handlePatchGreetings}
              />
            )}
          </View>

          {/* 底部固定阶段行动栏 */}
          {showBottomStageBar ? (
            <View
              style={[
                styles.bottomActionBar,
                {
                  backgroundColor: colors.card,
                  borderTopColor: colors.border,
                  paddingBottom: Math.max(insets.bottom, spacing.sm),
                },
              ]}
            >
              {session.stage === 4 && session.audit && (session.audit.errors.length + session.audit.warnings.length > 0) ? (
                <ScrollView style={{ maxHeight: 108 }} nestedScrollEnabled>
                  <Text style={{ color: colors.directorWarn, fontSize: 12, fontWeight: '600' }}>
                    落盘检查 · {session.audit.errors.length} 项待修复 · {session.audit.warnings.length} 项建议
                  </Text>
                  {[...session.audit.errors, ...session.audit.warnings].map((item, i) => (
                    <Text key={i} selectable style={{ color: colors.foreground, fontSize: 12, marginTop: 4 }}>{item}</Text>
                  ))}
                </ScrollView>
              ) : null}
              {session.stage === 4 && pendingAiFiles.length > 0 ? (
                <Pressable
                  testID="architect-stage4-pending-banner"
                  onPress={() => {
                    setActiveTab('draft');
                    setDraftSubTab('files');
                    const first = pendingAiFiles[0];
                    if (first) {
                      setEditingFilePath(first.rel_path);
                    }
                  }}
                  style={[
                    styles.pendingWarnBar,
                    {
                      backgroundColor: colors.warnSoft,
                      borderColor: colors.directorWarn,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  <AlertTriangle size={14} color={colors.directorWarn} />
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.pendingWarnText,
                      { color: colors.directorWarn },
                    ]}
                  >
                    尚有 {pendingAiFiles.length} 项「AI 补充（待审）」未确认，点击立即审阅
                  </Text>
                </Pressable>
              ) : null}

              <View style={styles.bottomActionRow}>
                {session.stage > 1 ? (
                  <PrimaryButton
                    testID="architect-prev-stage-btn"
                    label="上一阶段"
                    variant="secondary"
                    size="md"
                    disabled={
                      isBusyGenerating ||
                      patchSessionMutation.isPending ||
                      commitMutation.isPending
                    }
                    onPress={() =>
                      handleSelectStageOnly(
                        (session.stage - 1) as ArchitectStage,
                      )
                    }
                    style={{ minWidth: 94 }}
                  />
                ) : null}

                {session.stage < 4 ? (
                  <PrimaryButton
                    testID="architect-next-stage-btn"
                    label={`确认并进入阶段 ${session.stage + 1}`}
                    variant="primary"
                    size="md"
                    loading={patchSessionMutation.isPending}
                    disabled={isBusyGenerating || patchSessionMutation.isPending}
                    icon={<ArrowRight size={16} color={colors.primaryFg} />}
                    onPress={() => void handleAdvanceToNextStage()}
                    style={{ flex: 1 }}
                  />
                ) : (
                  <PrimaryButton
                    testID="architect-commit-btn"
                    label={
                      session.mode === 'refactor'
                        ? '应用改造更新'
                        : '正式创建角色卡'
                    }
                    variant="accent"
                    size="md"
                    disabled={
                      isBusyGenerating ||
                      commitMutation.isPending || patchSessionMutation.isPending ||
                      (session.mode !== 'refactor' && Boolean(session.audit?.errors.length)) || files.length === 0
                    }
                    icon={<CheckCircle2 size={16} color="#FFFFFF" />}
                    onPress={() => {
                      setCommitConflict(null);
                      setCommitSuccessResult(null);
                      setCommitModalOpen(true);
                    }}
                    style={{ flex: 1 }}
                  />
                )}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* ===================================================================
          弹窗与底部抽屉集合
          =================================================================== */}

      {/* 1. 构建师模型快切底部抽屉 */}
      <BottomSheetModal
        visible={modelPickerOpen}
        onClose={() => setModelPickerOpen(false)}
        title="选择构建师模型"
        subtitle="留空时默认跟随全局 architect 槽位配置"
        testID="architect-model-picker-sheet"
      >
        <View style={{ gap: spacing.md }}>
          <Pressable
            testID="architect-model-option-default"
            onPress={() => handleSelectModel(null)}
            style={[
              styles.modelOptionRow,
              {
                backgroundColor:
                  currentModelId === null ? colors.accentSoft : colors.card,
                borderColor:
                  currentModelId === null ? colors.accent : colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                跟随全局 architect 槽位
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: colors.foregroundMuted,
                  marginTop: 2,
                }}
              >
                {globalArchitectModelId
                  ? `当前全局生效：${globalArchitectModelId}`
                  : '全局 architect 槽位暂未配置，建议在下方指定模型'}
              </Text>
            </View>
            {currentModelId === null ? (
              <Check size={17} color={colors.accent} />
            ) : null}
          </Pressable>

          {groupedModels.length === 0 ? (
            <View style={{ alignItems: 'center', gap: 10, paddingVertical: 16 }}>
              <Text
                style={{
                  fontSize: 13,
                  color: colors.foregroundMuted,
                  textAlign: 'center',
                }}
              >
                当前尚未配置可用模型，请先前往「全局设置 -&gt; 供应商与模型」添加。
              </Text>
              <PrimaryButton
                label="前往全局设置配置模型"
                variant="secondary"
                size="sm"
                onPress={() => {
                  setModelPickerOpen(false);
                  router.push('/(drawer)/settings' as never);
                }}
              />
            </View>
          ) : (
            groupedModels.map((group) => (
              <View key={group.providerId} style={{ gap: 6 }}>
                <Text
                  style={[
                    styles.modelGroupTitle,
                    { color: colors.foregroundMuted },
                  ]}
                >
                  {group.label}
                </Text>
                {group.items.map((model) => {
                  const selected = currentModelId === model.id;
                  return (
                    <Pressable
                      key={model.id}
                      disabled={!group.enabled}
                      onPress={() => handleSelectModel(model.id)}
                      style={[
                        styles.modelOptionRow,
                        {
                          backgroundColor: selected
                            ? colors.accentSoft
                            : colors.background,
                          borderColor: selected ? colors.accent : colors.border,
                          borderRadius: radii.md,
                          opacity: group.enabled ? 1 : 0.45,
                        },
                      ]}
                    >
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 13.5,
                            fontWeight: '600',
                            color: colors.foreground,
                          }}
                        >
                          {model.model_name}
                        </Text>
                        <View style={styles.modelMetaTags}>
                          <Text
                            style={{
                              fontFamily: 'monospace',
                              fontSize: 11.5,
                              color: colors.foregroundMuted,
                            }}
                          >
                            {formatTokenCount(model.context_window)} 上下文
                          </Text>
                          {model.supports_reasoning ? (
                            <PillBadge label="推理" tone="accent" />
                          ) : null}
                        </View>
                      </View>
                      {selected ? (
                        <Check size={17} color={colors.accent} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            ))
          )}
        </View>
      </BottomSheetModal>

      {/* 2. 右上角工作台操作菜单抽屉 */}
      <BottomSheetModal
        visible={actionMenuOpen}
        onClose={() => setActionMenuOpen(false)}
        title="构建师草稿操作"
        testID="architect-action-menu-sheet"
      >
        <View style={{ gap: spacing.sm }}>
          <SurfaceCard
            testID="architect-menu-avatar-btn"
            variant="card"
            onPress={() => {
              setActionMenuOpen(false);
              setAvatarSheetOpen(true);
            }}
            style={styles.menuRow}
          >
            <Camera size={18} color={colors.accent} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.menuTitle, { color: colors.foreground }]}>
                上传 / 替换候选头像
              </Text>
              <Text style={[styles.menuDesc, { color: colors.foregroundMuted }]}>
                实时预览当前候选头像，或从相册/相机上传替换
              </Text>
            </View>
          </SurfaceCard>

          <SurfaceCard
            testID="architect-menu-new-task-btn"
            variant="card"
            disabled={isBusyGenerating}
            onPress={() => {
              setActionMenuOpen(false);
              setShowLauncher(true);
            }}
            style={styles.menuRow}
          >
            <Plus size={18} color={colors.foreground} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.menuTitle, { color: colors.foreground }]}>
                新建其他角色卡 / 切换模式
              </Text>
              <Text style={[styles.menuDesc, { color: colors.foregroundMuted }]}>
                返回启动面板导入新酒馆卡、从零灵感建卡或改造其他角色卡
              </Text>
            </View>
          </SurfaceCard>

          <SurfaceCard
            testID="architect-menu-discard-btn"
            variant="danger"
            disabled={isBusyGenerating}
            onPress={() => {
              setActionMenuOpen(false);
              setDiscardDialogOpen(true);
            }}
            style={styles.menuRow}
          >
            <Trash2 size={18} color={colors.danger} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.menuTitle, { color: colors.danger }]}>
                放弃并清空当前草稿
              </Text>
              <Text style={[styles.menuDesc, { color: colors.foreground }]}>
                彻底删除未落盘对话与草稿文件，不影响已有正式角色卡
              </Text>
            </View>
          </SurfaceCard>
        </View>
      </BottomSheetModal>

      {/* 3. 候选头像预览与上传抽屉 */}
      {session ? (
        <ArchitectAvatarSheet
          visible={avatarSheetOpen}
          onClose={() => setAvatarSheetOpen(false)}
          hasAvatar={session.has_avatar}
          avatarVersion={avatarVersionKey}
          fallbackMediaId={targetCard?.avatar_media_id}
          displayName={displayName}
          uploading={uploadAvatarMutation.isPending}
          uploadProgress={avatarUploadProgress}
          onUploadAvatar={(file) => uploadAvatarMutation.mutate(file)}
        />
      ) : null}

      {/* 4. 全屏草稿文件审阅、编辑与单列红绿 Diff 弹窗 */}
      {session && <DraftFileEditorModal
        key={session.id}
        session={session}
        visible={Boolean(editingFilePath)}
        relPath={editingFilePath}
        fileMeta={editingFileMeta}
        initialMode={editingFileInitialMode}
        onClose={() => {
          setEditingFilePath(null);
          setEditingFileInitialMode('preview');
        }}
      />}

      {/* 5. 阶段 4 落盘确认、409 乐观锁冲突与落盘成功双选项弹窗 */}
      {session ? (
        <CommitConfirmModal
          visible={commitModalOpen}
          session={session}
          targetCardName={targetCard?.name}
          pendingAiCount={pendingAiFiles.length}
          hasStateSchemaFile={hasStateSchemaFile}
          hasSchemaModifiedInRefactor={hasSchemaModifiedInRefactor}
          stateEnabled={stateEnabled}
          resetStateValues={resetStateValues}
          isCommitting={commitMutation.isPending}
          conflict={commitConflict}
          successResult={commitSuccessResult}
          onStateEnabledChange={(enabled) => {
            setStateEnabled(enabled);
            patchSessionMutation.mutate({ state_enabled: enabled });
          }}
          onResetStateValuesChange={setResetStateValues}
          onSubmitCommit={(payload) => commitMutation.mutate(payload)}
          onGoToChat={handleGoToChat}
          onInspectConflictFile={(relPath) => {
            setCommitModalOpen(false);
            setActiveTab('draft');
            setDraftSubTab('files');
            setEditingFileInitialMode('diff');
            setEditingFilePath(relPath);
          }}
          onClose={() => {
            setCommitModalOpen(false);
            setCommitConflict(null);
            setCommitSuccessResult(null);
          }}
        />
      ) : null}

      {/* 6. 409 dirty_draft_exists 脏草稿冲突二次确认 */}
      <ConfirmDialog
        testID="architect-dirty-conflict-dialog"
        visible={Boolean(dirtyConflictPending)}
        destructive
        title="存在尚未落盘的构建师草稿"
        description={dirtyConflictPending?.message}
        confirmLabel="放弃旧草稿并覆盖新建"
        cancelLabel="恢复继续现有草稿"
        loading={startMutation.isPending}
        onCancel={() => {
          setDirtyConflictPending(null);
          setShowLauncher(false);
          // 若脏草稿由其他端（如 Web 端）创建且本地缓存为空，主动重拉远端草稿恢复工作台
          void refetchSession();
        }}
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

      {/* 7. 放弃并清空草稿确认弹窗 */}
      <ConfirmDialog
        testID="architect-discard-dialog"
        visible={discardDialogOpen}
        destructive
        title="放弃并清空当前草稿？"
        description="此操作将彻底清空当前构建师对话记录、所有未落盘虚拟草稿文件以及临时候选头像，已落盘的正式角色卡不受影响。"
        confirmLabel="确认清空草稿"
        cancelLabel="继续编辑"
        loading={discardMutation.isPending}
        onCancel={() => setDiscardDialogOpen(false)}
        onConfirm={() => discardMutation.mutate()}
      />

      {/* 8. 草稿列表快捷解锁受保护记忆文件确认弹窗 */}
      <ConfirmDialog
        testID="architect-unlock-dialog"
        visible={Boolean(unlockConfirmPath)}
        destructive
        title="确认解锁受保护的历史记忆文件？"
        description={
          unlockConfirmPath
            ? `文件「${unlockConfirmPath}」默认处于锁定保护状态以防止破坏长期对话记忆。解锁后，你和构建师均可修改此文件。确定解锁吗？`
            : undefined
        }
        confirmLabel="确认解锁"
        cancelLabel="保持锁定"
        loading={unlockFileMutation.isPending}
        onCancel={() => setUnlockConfirmPath(null)}
        onConfirm={() => {
          if (unlockConfirmPath) {
            unlockFileMutation.mutate(unlockConfirmPath);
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
  errorScreen: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    gap: 10,
  },
  errorTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  errorDesc: {
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: 'center',
  },
  errorActions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 8,
  },
  topHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    minHeight: 54,
  },
  headerIconBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerIconPlaceholder: {
    width: 44,
    height: 44,
  },
  launcherTitleBox: {
    flex: 1,
    alignItems: 'center',
  },
  activeHeaderCenter: {
    flex: 1,
    alignItems: 'center',
    gap: 3,
  },
  topTitle: {
    fontSize: 15.5,
    fontWeight: '700',
  },
  modelCapsule: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderWidth: 1,
    maxWidth: 220,
  },
  modelCapsuleText: {
    fontSize: 11.5,
    fontWeight: '600',
    flexShrink: 1,
  },
  workbenchBody: {
    flex: 1,
  },
  mainTabWrapper: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  mainTabTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 3,
    gap: 4,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  mainTabBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  pendingDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  paneHost: {
    flex: 1,
  },
  bottomActionBar: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 12,
    paddingTop: 10,
    gap: 8,
  },
  pendingWarnBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderWidth: 1,
  },
  pendingWarnText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
  },
  bottomActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  modelGroupTitle: {
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 2,
  },
  modelOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    padding: 12,
    borderWidth: 1,
  },
  modelMetaTags: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  menuTitle: {
    fontSize: 14.5,
    fontWeight: '600',
  },
  menuDesc: {
    fontSize: 12,
    lineHeight: 17,
    marginTop: 2,
  },
});
