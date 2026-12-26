import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Image } from 'expo-image';
import * as ImagePicker from 'expo-image-picker';
import * as Haptics from 'expo-haptics';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowUp,
  Camera,
  ChevronDown,
  Cpu,
  Dices,
  Image as ImageIcon,
  Plus,
  RotateCcw,
  Sparkles,
  Square,
  X,
} from 'lucide-react-native';
import {
  getImageMcpStatus,
  getModelSlots,
  listModels,
  predictPlayerInput,
  probeImageMcpStatus,
  queryKeys,
  uploadMedia,
} from '@/api/endpoints';
import {
  GLOBAL_SCOPE_ID,
  type ImageGenConfig,
  type PlayerAssistConfig,
  type PlayerAssistLengthPreset,
  type UserContentBlock,
} from '@/api/types';
import { BottomSheetModal } from '@/components/ui';
import { toast } from '@/components/common';
import { useUIStore } from '@/stores';
import { useTheme } from '@/theme';
import { resolvePlayerAssistAction } from './composerHelpers';
import { getShortModelLabel } from './ModelQuickPickerSheet';

interface MobileAttachmentItem {
  localId: string;
  fileUri: string;
  fileName: string;
  mimeType: string;
  sizeBytes?: number;
  status: 'uploading' | 'ready' | 'error';
  progressPct: number;
  mediaId?: string;
  error?: string;
}

let mobileAttachmentSeq = 0;

export interface ComposerProps {
  cardId: string;
  cardName?: string;
  isStreaming: boolean;
  isBusy: boolean;
  /** 当前角色卡是否启用玩家输入预测（输入框骰子代笔按钮） */
  playerAssistEnabled?: boolean;
  /** 当前角色卡帮写师完整配置（用于展示默认篇幅档位） */
  playerAssistConfig?: PlayerAssistConfig;
  /** 当前角色卡自动插画生成配置 */
  imageGenConfig?: ImageGenConfig;
  /** 外部触发聚焦并同步草稿的版本号（如用户气泡回退并编辑） */
  focusTrigger?: number;
  onSubmit: (payload: {
    content: UserContentBlock[];
    forceDirector: boolean;
  }) => Promise<boolean> | boolean;
  onAbort: () => Promise<void> | void;
  onOpenModelPicker: () => void;
}

/**
 * 底部悬浮胶囊输入区（Composer）：
 * - 基于 KeyboardStickyView 紧贴软键盘，收起时适配安全区 insets.bottom + 8dp；
 * - 按 cardId 自动持久化并恢复输入草稿与单轮「推进剧情」开关，切卡不丢失未发内容；
 * - 未配置主模型时展示温和前置引导条，点击直达模型选择面板；
 * - 主胶囊栏：左侧 + 附件钮（相册选图 / 相机拍照，调 uploadMedia 实时展示进度）+ 最大高度 140dp 多行输入框 + 墨黑发送/红色停止中断圆钮。
 */
