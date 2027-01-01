import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  Clock,
  Compass,
  Cpu,
  Dices,
  Eye,
  Image as ImageIcon,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Settings,
  Sparkles,
  Square,
  Upload,
  X,
} from 'lucide-react';
import {
  getImageMcpStatus,
  getModelSlots,
  listModels,
  listProviders,
  predictPlayerDirections,
  predictPlayerInput,
  probeImageMcpStatus,
  putModelSlots,
  queryKeys,
  uploadMedia,
} from '@/api/endpoints';
import {
  GLOBAL_SCOPE_ID,
  type ImageGenConfig,
  type ModelRecord,
  type PlayerAssistConfig,
  type PlayerAssistLengthPreset,
  type PlayerDirectionItem,
  type UserContentBlock,
} from '@/api/types';
import { toast } from '@/components/common/Toast';
import { cn, formatTokenCount } from '@/lib/utils';
import { subscribePlayerPredictDelta } from '@/stores/useStreamStore';
import { useUIStore } from '@/stores/useUIStore';

// =============================================================================
// 附件与设备判断辅助函数
// =============================================================================

interface AttachmentItem {
  localId: string;
  file: File;
  fileName: string;
  previewUrl: string;
  status: 'uploading' | 'ready' | 'error';
  mediaId?: string;
  mimeType?: string;
  error?: string;
}

let attachmentSeq = 0;

function isDesktopEnterSendEnv(): boolean {
  if (typeof window === 'undefined') {
    return true;
  }
  const isWideViewport = window.innerWidth >= 768;
  const isCoarsePointer =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
  return isWideViewport && !isCoarsePointer;
}

function getShortModelLabel(
  modelId: string | null | undefined,
  models: ModelRecord[],
): string {
  if (!modelId) {
    return '未配置模型';
  }
  const matched = models.find((m) => m.id === modelId);
  if (matched) {
    return matched.model_name;
  }
  const slashIdx = modelId.indexOf('/');
  return slashIdx >= 0 ? modelId.slice(slashIdx + 1) : modelId;
}

function resolveWebPlayerAssistAction(
  currentText: string,
  lastPredictedText: string | null,
): {
  mode: 'predict' | 'expand' | 'reroll';
  label: '帮写' | '扩写' | '换一句';
  draftHint: string | null;
  excludePrevious: string | null;
  shouldBackupDraft: boolean;
} {
  const trimmed = currentText.trim();
  const lastTrimmed = lastPredictedText?.trim() ?? '';
  if (!trimmed) {
    return {
      mode: 'predict',
      label: '帮写',
      draftHint: null,
      excludePrevious: null,
      shouldBackupDraft: false,
    };
  }
  if (lastTrimmed.length > 0 && trimmed === lastTrimmed) {
    return {
      mode: 'reroll',
      label: '换一句',
      draftHint: null,
      excludePrevious: trimmed,
      shouldBackupDraft: false,
    };
  }
  return {
    mode: 'expand',
    label: '扩写',
    draftHint: trimmed,
    excludePrevious: null,
    shouldBackupDraft: true,
  };
}

// =============================================================================
// Composer 主组件
// =============================================================================

export interface ComposerProps {
  /** 当前活跃角色卡 ID */
  cardId: string;
  /** 当前角色卡显示名 */
  cardName?: string;
  /** 当前角色卡是否正在流式生成中（决定发送钮切为停止钮） */
  isStreaming: boolean;
  /** 是否处于任意忙碌态（发送/重生成/回退中） */
  isBusy: boolean;
  /** 上一轮是否正处于状态师结算期（输入已提前解锁，发送将进入单槽预发队列） */
  isStateSettling?: boolean;
  /** 当前已在状态结算期排队的待发消息 */
  queuedSubmission?: {
    content: UserContentBlock[];
    forceDirector: boolean;
    hint?: string | null;
    continueScene?: boolean;
  } | null;
  /** 撤回排队待发消息回调 */
  onCancelQueued?: () => void;
  /** 当前角色卡是否启用玩家输入预测（输入框骰子代笔按钮） */
  playerAssistEnabled?: boolean;
  /** 当前角色卡玩家代笔完整配置（用于显示默认篇幅档位） */
  playerAssistConfig?: PlayerAssistConfig;
  /** 当前角色卡自动插画生成配置（every_turn 时在工具栏显示实时服务状态微标） */
  imageGenConfig?: ImageGenConfig;
  /** 外部触发聚焦输入框的递增版本号（如回退并编辑回填草稿后） */
  focusTrigger?: number;
  /** 提交用户消息回调 */
  onSubmit: (payload: {
    content: UserContentBlock[];
    forceDirector: boolean;
    hint?: string | null;
    continueScene?: boolean;
  }) => Promise<boolean> | boolean;
  /** 中断当前生成回调 */
  onAbort: () => Promise<void> | void;
  className?: string;
}

/**
 * 仿 Gemini 底部悬浮大胶囊输入框：
 * - 支持按钮选图、粘贴板贴图、拖拽上传，实时预览并组装 media_ref + text；
 * - 按角色卡自动保留/恢复文本草稿与单轮「推进剧情」开关，切换卡片不再丢失未发内容；
 * - 未配置主对话模型时提供温和前置引导条，一键直达默认模型槽位；
 * - 严格按桌面/移动端规范与中文输入法组合态控制回车行为。
 */
export function Composer({
  cardId,
  cardName,
  isStreaming,
  isBusy,
  isStateSettling = false,
  queuedSubmission = null,
  onCancelQueued,
  playerAssistEnabled = false,
  playerAssistConfig,
  imageGenConfig,
  focusTrigger = 0,
  onSubmit,
  onAbort,
  className,
}: ComposerProps) {
  const queryClient = useQueryClient();
  const openGlobalSettings = useUIStore((s) => s.openGlobalSettings);
  const storedDraft = useUIStore((s) => s.draftsByCard[cardId]);
  const setCardDraft = useUIStore((s) => s.setCardDraft);
  const clearCardDraft = useUIStore((s) => s.clearCardDraft);

  const [text, setText] = useState(() => storedDraft?.text ?? '');
  const [forceDirector, setForceDirector] = useState(
    () => storedDraft?.forceDirector ?? false,
  );
  const [directorHint, setDirectorHint] = useState(
    () => storedDraft?.directorHint ?? '',
  );
  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isAborting, setIsAborting] = useState(false);
  const [isPredicting, setIsPredicting] = useState(false);
  const [directions, setDirections] = useState<PlayerDirectionItem[]>([]);
  const [isLoadingDirections, setIsLoadingDirections] = useState(false);
  const [lastPredictedText, setLastPredictedText] = useState<string | null>(
    null,
  );
  const [backupUserDraft, setBackupUserDraft] = useState<string | null>(null);
  const [assistLengthOverride, setAssistLengthOverride] =
    useState<PlayerAssistLengthPreset | null>(null);
  const [isDesktopEnterSend, setIsDesktopEnterSend] = useState<boolean>(() =>
    isDesktopEnterSendEnv(),
  );

  const isEveryTurnImageGen = imageGenConfig?.mode === 'every_turn';
  const { data: imageMcpStatus } = useQuery({
    queryKey: queryKeys.mcpImageStatus,
    queryFn: getImageMcpStatus,
    enabled: isEveryTurnImageGen,
    staleTime: 20_000,
    refetchInterval: isEveryTurnImageGen ? 30_000 : false,
  });

  const probeImageMcpMutation = useMutation({
    mutationFn: probeImageMcpStatus,
    onSuccess: (status) => {
      queryClient.setQueryData(queryKeys.mcpImageStatus, status);
      if (status.state === 'online') {
        toast.success('生图服务已在线，后续回复将自动配图');
      } else {
        toast.info('生图服务当前仍未启动，将保持纯文本对话');
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '探测生图服务状态失败');
    },
  });

  // 监听视口尺寸变化以同步输入框虚拟键盘 enterKeyHint 提示
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const handleResize = () => {
      setIsDesktopEnterSend(isDesktopEnterSendEnv());
    };
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
    };
  }, []);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const predictAbortRef = useRef<AbortController | null>(null);
  const directionsAbortRef = useRef<AbortController | null>(null);
  const isComposingRef = useRef(false);
  const dragCounterRef = useRef(0);
  const activeCardIdRef = useRef(cardId);
  const attachmentsRef = useRef<AttachmentItem[]>(attachments);

  activeCardIdRef.current = cardId;
  attachmentsRef.current = attachments;

  // 拉取模型列表、供应商及全局/单卡模型槽位，供快捷切换下拉实时展示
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

  const { data: globalSlots = [], isSuccess: isGlobalSlotsLoaded } = useQuery({
    queryKey: queryKeys.modelSlots(GLOBAL_SCOPE_ID),
    queryFn: () => getModelSlots(GLOBAL_SCOPE_ID),
    staleTime: 30_000,
  });

  const { data: cardSlots = [], isSuccess: isCardSlotsLoaded } = useQuery({
    queryKey: queryKeys.modelSlots(cardId),
    queryFn: () => getModelSlots(cardId),
    staleTime: 15_000,
  });

  const providerNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of providers) {
      map.set(p.id, p.display_name || p.id);
    }
    return map;
  }, [providers]);

  const globalMainSlot = useMemo(
    () => globalSlots.find((s) => s.slot_name === 'main') ?? null,
    [globalSlots],
  );
  const cardMainSlot = useMemo(
    () => cardSlots.find((s) => s.slot_name === 'main') ?? null,
    [cardSlots],
  );

  const isMainOverridden = Boolean(cardMainSlot?.model_id);
  const effectiveMainModelId =
    cardMainSlot?.model_id ?? globalMainSlot?.model_id ?? null;

  const effectiveModelLabel = useMemo(
    () => getShortModelLabel(effectiveMainModelId, models),
    [effectiveMainModelId, models],
  );

  const globalModelLabel = useMemo(
    () =>
      globalMainSlot?.model_id
        ? getShortModelLabel(globalMainSlot.model_id, models)
        : '未配置',
    [globalMainSlot?.model_id, models],
  );

  // 按供应商分组展示全部已注册模型
  const groupedModels = useMemo(() => {
    const groups = new Map<string, ModelRecord[]>();
    for (const model of models) {
      const list = groups.get(model.provider_id) ?? [];
      list.push(model);
      groups.set(model.provider_id, list);
    }
    return Array.from(groups.entries()).map(([providerId, list]) => ({
      providerId,
      providerLabel: providerNameMap.get(providerId) ?? providerId,
      models: list,
    }));
  }, [models, providerNameMap]);

  // 快捷切换当前角色卡 main 模型槽位
  const switchModelMutation = useMutation({
    mutationFn: async (targetModelId: string | null) => {
      if (targetModelId === null) {
        return putModelSlots(cardId, [{ slot_name: 'main', model_id: null }]);
      }
      const existingSlot = cardMainSlot ?? globalMainSlot;
      return putModelSlots(cardId, [
        {
          slot_name: 'main',
          model_id: targetModelId,
          temperature: existingSlot?.temperature ?? 0.8,
          thinking_level: existingSlot?.thinking_level ?? null,
        },
      ]);
    },
    onSuccess: (updatedSlots, targetModelId) => {
      queryClient.setQueryData(queryKeys.modelSlots(cardId), updatedSlots);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.modelSlots(cardId),
      });
      if (targetModelId === null) {
        toast.success('已恢复跟随全局默认主模型');
      } else {
        const label = getShortModelLabel(targetModelId, models);
        toast.success(`当前角色主模型已切换为 ${label}`);
      }
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : '切换模型失败';
      toast.error(msg, '模型切换失败');
    },
  });

  const cancelPredict = useCallback(() => {
    if (predictAbortRef.current) {
      predictAbortRef.current.abort();
      predictAbortRef.current = null;
    }
    setIsPredicting(false);
  }, []);

  const cancelDirections = useCallback(() => {
    if (directionsAbortRef.current) {
      directionsAbortRef.current.abort();
      directionsAbortRef.current = null;
    }
    setIsLoadingDirections(false);
  }, []);

  // 切换角色卡时清理局部附件并恢复目标卡草稿与单轮开关（不再清空未发送的草稿）
  useEffect(() => {
    return () => {
      if (predictAbortRef.current) {
        predictAbortRef.current.abort();
        predictAbortRef.current = null;
      }
      if (directionsAbortRef.current) {
        directionsAbortRef.current.abort();
        directionsAbortRef.current = null;
      }
      for (const att of attachmentsRef.current) {
        URL.revokeObjectURL(att.previewUrl);
      }
    };
  }, []);

  useEffect(() => {
    cancelPredict();
    cancelDirections();
    setAttachments((prev) => {
      for (const att of prev) {
        URL.revokeObjectURL(att.previewUrl);
      }
      return [];
    });
    const nextDraft = useUIStore.getState().draftsByCard[cardId];
    setText(nextDraft?.text ?? '');
    setForceDirector(nextDraft?.forceDirector ?? false);
    setDirectorHint(nextDraft?.directorHint ?? '');
    setDirections([]);
    setLastPredictedText(null);
    setBackupUserDraft(null);
    setAssistLengthOverride(null);
    setIsDragOver(false);
    dragCounterRef.current = 0;
  }, [cancelDirections, cancelPredict, cardId]);

  // 外部写入草稿并触发聚焦（如用户气泡「回退并编辑」）时同步回填并把光标移至末尾
  useEffect(() => {
    if (focusTrigger <= 0) {
      return;
    }
    const latestDraft = useUIStore.getState().draftsByCard[cardId];
    if (latestDraft) {
      setText(latestDraft.text);
      setForceDirector(latestDraft.forceDirector);
      setDirectorHint(latestDraft.directorHint ?? '');
    }
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    });
  }, [cardId, focusTrigger]);

  const handleTextChange = useCallback(
    (nextValue: string) => {
      if (isPredicting) {
        cancelPredict();
      }
      setText(nextValue);
      setCardDraft(cardId, { text: nextValue });
      if (
        lastPredictedText !== null &&
        nextValue.trim() !== lastPredictedText.trim()
      ) {
        setLastPredictedText(null);
        setBackupUserDraft(null);
      }
    },
    [cancelPredict, cardId, isPredicting, lastPredictedText, setCardDraft],
  );

  const handleToggleForceDirector = useCallback(() => {
    setForceDirector((prev) => {
      const next = !prev;
      setCardDraft(cardId, { forceDirector: next });
      return next;
    });
  }, [cardId, setCardDraft]);

  const handleDirectorHintChange = useCallback(
    (nextHint: string) => {
      setDirectorHint(nextHint);
      setCardDraft(cardId, { directorHint: nextHint });
    },
    [cardId, setCardDraft],
  );

  // 自动调整 textarea 高度
  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    el.style.height = 'auto';
    const nextHeight = Math.min(el.scrollHeight, 180);
    el.style.height = `${Math.max(nextHeight, 24)}px`;
  }, []);

  useEffect(() => {
    adjustTextareaHeight();
  }, [text, adjustTextareaHeight]);

  // 上传单张图片并更新附件状态
  const uploadSingleAttachment = useCallback(
    async (localId: string, file: File, targetCardId: string) => {
      try {
        const uploaded = await uploadMedia(targetCardId, file);
        if (activeCardIdRef.current !== targetCardId) {
          return;
        }
        setAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: 'ready',
                  mediaId: uploaded.id,
                  mimeType: uploaded.mime_type || file.type || 'image/png',
                  error: undefined,
                }
              : item,
          ),
        );
      } catch (err) {
        if (activeCardIdRef.current !== targetCardId) {
          return;
        }
        const message = err instanceof Error ? err.message : '图片上传失败';
        setAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? { ...item, status: 'error', error: message }
              : item,
          ),
        );
        toast.error(message, '图片上传失败');
      }
    },
    [],
  );

  // 批量加入图片并立即触发上传
  const enqueueFiles = useCallback(
    (files: File[]) => {
      const imageFiles = files.filter((file) =>
        file.type ? file.type.startsWith('image/') : true,
      );
      if (imageFiles.length === 0) {
        toast.warning('当前仅支持上传图片格式文件');
        return;
      }

      const targetCardId = cardId;
      const created: AttachmentItem[] = imageFiles.map((file) => {
        attachmentSeq += 1;
        return {
          localId: `att-${Date.now()}-${attachmentSeq}`,
          file,
          fileName: file.name || `image-${attachmentSeq}.png`,
          previewUrl: URL.createObjectURL(file),
          status: 'uploading',
        };
      });

      setAttachments((prev) => [...prev, ...created]);
      for (const item of created) {
        void uploadSingleAttachment(item.localId, item.file, targetCardId);
      }
    },
    [cardId, uploadSingleAttachment],
  );

  const handleFileInputChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      if (files.length > 0) {
        enqueueFiles(files);
      }
      e.target.value = '';
    },
    [enqueueFiles],
  );

  const handleRemoveAttachment = useCallback((localId: string) => {
    setAttachments((prev) => {
      const target = prev.find((item) => item.localId === localId);
      if (target) {
        URL.revokeObjectURL(target.previewUrl);
      }
      return prev.filter((item) => item.localId !== localId);
    });
  }, []);

  const handleRetryAttachment = useCallback(
    (item: AttachmentItem) => {
      setAttachments((prev) =>
        prev.map((att) =>
          att.localId === item.localId
            ? { ...att, status: 'uploading', error: undefined }
            : att,
        ),
      );
      void uploadSingleAttachment(item.localId, item.file, cardId);
    },
    [cardId, uploadSingleAttachment],
  );

  // 粘贴板直接贴图
  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(e.clipboardData?.items ?? []);
      const imageFiles: File[] = [];
      for (const item of items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            imageFiles.push(file);
          }
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault();
        enqueueFiles(imageFiles);
      }
    },
    [enqueueFiles],
  );

  // 拖拽图片上传
  const handleDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) {
      return;
    }
    e.preventDefault();
    dragCounterRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) {
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) {
      return;
    }
    e.preventDefault();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      dragCounterRef.current = 0;
      setIsDragOver(false);
      const files = Array.from(e.dataTransfer?.files ?? []).filter((f) =>
        f.type.startsWith('image/'),
      );
      if (files.length > 0) {
        enqueueFiles(files);
      } else if (e.dataTransfer?.files?.length) {
        toast.warning('请拖入图片文件');
      }
    },
    [enqueueFiles],
  );

  const hasUploadingAttachment = attachments.some(
    (item) => item.status === 'uploading',
  );
  const readyAttachments = attachments.filter(
    (item) => item.status === 'ready' && Boolean(item.mediaId),
  );
  const canSubmit =
    !isStreaming &&
    !isBusy &&
    !hasUploadingAttachment &&
    (text.trim().length > 0 || readyAttachments.length > 0);

  // 提交发送
  const handleSubmit = useCallback(async () => {
    if (isStreaming || isBusy) {
      return;
    }
    if (hasUploadingAttachment) {
      toast.info('图片仍在上传中，请稍候再发送');
      return;
    }

    const trimmedText = text.trim();
    const blocks: UserContentBlock[] = [];
    for (const att of readyAttachments) {
      if (att.mediaId) {
        blocks.push({
          type: 'media_ref',
          media_id: att.mediaId,
          mime_type: att.mimeType,
          status: 'ready',
        });
      }
    }
    if (trimmedText) {
      blocks.push({
        type: 'text',
        text: trimmedText,
      });
    }

    if (blocks.length === 0) {
      return;
    }

    const submitCardId = cardId;
    const currentForceDirector = forceDirector;
    const currentHint = currentForceDirector ? directorHint.trim() || null : null;
    const prevText = text;
    const prevHint = directorHint;
    const prevAttachments = attachments;

    // 乐观清空输入区与已保存草稿，中止挂起预测并单轮复位「推进剧情」与小纸条
    cancelPredict();
    cancelDirections();
    setText('');
    setForceDirector(false);
    setDirectorHint('');
    setDirections([]);
    setAttachments([]);
    setLastPredictedText(null);
    setBackupUserDraft(null);
    clearCardDraft(submitCardId);

    const accepted = await onSubmit({
      content: blocks,
      forceDirector: currentForceDirector,
      hint: currentHint,
    });

    if (accepted) {
      for (const att of prevAttachments) {
        URL.revokeObjectURL(att.previewUrl);
      }
    } else if (activeCardIdRef.current === submitCardId) {
      // 仅在仍停留在同一张角色卡时恢复草稿与附件，避免跨卡串台与失效 Blob URL 泄漏
      setText(prevText);
      setForceDirector(currentForceDirector);
      setDirectorHint(prevHint);
      setAttachments(prevAttachments);
      setCardDraft(submitCardId, {
        text: prevText,
        forceDirector: currentForceDirector,
        directorHint: prevHint,
      });
    } else {
      // 即使已切到其他卡，也将失败文本写回原卡草稿，防止心血丢失
      setCardDraft(submitCardId, {
        text: prevText,
        forceDirector: currentForceDirector,
        directorHint: prevHint,
      });
      for (const att of prevAttachments) {
        URL.revokeObjectURL(att.previewUrl);
      }
    }
  }, [
    attachments,
    cancelDirections,
    cancelPredict,
    cardId,
    clearCardDraft,
    directorHint,
    forceDirector,
    hasUploadingAttachment,
    isBusy,
    isStreaming,
    onSubmit,
    readyAttachments,
    setCardDraft,
    text,
  ]);

  const canContinueScene =
    !isStreaming &&
    !isBusy &&
    !queuedSubmission &&
    !hasUploadingAttachment &&
    text.trim().length === 0 &&
    attachments.length === 0;

  // 免输入「继续剧情 / 静观其变」推进下一轮
  const handleContinueScene = useCallback(async () => {
    if (!canContinueScene) {
      return;
    }
    const submitCardId = cardId;
    const currentForceDirector = forceDirector;
    const currentHint = currentForceDirector ? directorHint.trim() || null : null;
    const prevHint = directorHint;

    cancelPredict();
    cancelDirections();
    setForceDirector(false);
    setDirectorHint('');
    setDirections([]);
    clearCardDraft(submitCardId);

    const accepted = await onSubmit({
      content: [],
      forceDirector: currentForceDirector,
      hint: currentHint,
      continueScene: true,
    });

    if (!accepted) {
      setCardDraft(submitCardId, {
        forceDirector: currentForceDirector,
        directorHint: prevHint,
      });
      if (activeCardIdRef.current === submitCardId) {
        setForceDirector(currentForceDirector);
        setDirectorHint(prevHint);
      }
    }
  }, [
    canContinueScene,
    cancelDirections,
    cancelPredict,
    cardId,
    clearCardDraft,
    directorHint,
    forceDirector,
    onSubmit,
    setCardDraft,
  ]);

  const assistAction = useMemo(
    () => resolveWebPlayerAssistAction(text, lastPredictedText),
    [lastPredictedText, text],
  );

  const effectiveAssistLengthPreset: PlayerAssistLengthPreset =
    assistLengthOverride ?? playerAssistConfig?.length_preset ?? 'medium';

  const assistLengthShortBadge =
    effectiveAssistLengthPreset === 'short'
      ? '短'
      : effectiveAssistLengthPreset === 'long'
        ? '长'
        : effectiveAssistLengthPreset === 'custom'
          ? '自'
          : '中';

  const handleFetchDirections = useCallback(async () => {
    if (isLoadingDirections) {
      cancelDirections();
      return;
    }
    if (!playerAssistEnabled || isStreaming || isBusy || isPredicting) {
      return;
    }
    if (directions.length > 0) {
      setDirections([]);
      return;
    }
    const targetCardId = cardId;
    const controller = new AbortController();
    directionsAbortRef.current = controller;
    setIsLoadingDirections(true);
    try {
      const res = await predictPlayerDirections(targetCardId, {
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        activeCardIdRef.current !== targetCardId
      ) {
        return;
      }
      setDirections(res.directions ?? []);
    } catch (err) {
      const isAbortedErr =
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError');
      if (!isAbortedErr && activeCardIdRef.current === targetCardId) {
        toast.error(err instanceof Error ? err.message : '获取灵感方向失败');
      }
    } finally {
      if (directionsAbortRef.current === controller) {
        directionsAbortRef.current = null;
        setIsLoadingDirections(false);
      }
    }
  }, [
    cancelDirections,
    cardId,
    directions.length,
    isBusy,
    isLoadingDirections,
    isPredicting,
    isStreaming,
    playerAssistEnabled,
  ]);

  const handlePredictInput = useCallback(
    async (options?: {
      explicitPreset?: PlayerAssistLengthPreset | null;
      explicitIntent?: string | null;
    }) => {
      if (isPredicting) {
        cancelPredict();
        return;
      }
      if (!playerAssistEnabled || isStreaming || isBusy) {
        return;
      }
      const targetCardId = cardId;
      const explicitIntent = options?.explicitIntent?.trim() || null;
      const action = resolveWebPlayerAssistAction(text, lastPredictedText);
      const effectiveDraftHint = explicitIntent ?? action.draftHint;
      const effectiveExcludePrev = explicitIntent ? null : action.excludePrevious;
      const prevManualDraft =
        explicitIntent !== null
          ? text.trim() && text.trim() !== (lastPredictedText?.trim() ?? '')
            ? text
            : null
          : action.shouldBackupDraft
            ? text
            : null;
      const chosenPreset =
        options?.explicitPreset !== undefined
          ? options.explicitPreset
          : assistLengthOverride;

      if (explicitIntent) {
        setDirections([]);
      }

      const requestId = `pred-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let streamedRaw = '';
      let backedUpDuringStream = false;

      const unsubscribeDelta = subscribePlayerPredictDelta((payload) => {
        if (
          payload.card_id !== targetCardId ||
          payload.request_id !== requestId ||
          !payload.delta ||
          activeCardIdRef.current !== targetCardId
        ) {
          return;
        }
        if (!backedUpDuringStream && prevManualDraft !== null) {
          backedUpDuringStream = true;
          setBackupUserDraft(prevManualDraft);
        }
        streamedRaw += payload.delta;
        setText(streamedRaw);
      });

      const controller = new AbortController();
      predictAbortRef.current = controller;
      setIsPredicting(true);
      try {
        const res = await predictPlayerInput(
          targetCardId,
          {
            draft_hint: effectiveDraftHint,
            exclude_previous: effectiveExcludePrev,
            request_id: requestId,
            ...(chosenPreset ? { length_preset: chosenPreset } : {}),
          },
          { signal: controller.signal },
        );
        if (
          controller.signal.aborted ||
          activeCardIdRef.current !== targetCardId
        ) {
          return;
        }
        const nextSuggestion = res.suggestion.trim();
        if (!nextSuggestion) {
          toast.info('未生成有效回复建议，请重试');
          return;
        }
        if (prevManualDraft !== null && !backedUpDuringStream) {
          setBackupUserDraft(prevManualDraft);
        }
        setLastPredictedText(nextSuggestion);
        setText(nextSuggestion);
        setCardDraft(targetCardId, { text: nextSuggestion });
        window.requestAnimationFrame(() => {
          adjustTextareaHeight();
          const el = textareaRef.current;
          if (el) {
            el.focus();
            const len = nextSuggestion.length;
            el.setSelectionRange(len, len);
          }
        });
      } catch (err) {
        const isAbortedErr =
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError');
        if (!isAbortedErr && activeCardIdRef.current === targetCardId) {
          toast.error(
            err instanceof Error ? err.message : '生成玩家回复建议失败',
          );
        }
      } finally {
        unsubscribeDelta();
        if (predictAbortRef.current === controller) {
          predictAbortRef.current = null;
          setIsPredicting(false);
        }
      }
    },
    [
      adjustTextareaHeight,
      assistLengthOverride,
      cancelPredict,
      cardId,
      isBusy,
      isPredicting,
      isStreaming,
      lastPredictedText,
      playerAssistEnabled,
      setCardDraft,
      text,
    ],
  );

  const handleUndoPredictedDraft = useCallback(() => {
    if (backupUserDraft === null) {
      return;
    }
    const restored = backupUserDraft;
    setBackupUserDraft(null);
    setLastPredictedText(null);
    setText(restored);
    setCardDraft(cardId, { text: restored });
    window.requestAnimationFrame(() => {
      adjustTextareaHeight();
      const el = textareaRef.current;
      if (el) {
        el.focus();
        const len = restored.length;
        el.setSelectionRange(len, len);
      }
    });
  }, [adjustTextareaHeight, backupUserDraft, cardId, setCardDraft]);

  const handleAbortClick = useCallback(async () => {
    if (isAborting) {
      return;
    }
    setIsAborting(true);
    try {
      await onAbort();
    } finally {
      setIsAborting(false);
    }
  }, [isAborting, onAbort]);

  // 键盘事件严格遵守手册 3.2 节与中文 IME 保护
  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key !== 'Enter') {
        return;
      }

      // 严禁在中文/日文输入法选词组合期间误触发发送
      if (
        isComposingRef.current ||
        e.nativeEvent.isComposing ||
        e.keyCode === 229
      ) {
        return;
      }

      // 移动端或粗指针触控设备：回车固定换行，仅按钮发送
      if (!isDesktopEnterSendEnv()) {
        return;
      }

      // 桌面端：Shift+Enter 换行；纯 Enter 发送
      if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) {
        return;
      }

      e.preventDefault();
      if (canSubmit) {
        void handleSubmit();
      }
    },
    [canSubmit, handleSubmit],
  );

  const showMissingModelHint =
    isGlobalSlotsLoaded && isCardSlotsLoaded && !effectiveMainModelId;

  return (
    <div
      className={cn(
        'w-full shrink-0 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)]/95 to-transparent px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6',
        className,
      )}
    >
      <div className="mx-auto w-full max-w-[820px]">
        {queuedSubmission && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--accent)]/35 bg-[var(--accent-soft)]/55 px-3.5 py-2 text-xs text-[var(--text-primary)]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--accent)]">
              <Clock className="h-3.5 w-3.5 shrink-0" />
              {queuedSubmission.continueScene
                ? '「继续剧情」已加入队列，待本轮状态结算完自动推进'
                : '下一轮消息已加入队列，待本轮状态结算完自动发送'}
            </span>
            {onCancelQueued && (
              <button
                type="button"
                onClick={onCancelQueued}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] transition-colors hover:bg-[var(--bg-hover)]"
              >
                <RotateCcw className="h-3 w-3 text-[var(--accent)]" />
                撤回排队
              </button>
            )}
          </div>
        )}

        {directions.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 shadow-2xs">
            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent)]">
              <Compass className="h-3.5 w-3.5 shrink-0" />
              <span>灵感方向：</span>
            </span>
            {directions.map((dir, idx) => (
              <button
                key={`${idx}-${dir.label}`}
                type="button"
                disabled={isPredicting || isStreaming || isBusy}
                onClick={() =>
                  void handlePredictInput({ explicitIntent: dir.intent })
                }
                title={dir.intent}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--accent)]/30 bg-[var(--accent-soft)]/55 px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent-soft)] disabled:opacity-50"
              >
                <span>{dir.label}</span>
              </button>
            ))}
            <button
              type="button"
              onClick={() => setDirections([])}
              aria-label="关闭灵感方向"
              className="ml-auto rounded-full p-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {showMissingModelHint && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[color-mix(in_srgb,var(--warning)_38%,var(--border-subtle))] bg-[var(--warning-bg)]/65 px-3.5 py-2 text-xs text-[var(--warning)]">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              尚未配置主对话模型（main 槽位），配置后即可开始对话
            </span>
            <button
              type="button"
              onClick={() =>
                openGlobalSettings(models.length === 0 ? 'providers' : 'slots')
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              <Settings className="h-3 w-3 text-[var(--accent)]" />
              前往配置
            </button>
          </div>
        )}

        <div
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={cn(
            'relative rounded-3xl border bg-[var(--bg-surface)] shadow-[var(--shadow-composer)] transition-all',
            isDragOver
              ? 'border-dashed border-[var(--accent)] bg-[var(--accent-soft)]/25'
              : 'border-[var(--border-subtle)] focus-within:border-[var(--accent)]/60',
          )}
        >
          {/* 拖拽上传覆盖提示 */}
          {isDragOver && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-3xl bg-[var(--bg-surface)]/85 backdrop-blur-xs">
              <div className="inline-flex items-center gap-2 rounded-full border border-[var(--accent)]/40 bg-[var(--accent-soft)]/50 px-4 py-2 text-sm font-medium text-[var(--accent)]">
                <Upload className="h-4 w-4" />
                <span>松开鼠标以上传图片</span>
              </div>
            </div>
          )}

          {/* 隐藏文件选择器 */}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            onChange={handleFileInputChange}
            className="hidden"
            aria-label="选择图片附件"
          />

          {/* 图片附件预览区 */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2.5 px-4 pt-3.5">
              {attachments.map((att) => (
                <div
                  key={att.localId}
                  className={cn(
                    'group/att relative h-16 w-16 overflow-hidden rounded-2xl border bg-[var(--bg-surface-subtle)]',
                    att.status === 'error'
                      ? 'border-[var(--danger)]'
                      : 'border-[var(--border-subtle)]',
                  )}
                >
                  <img
                    src={att.previewUrl}
                    alt={att.fileName}
                    className={cn(
                      'h-full w-full object-cover',
                      att.status !== 'ready' && 'opacity-65',
                    )}
                  />

                  {att.status === 'uploading' && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/35 text-white">
                      <Loader2 className="h-4 w-4 animate-spin" />
                    </div>
                  )}

                  {att.status === 'error' && (
                    <button
                      type="button"
                      onClick={() => handleRetryAttachment(att)}
                      title={att.error ? `${att.error}（点击重试）` : '上传失败，点击重试'}
                      className="absolute inset-0 flex flex-col items-center justify-center gap-0.5 bg-black/55 px-1 text-[10px] font-medium text-white"
                    >
                      <AlertCircle className="h-3.5 w-3.5 text-[var(--danger)]" />
                      <span>重试</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => handleRemoveAttachment(att.localId)}
                    aria-label="移除图片"
                    className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-black/65 text-white transition-opacity hover:bg-black/85"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* 单轮剧情小纸条（开启「推进剧情」时平滑展开） */}
          {forceDirector && (
            <div className="flex items-center gap-2 border-b border-[var(--border-subtle)]/70 px-4 py-2">
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              <input
                type="text"
                value={directorHint}
                onChange={(e) => handleDirectorHintChange(e.target.value)}
                placeholder="本轮剧情小纸条（可选）：如安排某人敲门、自然转换场景或细腻描写心理…"
                aria-label="本轮剧情小纸条"
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 focus:outline-none"
              />
              {directorHint && (
                <button
                  type="button"
                  onClick={() => handleDirectorHintChange('')}
                  aria-label="清空剧情小纸条"
                  className="rounded-full p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {/* 多行自适应输入区 */}
          <div className="px-4 pt-3.5 pb-1.5">
            <textarea
              ref={textareaRef}
              rows={1}
              value={text}
              enterKeyHint={isDesktopEnterSend ? 'send' : 'enter'}
              onChange={(e) => handleTextChange(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              placeholder={
                isStateSettling && !queuedSubmission
                  ? '状态师正在后台结算，可提前输入下一轮消息预发…'
                  : cardName
                    ? `向 ${cardName} 发送消息…`
                    : '输入消息内容…'
              }
              aria-label="消息输入框"
              className="max-h-[180px] min-h-[24px] w-full resize-none bg-transparent text-[0.95rem] leading-6 text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/75 focus:outline-none"
            />
          </div>

          {/* 底部控制栏（移动端紧凑不溢出） */}
          <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
            {/* 左侧：添加图片附件按钮 + 每轮生图状态微标 */}
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isStreaming}
                title="上传图片附件（也支持直接粘贴或拖拽）"
                aria-label="添加图片附件"
                className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Plus className="h-5 w-5" />
              </button>

              {isEveryTurnImageGen && imageMcpStatus && (
                <button
                  type="button"
                  disabled={probeImageMcpMutation.isPending}
                  onClick={() => {
                    if (imageMcpStatus.state === 'standby') {
                      probeImageMcpMutation.mutate();
                    }
                  }}
                  title={
                    imageMcpStatus.state === 'online'
                      ? `每轮自动生图已就绪${imageGenConfig?.style_prompt ? `（画风：${imageGenConfig.style_prompt}）` : ''}`
                      : imageMcpStatus.state === 'standby'
                        ? '生图服务当前离线（已静默纯文本模式），点击立即探测服务是否已重启'
                        : '生图 MCP 当前未启用或未配置，将保持纯文本对话'
                  }
                  className={cn(
                    'hidden items-center gap-1 rounded-full border px-2 py-1 text-[11px] font-medium transition-colors sm:inline-flex',
                    imageMcpStatus.state === 'online'
                      ? 'border-[var(--accent)]/35 bg-[var(--accent-soft)]/70 text-[var(--accent)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  )}
                >
                  {probeImageMcpMutation.isPending ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ImageIcon className="h-3 w-3 shrink-0" />
                  )}
                  <span>
                    {imageMcpStatus.state === 'online'
                      ? '自动配图'
                      : '生图离线'}
                  </span>
                </button>
              )}
            </div>

            {/* 右侧：推进剧情单轮开关 + 可选骰子帮写钮 + 快捷模型下拉胶囊 + 发送/中断按钮 */}
            <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
              {/* 免输入「继续剧情」快捷胶囊（仅输入框为空时展示） */}
              {canContinueScene && (
                <button
                  type="button"
                  onClick={() => void handleContinueScene()}
                  title="不输入台词，静观其变让角色或场景自然推进下一幕"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Play className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                  <span className="whitespace-nowrap">继续</span>
                </button>
              )}

              {/* 「推进剧情」单轮切换开关 */}
              <button
                type="button"
                onClick={handleToggleForceDirector}
                disabled={isStreaming}
                aria-pressed={forceDirector}
                title="开启后本轮将强制唤醒幕后导演推进剧情，并可填写单轮剧情小纸条（发送后自动复位）"
                className={cn(
                  'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1.5 text-xs font-medium transition-all disabled:cursor-not-allowed disabled:opacity-45',
                  forceDirector
                    ? 'border-[var(--accent)]/45 bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-nowrap">推进剧情</span>
              </button>

              {playerAssistEnabled && (
                <div className="inline-flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleFetchDirections()}
                    disabled={!isLoadingDirections && (isStreaming || isBusy || isPredicting)}
                    title="提供 3 个不同切入点的下一步行动方向胶囊，点击即可定向流式扩写"
                    className={cn(
                      'hidden shrink-0 items-center gap-1 rounded-full border px-2.5 py-1.5 text-xs font-medium transition-all disabled:cursor-not-allowed disabled:opacity-45 sm:inline-flex',
                      directions.length > 0 || isLoadingDirections
                        ? 'border-[var(--accent)]/45 bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {isLoadingDirections ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : (
                      <Compass className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    )}
                    <span className="whitespace-nowrap">灵感</span>
                  </button>

                  <div className="inline-flex items-center">
                    <button
                      type="button"
                      onClick={() => void handlePredictInput()}
                      disabled={!isPredicting && (isStreaming || isBusy)}
                      title={
                        isPredicting
                          ? '点击取消生成玩家回复建议'
                          : assistAction.mode === 'expand'
                            ? '按当前输入的意图草稿，以玩家视角润色扩写'
                            : assistAction.mode === 'reroll'
                              ? '不满意当前建议？点击换一个新方向重摇'
                              : '以玩家已知视角帮你预测并填写下一句回复'
                      }
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-l-full border border-r-0 px-2.5 py-1.5 text-xs font-medium transition-all disabled:cursor-not-allowed disabled:opacity-45',
                        isPredicting
                          ? 'border-[var(--accent)]/45 bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {isPredicting ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                      ) : (
                        <Dices className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                      )}
                      <span className="whitespace-nowrap">
                        {isPredicting ? '取消' : assistAction.label}
                      </span>
                    </button>

                    <DropdownMenu.Root>
                      <DropdownMenu.Trigger asChild>
                        <button
                          type="button"
                          disabled={isPredicting || isStreaming || isBusy}
                          title="快捷切换帮写师本次篇幅档位"
                          aria-label="切换帮写师篇幅档位"
                          className={cn(
                            'inline-flex shrink-0 items-center gap-0.5 rounded-r-full border px-1.5 py-1.5 text-[11px] font-medium transition-all disabled:cursor-not-allowed disabled:opacity-45',
                            assistLengthOverride
                              ? 'border-[var(--accent)]/45 bg-[var(--accent-soft)] text-[var(--accent)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          <span>{assistLengthShortBadge}</span>
                          <ChevronDown className="h-2.5 w-2.5 opacity-70" />
                        </button>
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content
                          align="end"
                          side="top"
                          sideOffset={8}
                          className="z-50 w-[210px] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 shadow-[var(--shadow-floating)]"
                        >
                          <div className="px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)]">
                            帮写师本次生成篇幅
                          </div>
                          {(
                            [
                              [null, '跟随单卡默认', '按当前卡设置'],
                              ['short', '简短轻快', '50 ~ 120 字'],
                              ['medium', '适中丰满', '120 ~ 260 字'],
                              ['long', '详细长段', '260 ~ 500 字'],
                            ] as ReadonlyArray<
                              [PlayerAssistLengthPreset | null, string, string]
                            >
                          ).map(([presetVal, title, desc]) => {
                            const selected = assistLengthOverride === presetVal;
                            return (
                              <DropdownMenu.Item
                                key={String(presetVal)}
                                onSelect={() => {
                                  setAssistLengthOverride(presetVal);
                                }}
                                className="flex cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-xs outline-none transition-colors hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]"
                              >
                                <div className="min-w-0">
                                  <div className="font-medium text-[var(--text-primary)]">
                                    {title}
                                  </div>
                                  <div className="text-[10px] text-[var(--text-secondary)]">
                                    {desc}
                                  </div>
                                </div>
                                {selected && (
                                  <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                                )}
                              </DropdownMenu.Item>
                            );
                          })}
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                  </div>

                  {backupUserDraft !== null && !isPredicting && (
                    <button
                      type="button"
                      onClick={handleUndoPredictedDraft}
                      title="恢复扩写前的原草稿"
                      aria-label="恢复原草稿"
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )}

              {/* 快捷模型下拉胶囊 */}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    disabled={switchModelMutation.isPending}
                    title={
                      isMainOverridden
                        ? `当前角色已覆写主模型：${effectiveModelLabel}`
                        : `当前跟随全局默认主模型：${effectiveModelLabel}`
                    }
                    className={cn(
                      'inline-flex max-w-[126px] items-center gap-1 rounded-full border px-2.5 py-1.5 text-xs font-medium transition-colors min-[400px]:max-w-[156px] sm:max-w-[210px]',
                      isMainOverridden
                        ? 'border-[var(--accent)]/35 bg-[var(--bg-surface-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {switchModelMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                    ) : (
                      <Cpu className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    )}
                    <span className="truncate">{effectiveModelLabel}</span>
                    {isMainOverridden && (
                      <span
                        aria-label="已单卡覆写"
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]"
                      />
                    )}
                    <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
                  </button>
                </DropdownMenu.Trigger>

                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    align="end"
                    side="top"
                    sideOffset={8}
                    className="z-50 max-h-[360px] w-[280px] overflow-y-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 shadow-[var(--shadow-floating)] sm:w-[310px]"
                  >
                    <div className="px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                      切换当前角色主对话模型（main 槽位）
                    </div>

                    {/* 跟随全局默认 */}
                    <DropdownMenu.Item
                      onSelect={() => {
                        if (isMainOverridden) {
                          switchModelMutation.mutate(null);
                        }
                      }}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-xs outline-none transition-colors hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <RotateCcw className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                        <div className="min-w-0">
                          <div className="truncate font-medium text-[var(--text-primary)]">
                            跟随全局默认
                          </div>
                          <div className="truncate text-[11px] text-[var(--text-secondary)]">
                            当前：{globalModelLabel}
                          </div>
                        </div>
                      </div>
                      {!isMainOverridden && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                      )}
                    </DropdownMenu.Item>

                    <DropdownMenu.Separator className="my-1.5 h-px bg-[var(--border-subtle)]" />

                    {groupedModels.length === 0 ? (
                      <DropdownMenu.Item
                        onSelect={() => openGlobalSettings('providers')}
                        className="flex cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2.5 text-xs text-[var(--accent)] outline-none hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]"
                      >
                        <Settings className="h-3.5 w-3.5 shrink-0" />
                        <span>暂无可用模型，前往全局设置添加</span>
                      </DropdownMenu.Item>
                    ) : (
                      groupedModels.map((group) => (
                        <DropdownMenu.Group key={group.providerId}>
                          <DropdownMenu.Label className="px-2.5 pb-1 pt-2 text-[10px] font-semibold tracking-wide text-[var(--text-secondary)] uppercase">
                            {group.providerLabel}
                          </DropdownMenu.Label>
                          {group.models.map((model) => {
                            const isSelectedOverride =
                              isMainOverridden &&
                              cardMainSlot?.model_id === model.id;
                            return (
                              <DropdownMenu.Item
                                key={model.id}
                                onSelect={() => {
                                  if (!isSelectedOverride) {
                                    switchModelMutation.mutate(model.id);
                                  }
                                }}
                                className="flex cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-xs outline-none transition-colors hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="truncate font-medium text-[var(--text-primary)]">
                                    {model.model_name}
                                  </div>
                                  <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-[var(--text-secondary)]">
                                    <span>
                                      {formatTokenCount(model.context_window)} 上下文
                                    </span>
                                    {model.supports_vision && (
                                      <span className="inline-flex items-center gap-0.5 rounded bg-[var(--bg-surface-subtle)] px-1 py-0.5">
                                        <Eye className="h-2.5 w-2.5" />
                                        视觉
                                      </span>
                                    )}
                                    {model.supports_reasoning && (
                                      <span className="rounded bg-[var(--bg-surface-subtle)] px-1 py-0.5">
                                        推理
                                      </span>
                                    )}
                                  </div>
                                </div>
                                {isSelectedOverride && (
                                  <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                                )}
                              </DropdownMenu.Item>
                            );
                          })}
                        </DropdownMenu.Group>
                      ))
                    )}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>

              {/* 发送 / 中断按钮 */}
              {isStreaming ? (
                <button
                  type="button"
                  onClick={() => void handleAbortClick()}
                  disabled={isAborting}
                  title="停止当前生成"
                  aria-label="停止生成"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--danger)] text-white transition-opacity hover:opacity-90 disabled:opacity-60 dark:text-[#131314]"
                >
                  {isAborting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Square className="h-3.5 w-3.5 fill-current" />
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSubmit()}
                  disabled={!canSubmit}
                  title="发送消息"
                  aria-label="发送消息"
                  className={cn(
                    'flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-all',
                    canSubmit
                      ? 'bg-[var(--accent)] text-white hover:opacity-92 dark:text-[#131314]'
                      : 'cursor-not-allowed bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]/55',
                  )}
                >
                  <ArrowUp className="h-4.5 w-4.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