export function Composer({
  cardId,
  cardName,
  isStreaming,
  isBusy,
  playerAssistEnabled = false,
  playerAssistConfig,
  imageGenConfig,
  focusTrigger = 0,
  onSubmit,
  onAbort,
  onOpenModelPicker,
}: ComposerProps) {
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { colors, isDark, radii, spacing } = useTheme();
  const setCardDraft = useUIStore((s) => s.setCardDraft);
  const clearCardDraft = useUIStore((s) => s.clearCardDraft);

  const [text, setText] = useState(
    () => useUIStore.getState().draftsByCard[cardId]?.text ?? '',
  );
  const [isFocused, setIsFocused] = useState(false);
  const [forceDirector, setForceDirector] = useState(
    () => useUIStore.getState().draftsByCard[cardId]?.forceDirector ?? false,
  );
  const [attachments, setAttachments] = useState<MobileAttachmentItem[]>([]);
  const [attachSheetOpen, setAttachSheetOpen] = useState(false);
  const [isAborting, setIsAborting] = useState(false);
  const [isPredicting, setIsPredicting] = useState(false);
  const [lastPredictedText, setLastPredictedText] = useState<string | null>(
    null,
  );
  const [backupUserDraft, setBackupUserDraft] = useState<string | null>(null);
  const [assistLengthOverride, setAssistLengthOverride] =
    useState<PlayerAssistLengthPreset | null>(null);
  const [assistLengthSheetOpen, setAssistLengthSheetOpen] = useState(false);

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
      toast.error(err instanceof Error ? err.message : '探测生图服务失败');
    },
  });

  const inputRef = useRef<TextInput | null>(null);
  const predictAbortRef = useRef<AbortController | null>(null);
  const activeCardIdRef = useRef(cardId);
  activeCardIdRef.current = cardId;

  const cancelPredict = useCallback(() => {
    if (predictAbortRef.current) {
      predictAbortRef.current.abort();
      predictAbortRef.current = null;
    }
    setIsPredicting(false);
  }, []);

  // 组件卸载时中止尚未完成的预测请求
  useEffect(() => {
    return () => {
      if (predictAbortRef.current) {
        predictAbortRef.current.abort();
        predictAbortRef.current = null;
      }
    };
  }, []);

  // 切换角色卡时清理局部附件、中止预测状态并恢复目标卡已保留的草稿与单轮开关
  useEffect(() => {
    cancelPredict();
    const nextDraft = useUIStore.getState().draftsByCard[cardId];
    setText(nextDraft?.text ?? '');
    setForceDirector(nextDraft?.forceDirector ?? false);
    setAttachments([]);
    setLastPredictedText(null);
    setBackupUserDraft(null);
    setAssistLengthOverride(null);
  }, [cancelPredict, cardId]);

  // 外部回填草稿后自动同步文本并聚焦输入框（如回退并编辑）
  useEffect(() => {
    if (focusTrigger <= 0) {
      return;
    }
    const latestDraft = useUIStore.getState().draftsByCard[cardId];
    if (latestDraft) {
      setText(latestDraft.text);
      setForceDirector(latestDraft.forceDirector);
    }
    const timer = setTimeout(() => {
      inputRef.current?.focus();
    }, 80);
    return () => clearTimeout(timer);
  }, [cardId, focusTrigger]);

  const { data: models = [] } = useQuery({
    queryKey: queryKeys.models(),
    queryFn: () => listModels(),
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

  const cardMainSlot = useMemo(
    () => cardSlots.find((s) => s.slot_name === 'main') ?? null,
    [cardSlots],
  );
  const globalMainSlot = useMemo(
    () => globalSlots.find((s) => s.slot_name === 'main') ?? null,
    [globalSlots],
  );

  const isMainOverridden = Boolean(cardMainSlot?.model_id);
  const effectiveModelId =
    cardMainSlot?.model_id ?? globalMainSlot?.model_id ?? null;
  const effectiveModelLabel = useMemo(
    () => getShortModelLabel(effectiveModelId, models),
    [effectiveModelId, models],
  );

  const uploadSingleAsset = useCallback(
    async (item: MobileAttachmentItem, targetCardId: string) => {
      try {
        const uploaded = await uploadMedia(
          targetCardId,
          {
            fileUri: item.fileUri,
            fileName: item.fileName,
            mimeType: item.mimeType,
            sizeBytes: item.sizeBytes,
          },
          {
            onProgress: (sent, total) => {
              if (activeCardIdRef.current !== targetCardId) {
                return;
              }
              const pct =
                total > 0 ? Math.min(99, Math.round((sent / total) * 100)) : 0;
              setAttachments((prev) =>
                prev.map((att) =>
                  att.localId === item.localId
                    ? { ...att, progressPct: pct }
                    : att,
                ),
              );
            },
          },
        );

        if (activeCardIdRef.current !== targetCardId) {
          return;
        }
        setAttachments((prev) =>
          prev.map((att) =>
            att.localId === item.localId
              ? {
                  ...att,
                  status: 'ready',
                  progressPct: 100,
                  mediaId: uploaded.id,
                  mimeType: uploaded.mime_type || item.mimeType,
                  error: undefined,
                }
              : att,
          ),
        );
      } catch (err) {
        if (activeCardIdRef.current !== targetCardId) {
          return;
        }
        const msg = err instanceof Error ? err.message : '图片上传失败';
        setAttachments((prev) =>
          prev.map((att) =>
            att.localId === item.localId
              ? { ...att, status: 'error', error: msg }
              : att,
          ),
        );
        toast.error(msg);
      }
    },
    [],
  );

  const enqueuePickerAssets = useCallback(
    (assets: ImagePicker.ImagePickerAsset[]) => {
      if (assets.length === 0) {
        return;
      }
      const targetCardId = cardId;
      const nextItems: MobileAttachmentItem[] = assets.map((asset) => {
        mobileAttachmentSeq += 1;
        const ext = (asset.mimeType?.split('/')[1] || 'jpg').replace(
          'jpeg',
          'jpg',
        );
        return {
          localId: `att-${Date.now()}-${mobileAttachmentSeq}`,
          fileUri: asset.uri,
          fileName:
            asset.fileName || `photo-${mobileAttachmentSeq}.${ext}`,
          mimeType: asset.mimeType || 'image/jpeg',
          sizeBytes: asset.fileSize,
          status: 'uploading',
          progressPct: 0,
        };
      });

      setAttachments((prev) => [...prev, ...nextItems]);
      for (const item of nextItems) {
        void uploadSingleAsset(item, targetCardId);
      }
    },
    [cardId, uploadSingleAsset],
  );

  const handlePickFromLibrary = async () => {
    setAttachSheetOpen(false);
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        toast.warn('未授予相册访问权限，无法选择图片');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: 6,
        quality: 0.9,
      });
      if (!result.canceled && result.assets.length > 0) {
        enqueuePickerAssets(result.assets);
      }
    } catch {
      toast.error('打开系统相册失败');
    }
  };

  const handleTakePhoto = async () => {
    setAttachSheetOpen(false);
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        toast.warn('未授予相机权限，无法拍照上传');
        return;
      }
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        quality: 0.9,
      });
      if (!result.canceled && result.assets.length > 0) {
        enqueuePickerAssets(result.assets);
      }
    } catch {
      toast.error('启动系统相机失败');
    }
  };

  const handleRemoveAttachment = useCallback((localId: string) => {
    setAttachments((prev) => prev.filter((item) => item.localId !== localId));
  }, []);

  const handleRetryAttachment = useCallback(
    (item: MobileAttachmentItem) => {
      setAttachments((prev) =>
        prev.map((att) =>
          att.localId === item.localId
            ? { ...att, status: 'uploading', progressPct: 0, error: undefined }
            : att,
        ),
      );
      void uploadSingleAsset(item, cardId);
    },
    [cardId, uploadSingleAsset],
  );

  const hasUploading = attachments.some((a) => a.status === 'uploading');
  const readyAttachments = attachments.filter(
    (a) => a.status === 'ready' && Boolean(a.mediaId),
  );
  const canSubmit =
    !isStreaming &&
    !isBusy &&
    !hasUploading &&
    (text.trim().length > 0 || readyAttachments.length > 0);

  const handleSubmit = useCallback(async () => {
    if (isStreaming || isBusy) {
      return;
    }
    if (hasUploading) {
      toast.info('图片仍在上传中，请稍候再发送');
      return;
    }
    const trimmed = text.trim();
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
    if (trimmed) {
      blocks.push({ type: 'text', text: trimmed });
    }
    if (blocks.length === 0) {
      return;
    }

    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    cancelPredict();

    const submitCardId = cardId;
    const prevText = text;
    const prevForceDirector = forceDirector;
    const prevAttachments = attachments;

    setText('');
    setForceDirector(false);
    setAttachments([]);
    setLastPredictedText(null);
    setBackupUserDraft(null);
    clearCardDraft(submitCardId);

    const accepted = await onSubmit({
      content: blocks,
      forceDirector: prevForceDirector,
    });

    if (!accepted) {
      setCardDraft(submitCardId, {
        text: prevText,
        forceDirector: prevForceDirector,
      });
      if (activeCardIdRef.current === submitCardId) {
        setText(prevText);
        setForceDirector(prevForceDirector);
        setAttachments(prevAttachments);
      }
    }
  }, [
    attachments,
    cancelPredict,
    cardId,
    clearCardDraft,
    forceDirector,
    hasUploading,
    isBusy,
    isStreaming,
    onSubmit,
    readyAttachments,
    setCardDraft,
    text,
  ]);

  const handleAbort = useCallback(async () => {
    if (isAborting) {
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setIsAborting(true);
    try {
      await onAbort();
    } finally {
      setIsAborting(false);
    }
  }, [isAborting, onAbort]);

  const handleToggleForceDirector = () => {
    void Haptics.selectionAsync().catch(() => {});
    setForceDirector((prev) => {
      const next = !prev;
      setCardDraft(cardId, { forceDirector: next });
      return next;
    });
  };

  const assistAction = useMemo(
    () =>
      resolvePlayerAssistAction({
        currentText: text,
        lastPredictedText,
      }),
    [lastPredictedText, text],
  );

  const handlePredictInput = useCallback(async () => {
    if (isPredicting) {
      cancelPredict();
      return;
    }
    if (!playerAssistEnabled || isStreaming || isBusy) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    const targetCardId = cardId;
    const action = resolvePlayerAssistAction({
      currentText: text,
      lastPredictedText,
    });
    const prevManualDraft = action.shouldBackupDraft ? text : null;

    const controller = new AbortController();
    predictAbortRef.current = controller;
    setIsPredicting(true);
    try {
      const res = await predictPlayerInput(
        targetCardId,
        {
          draft_hint: action.draftHint,
          exclude_previous: action.excludePrevious,
          ...(assistLengthOverride ? { length_preset: assistLengthOverride } : {}),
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
        toast.warn('未生成有效回复建议，请重试');
        return;
      }
      if (prevManualDraft !== null) {
        setBackupUserDraft(prevManualDraft);
      }
      setLastPredictedText(nextSuggestion);
      setText(nextSuggestion);
      setCardDraft(targetCardId, { text: nextSuggestion });
      if (nextSuggestion.includes('\n') || nextSuggestion.length >= 24) {
        setIsMultilineInput(true);
      }
      void Haptics.selectionAsync().catch(() => {});
    } catch (err) {
      const isAbortedErr =
        controller.signal.aborted ||
        (err instanceof Error &&
          (err.name === 'AbortError' ||
            (err as { code?: string }).code === 'ABORTED'));
      if (!isAbortedErr && activeCardIdRef.current === targetCardId) {
        toast.error(
          err instanceof Error ? err.message : '生成玩家回复建议失败',
        );
      }
    } finally {
      if (predictAbortRef.current === controller) {
        predictAbortRef.current = null;
        setIsPredicting(false);
      }
    }
  }, [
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
  ]);

  const handleUndoPredictedDraft = useCallback(() => {
    if (backupUserDraft === null) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    const restored = backupUserDraft;
    setBackupUserDraft(null);
    setLastPredictedText(null);
    setText(restored);
    setCardDraft(cardId, { text: restored });
    if (!restored.includes('\n') && restored.length < 24) {
      setIsMultilineInput(false);
    }
  }, [backupUserDraft, cardId, setCardDraft]);

  const showMissingModelHint =
    isGlobalSlotsLoaded && isCardSlotsLoaded && !effectiveModelId;

  const composerOuterBg = colors.background;
  const capsuleSurfaceBg = colors.card;
  const [isMultilineInput, setIsMultilineInput] = useState(false);
  const [isKeyboardOpen, setIsKeyboardOpen] = useState(false);

  // 监听软键盘显隐以动态收敛底部安全区留白（由外层 KeyboardAvoidingView 整体推动列表与输入栏）
  useEffect(() => {
    const showSub = Keyboard.addListener('keyboardDidShow', () => {
      setIsKeyboardOpen(true);
    });
    const hideSub = Keyboard.addListener('keyboardDidHide', () => {
      setIsKeyboardOpen(false);
    });
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  return (
    <View>
      <View
        style={[
          styles.outer,
          {
            backgroundColor: composerOuterBg,
            borderTopColor: colors.border,
            paddingHorizontal: spacing.md,
            paddingTop: 8,
            paddingBottom: isKeyboardOpen ? 8 : Math.max(insets.bottom, 8) + 4,
          },
        ]}
      >
        {/* 0. 未配置主模型时的温和前置引导条 */}
        {showMissingModelHint ? (
          <Pressable
            onPress={onOpenModelPicker}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              paddingHorizontal: 12,
              paddingVertical: 7,
              marginBottom: 6,
              borderRadius: radii.md,
              borderWidth: StyleSheet.hairlineWidth * 2,
              borderColor: colors.directorWarn,
              backgroundColor: colors.warnSoft,
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
              <AlertCircle size={13} color={colors.directorWarn} />
              <Text
                numberOfLines={1}
                style={{ fontSize: 11.5, fontWeight: '600', color: colors.directorWarn, flex: 1 }}
              >
                尚未配置主对话模型（main 槽位）
              </Text>
            </View>
            <Text style={{ fontSize: 11.5, fontWeight: '700', color: colors.accent }}>
              去配置 ›
            </Text>
          </Pressable>
        ) : null}

        {/* 1. 顶部单手紧凑控制条：推进剧情单轮开关 + 可选骰子帮写钮 + main 模型快切胶囊 */}
        <View style={styles.controlsBar}>
          <View style={styles.controlsLeft}>
            <Pressable
              testID="chat-force-director-btn"
              accessibilityRole="switch"
              accessibilityState={{ checked: forceDirector }}
              accessibilityLabel="本轮推进剧情"
              disabled={isStreaming}
              hitSlop={{ top: 7, bottom: 7, left: 4, right: 4 }}
              onPress={handleToggleForceDirector}
              style={({ pressed }) => [
                styles.controlPill,
                {
                  backgroundColor: forceDirector
                    ? colors.accentSoft
                    : pressed
                      ? colors.surfaceActive
                      : capsuleSurfaceBg,
                  borderColor: forceDirector ? colors.accent : colors.border,
                  borderRadius: radii.pill,
                  opacity: isStreaming ? 0.5 : 1,
                },
              ]}
            >
              <Sparkles
                size={13}
                color={forceDirector ? colors.accent : colors.foregroundMuted}
              />
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '600',
                  color: forceDirector ? colors.accent : colors.foregroundMuted,
                }}
              >
                推进剧情
              </Text>
            </Pressable>

            {playerAssistEnabled ? (
              <>
                <Pressable
                  testID="chat-predict-input-btn"
                  accessibilityRole="button"
                  accessibilityLabel={
                    isPredicting
                      ? '取消生成玩家回复建议'
                      : `玩家视角${assistAction.label}（长按切换篇幅）`
                  }
                  disabled={!isPredicting && (isStreaming || isBusy)}
                  hitSlop={{ top: 7, bottom: 7, left: 4, right: 4 }}
                  onPress={() => void handlePredictInput()}
                  onLongPress={() => {
                    if (!isPredicting) {
                      void Haptics.selectionAsync().catch(() => {});
                      setAssistLengthSheetOpen(true);
                    }
                  }}
                  style={({ pressed }) => [
                    styles.controlPill,
                    {
                      backgroundColor:
                        isPredicting || assistLengthOverride
                          ? colors.accentSoft
                          : pressed
                            ? colors.surfaceActive
                            : capsuleSurfaceBg,
                      borderColor:
                        isPredicting || assistLengthOverride
                          ? colors.accent
                          : colors.border,
                      borderRadius: radii.pill,
                      opacity: !isPredicting && (isStreaming || isBusy) ? 0.5 : 1,
                    },
                  ]}
                >
                  {isPredicting ? (
                    <ActivityIndicator size={12} color={colors.accent} />
                  ) : (
                    <Dices size={13} color={colors.accent} />
                  )}
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color:
                        isPredicting || assistLengthOverride
                          ? colors.accent
                          : colors.foregroundMuted,
                    }}
                  >
                    {isPredicting
                      ? '取消'
                      : `${assistAction.label}·${
                          (assistLengthOverride ??
                            playerAssistConfig?.length_preset ??
                            'medium') === 'short'
                            ? '短'
                            : (assistLengthOverride ??
                                  playerAssistConfig?.length_preset ??
                                  'medium') === 'long'
                              ? '长'
                              : (assistLengthOverride ??
                                    playerAssistConfig?.length_preset ??
                                    'medium') === 'custom'
                                ? '自'
                                : '中'
                        }`}
                  </Text>
                </Pressable>

                {backupUserDraft !== null && !isPredicting ? (
                  <Pressable
                    testID="chat-predict-undo-btn"
                    accessibilityRole="button"
                    accessibilityLabel="恢复原草稿"
                    hitSlop={{ top: 7, bottom: 7, left: 4, right: 4 }}
                    onPress={handleUndoPredictedDraft}
                    style={({ pressed }) => [
                      styles.undoAssistBtn,
                      {
                        backgroundColor: pressed
                          ? colors.surfaceActive
                          : capsuleSurfaceBg,
                        borderColor: colors.border,
                        borderRadius: radii.pill,
                      },
                    ]}
                  >
                    <RotateCcw size={12.5} color={colors.foregroundMuted} />
                  </Pressable>
                ) : null}
              </>
            ) : null}
            {isEveryTurnImageGen && imageMcpStatus ? (
              <Pressable
                testID="chat-image-mcp-status-pill"
                accessibilityRole="button"
                accessibilityLabel="每轮自动生图服务状态"
                disabled={probeImageMcpMutation.isPending}
                onPress={() => {
                  if (imageMcpStatus.state === 'standby') {
                    probeImageMcpMutation.mutate();
                  }
                }}
                style={[
                  styles.controlPill,
                  {
                    backgroundColor:
                      imageMcpStatus.state === 'online'
                        ? colors.accentSoft
                        : capsuleSurfaceBg,
                    borderColor:
                      imageMcpStatus.state === 'online'
                        ? colors.accent
                        : colors.border,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <ImageIcon
                  size={12}
                  color={
                    imageMcpStatus.state === 'online'
                      ? colors.accent
                      : colors.foregroundMuted
                  }
                />
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: '600',
                    color:
                      imageMcpStatus.state === 'online'
                        ? colors.accent
                        : colors.foregroundMuted,
                  }}
                >
                  {imageMcpStatus.state === 'online' ? '配图' : '图离线'}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <Pressable
            testID="chat-model-picker-btn"
            accessibilityRole="button"
            accessibilityLabel="快捷切换当前角色主模型"
            hitSlop={{ top: 7, bottom: 7, left: 4, right: 4 }}
            onPress={onOpenModelPicker}
            style={({ pressed }) => [
              styles.controlPill,
              styles.modelPill,
              {
                backgroundColor: pressed ? colors.surfaceActive : capsuleSurfaceBg,
                borderColor: isMainOverridden ? colors.accent : colors.border,
                borderRadius: radii.pill,
              },
            ]}
          >
            <Cpu size={13} color={colors.accent} />
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                fontSize: 12,
                fontWeight: '500',
                color: isMainOverridden
                  ? colors.foreground
                  : colors.foregroundMuted,
              }}
            >
              {effectiveModelLabel}
            </Text>
            {isMainOverridden ? (
              <View
                style={[
                  styles.overrideDot,
                  { backgroundColor: colors.accent },
                ]}
              />
            ) : null}
            <ChevronDown size={13} color={colors.foregroundMuted} />
          </Pressable>
        </View>

        {/* 2. 已选图片附件横滑预览区 */}
        {attachments.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.attachmentRow}
          >
            {attachments.map((att) => (
              <View
                key={att.localId}
                style={[
                  styles.attachmentThumbWrap,
                  {
                    borderColor:
                      att.status === 'error' ? colors.danger : colors.border,
                    borderRadius: radii.card,
                    backgroundColor: colors.sidebar,
                  },
                ]}
              >
                <Image
                  source={{ uri: att.fileUri }}
                  contentFit="cover"
                  style={[
                    styles.attachmentThumb,
                    att.status !== 'ready' && { opacity: 0.6 },
                  ]}
                />

                {att.status === 'uploading' ? (
                  <View style={styles.uploadOverlay}>
                    <ActivityIndicator size="small" color="#FFFFFF" />
                    {att.progressPct > 0 ? (
                      <Text style={styles.progressText}>
                        {att.progressPct}%
                      </Text>
                    ) : null}
                  </View>
                ) : null}

                {att.status === 'error' ? (
                  <Pressable
                    onPress={() => handleRetryAttachment(att)}
                    style={styles.uploadOverlay}
                  >
                    <AlertCircle size={15} color="#FCA5A5" />
                    <Text style={styles.progressText}>重试</Text>
                  </Pressable>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="移除附件图片"
                  onPress={() => handleRemoveAttachment(att.localId)}
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  style={styles.removeAttachBtn}
                >
                  <X size={11} color="#FFFFFF" />
                </Pressable>
              </View>
            ))}
          </ScrollView>
        ) : null}

        {/* 3. 主悬浮输入胶囊栏 */}
        <View
          style={[
            styles.inputCapsule,
            {
              backgroundColor: capsuleSurfaceBg,
              borderColor: isFocused ? colors.accent : colors.border,
              borderRadius: isMultilineInput
                ? radii.composerExpanded
                : radii.pill,
            },
          ]}
        >
          {/* 左侧 + 附件按钮 */}
          <Pressable
            testID="chat-attach-btn"
            accessibilityRole="button"
            accessibilityLabel="添加图片附件"
            disabled={isStreaming}
            hitSlop={{ top: 3, bottom: 3, left: 3, right: 3 }}
            onPress={() => setAttachSheetOpen(true)}
            style={({ pressed }) => [
              styles.sideCircleBtn,
              {
                backgroundColor: pressed ? colors.surfaceActive : colors.sidebar,
                opacity: isStreaming ? 0.4 : 1,
              },
            ]}
          >
            <Plus size={19} color={colors.foregroundMuted} />
          </Pressable>

          {/* 自适应多行输入框（最大高度 140dp） */}
          <TextInput
            ref={inputRef}
            testID="chat-composer-input"
            accessibilityLabel="对话消息输入框"
            value={text}
            onChangeText={(next) => {
              if (isPredicting) {
                cancelPredict();
              }
              setText(next);
              setCardDraft(cardId, { text: next });
              if (
                lastPredictedText !== null &&
                next.trim() !== lastPredictedText.trim()
              ) {
                setLastPredictedText(null);
                setBackupUserDraft(null);
              }
              if (!next.includes('\n') && next.length < 24) {
                setIsMultilineInput(false);
              }
            }}
            onContentSizeChange={(e) => {
              const h = e.nativeEvent.contentSize?.height ?? 38;
              setIsMultilineInput(h > 46);
            }}
            onFocus={() => setIsFocused(true)}
            onBlur={() => setIsFocused(false)}
            multiline
            placeholder={cardName ? `向 ${cardName} 发送消息...` : '输入消息...'}
            placeholderTextColor={colors.foregroundExtraMuted}
            selectionColor={colors.accent}
            textAlignVertical="center"
            style={[
              styles.textInput,
              { color: colors.foreground },
            ]}
          />

          {/* 右侧发送 / 红色停止中断按钮 */}
          {isStreaming ? (
            <Pressable
              testID="chat-abort-btn"
              accessibilityRole="button"
              accessibilityLabel="停止生成"
              disabled={isAborting}
              hitSlop={{ top: 3, bottom: 3, left: 3, right: 3 }}
              onPress={() => void handleAbort()}
              style={({ pressed }) => [
                styles.sendCircleBtn,
                {
                  backgroundColor: colors.danger,
                  opacity: isAborting || pressed ? 0.78 : 1,
                },
              ]}
            >
              {isAborting ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <Square size={14} color="#FFFFFF" fill="#FFFFFF" />
              )}
            </Pressable>
          ) : (
            <Pressable
              testID="chat-send-btn"
              accessibilityRole="button"
              accessibilityLabel="发送消息"
              disabled={!canSubmit}
              hitSlop={{ top: 3, bottom: 3, left: 3, right: 3 }}
              onPress={() => void handleSubmit()}
              style={({ pressed }) => [
                styles.sendCircleBtn,
                {
                  backgroundColor: canSubmit ? colors.primary : colors.surfaceActive,
                  opacity: pressed && canSubmit ? 0.8 : 1,
                },
              ]}
            >
              <ArrowUp
                size={18}
                color={canSubmit ? colors.primaryFg : colors.foregroundExtraMuted}
              />
            </Pressable>
          )}
        </View>
      </View>

      {/* 帮写师本次篇幅快捷切换抽屉（长按帮写胶囊唤起） */}
      <BottomSheetModal
        testID="chat-assist-length-sheet"
        visible={assistLengthSheetOpen}
        onClose={() => setAssistLengthSheetOpen(false)}
        title="帮写师本次生成篇幅"
        subtitle="切换后将用于接下来的帮写 / 扩写，不改动单卡默认设置"
      >
        <View style={{ gap: 8 }}>
          {(
            [
              [null, '跟随单卡默认', '按角色卡设置中的默认档位生成'],
              ['short', '简短轻快', '约 50 ~ 120 字，节奏明快'],
              ['medium', '适中丰满', '约 120 ~ 260 字，兼顾动作神态与对白'],
              ['long', '详细长段', '约 260 ~ 500 字，细腻铺陈多段细节'],
            ] as ReadonlyArray<
              [PlayerAssistLengthPreset | null, string, string]
            >
          ).map(([presetVal, title, desc]) => {
            const active = assistLengthOverride === presetVal;
            return (
              <Pressable
                key={String(presetVal)}
                onPress={() => {
                  setAssistLengthOverride(presetVal);
                  setAssistLengthSheetOpen(false);
                  void Haptics.selectionAsync().catch(() => {});
                }}
                style={({ pressed }) => [
                  styles.attachOption,
                  {
                    backgroundColor: active
                      ? colors.accentSoft
                      : pressed
                        ? colors.surfaceActive
                        : colors.card,
                    borderColor: active ? colors.accent : colors.border,
                    borderRadius: radii.card,
                  },
                ]}
              >
                <View style={{ flex: 1 }}>
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: '600',
                      color: active ? colors.accent : colors.foreground,
                    }}
                  >
                    {title}
                  </Text>
                  <Text
                    style={{
                      fontSize: 12,
                      color: colors.foregroundMuted,
                      marginTop: 2,
                    }}
                  >
                    {desc}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      </BottomSheetModal>

      {/* 图片来源选择抽屉（相册 / 拍照） */}
      <BottomSheetModal
        testID="chat-attach-sheet"
        visible={attachSheetOpen}
        onClose={() => setAttachSheetOpen(false)}
        title="添加图片附件"
        subtitle="图片将自动通过当前传输通道上传并附带到本轮消息"
      >
        <View style={{ gap: 10 }}>
          <Pressable
            testID="chat-attach-library-btn"
            onPress={() => void handlePickFromLibrary()}
            style={({ pressed }) => [
              styles.attachOption,
              {
                backgroundColor: pressed ? colors.surfaceActive : colors.card,
                borderColor: colors.border,
                borderRadius: radii.card,
              },
            ]}
          >
            <ImageIcon size={18} color={colors.accent} />
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 14.5,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                从系统相册选择
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: colors.foregroundMuted,
                  marginTop: 2,
                }}
              >
                支持多选最多 6 张图片
              </Text>
            </View>
          </Pressable>

          <Pressable
            testID="chat-attach-camera-btn"
            onPress={() => void handleTakePhoto()}
            style={({ pressed }) => [
              styles.attachOption,
              {
                backgroundColor: pressed ? colors.surfaceActive : colors.card,
                borderColor: colors.border,
                borderRadius: radii.card,
              },
            ]}
          >
            <Camera size={18} color={colors.accent} />
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 14.5,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                拍摄照片上传
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: colors.foregroundMuted,
                  marginTop: 2,
                }}
              >
                调用系统相机即拍即发
              </Text>
            </View>
          </Pressable>
        </View>
      </BottomSheetModal>
    </View>
  );
}

const styles = StyleSheet.create({
  outer: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    gap: 8,
  },
  controlsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  controlsLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  controlPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    minHeight: 30,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  undoAssistBtn: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  modelPill: {
    flexShrink: 1,
    minWidth: 72,
    maxWidth: '48%',
  },
  overrideDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  attachmentRow: {
    flexDirection: 'row',
    gap: 8,
    paddingVertical: 2,
  },
  attachmentThumbWrap: {
    width: 64,
    height: 64,
    borderWidth: StyleSheet.hairlineWidth * 2,
    overflow: 'hidden',
    position: 'relative',
  },
  attachmentThumb: {
    width: '100%',
    height: '100%',
  },
  uploadOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  progressText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontWeight: '600',
  },
  removeAttachBtn: {
    position: 'absolute',
    top: 3,
    right: 3,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: 'rgba(9, 9, 11, 0.72)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputCapsule: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    paddingHorizontal: 7,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  sideCircleBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textInput: {
    flex: 1,
    minHeight: 40,
    maxHeight: 140,
    fontSize: 15,
    lineHeight: 22,
    paddingVertical: 8,
    paddingHorizontal: 2,
  },
  sendCircleBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  attachOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 13,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
});
