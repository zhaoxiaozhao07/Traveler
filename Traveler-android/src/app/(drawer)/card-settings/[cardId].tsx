/**
 * 单卡设置全屏页（src/app/(drawer)/card-settings/[cardId].tsx）。
 * 顶部横滑 5 个胶囊页签，100% 对齐 Traveler-web/src/components/settings/CardSettingsDrawer.tsx：
 * 1. 模型覆写（6 个单卡槽位继承与覆写）
 * 2. 状态追踪（state_config.enabled 开关 + getCardState Schema 字段与分组概览）
 * 3. 导演触发（fixed/random 切换、min_turns/max_turns、关键词胶囊、安全正则校验、retain_director_notes）
 * 4. 主动心跳（总开关、随机空闲分钟区间、勿扰 HH:MM 校验、max_unread、allow_image）
 * 5. 做梦与压缩（单卡开关、时间覆写、压缩比例与 Token 上限覆写、立即做梦与立即压缩即时运维）
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as FileSystem from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import * as ImagePicker from 'expo-image-picker';
import {
  Activity,
  AlertTriangle,
  Archive,
  ArrowLeft,
  CheckCircle2,
  Cpu,
  EyeOff,
  Film,
  HeartPulse,
  ImagePlus,
  Layers,
  Minus,
  MoonStar,
  PanelRightOpen,
  Pin,
  Play,
  Plus,
  Save,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from 'lucide-react-native';
import {
  deleteCard,
  downloadCardBackupToFile,
  getAgentPinnedPrompts,
  getCard,
  getCardState,
  getImageMcpStatus,
  getRuntimeSettings,
  patchCardConfig,
  probeImageMcpStatus,
  queryKeys,
  triggerCompact,
  triggerDream,
  uploadMedia,
} from '@/api/endpoints';
import type {
  CardRecord,
  CompactTriggerResponse,
  DreamRunResponse,
  ImageGenConfig,
  ImageGenMode,
  NarrativeMode,
  PacingStyle,
  PlayerAssistConfig,
  PlayerAssistLengthPreset,
  ReferenceImageSource,
} from '@/api/types';
import {
  AuthImage,
  ConfirmDialog,
  LoadingSpinner,
  toast,
} from '@/components/common';
import { CardStylePresetPanel, ModelSlotSelector } from '@/components/settings';
import {
  BottomSheetModal,
  EmptyState,
  FormField,
  PillBadge,
  PrimaryButton,
  SliderField,
  SurfaceCard,
  SwitchRow,
  TimeWheelPicker,
} from '@/components/ui';
import {
  cronToTime,
  formatTokenCount,
  isValidHHMM,
  timeToCron,
} from '@/lib/utils';
import { saveDownloadedFileToUserStorage } from '@/lib/fileSave';
import { cleanupDeletedCardState } from '@/lib/cardCleanup';
import { useUIStore, type CardSettingsTab } from '@/stores/useUIStore';
import { useTheme } from '@/theme';

// =============================================================================
// 常量与校验工具
// =============================================================================

const CARD_TABS: ReadonlyArray<{
  id: CardSettingsTab;
  label: string;
  testID: string;
  icon: typeof Cpu;
}> = [
  { id: 'slots', label: '模型覆写', testID: 'card-settings-tab-slots', icon: Cpu },
  {
    id: 'state',
    label: '叙事与状态',
    testID: 'card-settings-tab-state',
    icon: Activity,
  },
  {
    id: 'trigger',
    label: '导演触发',
    testID: 'card-settings-tab-trigger',
    icon: Film,
  },
  {
    id: 'heartbeat',
    label: '主动心跳',
    testID: 'card-settings-tab-heartbeat',
    icon: HeartPulse,
  },
  {
    id: 'dream',
    label: '做梦与压缩',
    testID: 'card-settings-tab-dream',
    icon: MoonStar,
  },
];

const DAILY_CRON_RE = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;
const CRON_FIELD_SPECS = [
  { name: '分钟', min: 0, max: 59 },
  { name: '小时', min: 0, max: 23 },
  { name: '日期', min: 1, max: 31 },
  { name: '月份', min: 1, max: 12 },
  { name: '星期', min: 0, max: 7 },
] as const;

function isStandardDailyCron(expr: string): boolean {
  const m = DAILY_CRON_RE.exec(expr.trim());
  if (!m) {
    return false;
  }
  const min = Number.parseInt(m[1], 10);
  const hour = Number.parseInt(m[2], 10);
  return min >= 0 && min <= 59 && hour >= 0 && hour <= 23;
}

function validateFivePartCron(expr: string): string | null {
  const trimmed = expr.trim();
  if (!trimmed) {
    return '请输入 5 段标准 Cron 表达式';
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    return 'Cron 表达式必须由空格分隔为 5 段（分 时 日 月 周）';
  }
  for (let i = 0; i < 5; i += 1) {
    const field = parts[i];
    const spec = CRON_FIELD_SPECS[i];
    for (const item of field.split(',')) {
      if (!item) {
        return `${spec.name}字段存在空项`;
      }
      const stepParts = item.split('/');
      if (stepParts.length > 2) {
        return `${spec.name}字段「${item}」步长语法不合法`;
      }
      const [base, stepRaw] = stepParts;
      if (!base) {
        return `${spec.name}字段「${item}」缺少基准表达式`;
      }
      if (stepRaw !== undefined) {
        if (!/^\d+$/.test(stepRaw)) {
          return `${spec.name}字段步长必须为正整数`;
        }
        const step = Number.parseInt(stepRaw, 10);
        if (step < 1 || step > spec.max - spec.min + 1) {
          return `${spec.name}字段步长超出允许范围`;
        }
      }
      if (base === '*') {
        continue;
      }
      const rangeMatch = /^(\d+)-(\d+)$/.exec(base);
      if (rangeMatch) {
        const start = Number.parseInt(rangeMatch[1], 10);
        const end = Number.parseInt(rangeMatch[2], 10);
        if (
          start < spec.min ||
          start > spec.max ||
          end < spec.min ||
          end > spec.max ||
          start > end
        ) {
          return `${spec.name}字段范围「${base}」不合法`;
        }
        continue;
      }
      if (/^\d+$/.test(base)) {
        const val = Number.parseInt(base, 10);
        if (val < spec.min || val > spec.max) {
          return `${spec.name}字段值「${base}」超出允许范围（${spec.min} ~ ${spec.max}）`;
        }
        continue;
      }
      return `${spec.name}字段「${item}」语法不合法`;
    }
  }
  return null;
}

function parseStrictInt(
  raw: string,
  label: string,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: `请输入${label}` };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, message: `${label}必须为有效整数` };
  }
  const num = Number.parseInt(trimmed, 10);
  if (Number.isNaN(num) || num < min || num > max) {
    return { ok: false, message: `${label}必须在 ${min} 到 ${max} 之间` };
  }
  return { ok: true, value: num };
}

function validateRegexPattern(pattern: string): string | null {
  try {
    new RegExp(pattern);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : '正则表达式语法不合法';
  }
}

function parseHHMM(hhmm: string): { hour: number; minute: number } {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) {
    return { hour: 2, minute: 0 };
  }
  return {
    hour: Number.parseInt(match[1], 10),
    minute: Number.parseInt(match[2], 10),
  };
}

function formatHHMM(hour: number, minute: number): string {
  const h = ((hour % 24) + 24) % 24;
  const m = ((minute % 60) + 60) % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// =============================================================================
// 页签 2：状态追踪（StateAgent）
// =============================================================================

function StateTrackingSection({
  card,
  onJumpSlots,
  onOpenWorkspace,
  onDirtyChange,
}: {
  card: CardRecord;
  onJumpSlots: () => void;
  onOpenWorkspace: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);

  const serverEnabled = card.state_config?.enabled ?? true;
  const [enabled, setEnabled] = useState(serverEnabled);
  const serverPinnedEnabled = card.use_pinned_system_prompts ?? true;
  const [pinnedEnabled, setPinnedEnabled] = useState(serverPinnedEnabled);
  const serverPlayerAssistEnabled = card.player_assist_config?.enabled ?? false;
  const serverRecentTurnsWindow =
    card.player_assist_config?.recent_turns_window ?? 6;
  const serverLengthPreset: PlayerAssistLengthPreset =
    card.player_assist_config?.length_preset ?? 'medium';
  const serverMinChars = card.player_assist_config?.min_chars ?? 120;
  const serverMaxChars = card.player_assist_config?.max_chars ?? 260;
  const serverStyleHint = card.player_assist_config?.style_hint ?? '';
  const serverFollowLength =
    card.player_assist_config?.follow_player_length ?? false;
  const [playerAssistEnabled, setPlayerAssistEnabled] = useState(
    serverPlayerAssistEnabled,
  );
  const [recentTurnsWindow, setRecentTurnsWindow] = useState(
    serverRecentTurnsWindow,
  );
  const [lengthPreset, setLengthPreset] =
    useState<PlayerAssistLengthPreset>(serverLengthPreset);
  const [minCharsInput, setMinCharsInput] = useState(String(serverMinChars));
  const [maxCharsInput, setMaxCharsInput] = useState(String(serverMaxChars));
  const [assistStyleHintInput, setAssistStyleHintInput] =
    useState(serverStyleHint);
  const [followPlayerLength, setFollowPlayerLength] =
    useState(serverFollowLength);

  // 单卡生图 MCP 配置
  const serverImgMode: ImageGenMode = card.image_gen_config?.mode ?? 'auto';
  const serverImgStyle = card.image_gen_config?.style_prompt ?? '';
  const serverImgPreferredTool = card.image_gen_config?.preferred_tool ?? '';
  const serverImgCooldown = card.image_gen_config?.cooldown_turns ?? null;
  const serverImgFallback = card.image_gen_config?.enforce_fallback ?? true;
  const serverImgRefSource: ReferenceImageSource =
    card.image_gen_config?.reference_image_source ?? 'none';
  const serverImgRefMediaId =
    card.image_gen_config?.reference_media_id ?? null;
  const serverImgRefUrl = card.image_gen_config?.reference_image_url ?? '';
  const serverImgRefParam = card.image_gen_config?.reference_image_param ?? '';
  const serverImgRefStrength =
    card.image_gen_config?.reference_strength ?? null;

  const [imgMode, setImgMode] = useState<ImageGenMode>(serverImgMode);
  const [imgStyleInput, setImgStyleInput] = useState(serverImgStyle);
  const [imgPreferredTool, setImgPreferredTool] = useState(
    serverImgPreferredTool,
  );
  const [imgCooldown, setImgCooldown] = useState<number | null>(
    serverImgCooldown,
  );
  const [imgFallback, setImgFallback] = useState(serverImgFallback);
  const [imgRefSource, setImgRefSource] =
    useState<ReferenceImageSource>(serverImgRefSource);
  const [imgRefUrlInput, setImgRefUrlInput] = useState(serverImgRefUrl);
  const [imgRefParam, setImgRefParam] = useState(serverImgRefParam);
  const [imgRefStrengthInput, setImgRefStrengthInput] = useState(
    serverImgRefStrength !== null && serverImgRefStrength !== undefined
      ? String(serverImgRefStrength)
      : '',
  );
  const [refImgUploading, setRefImgUploading] = useState(false);
  const [refUrlPreviewBroken, setRefUrlPreviewBroken] = useState(false);

  useEffect(() => {
    setEnabled(serverEnabled);
  }, [card.id, serverEnabled]);

  useEffect(() => {
    setPinnedEnabled(serverPinnedEnabled);
  }, [card.id, serverPinnedEnabled]);

  useEffect(() => {
    setPlayerAssistEnabled(serverPlayerAssistEnabled);
    setRecentTurnsWindow(serverRecentTurnsWindow);
    setLengthPreset(serverLengthPreset);
    setMinCharsInput(String(serverMinChars));
    setMaxCharsInput(String(serverMaxChars));
    setAssistStyleHintInput(serverStyleHint);
    setFollowPlayerLength(serverFollowLength);
  }, [
    card.id,
    serverFollowLength,
    serverLengthPreset,
    serverMaxChars,
    serverMinChars,
    serverPlayerAssistEnabled,
    serverRecentTurnsWindow,
    serverStyleHint,
  ]);

  useEffect(() => {
    setImgMode(serverImgMode);
    setImgStyleInput(serverImgStyle);
    setImgPreferredTool(serverImgPreferredTool);
    setImgCooldown(serverImgCooldown);
    setImgFallback(serverImgFallback);
    setImgRefSource(serverImgRefSource);
    setImgRefUrlInput(serverImgRefUrl);
    setImgRefParam(serverImgRefParam);
    setImgRefStrengthInput(
      serverImgRefStrength !== null && serverImgRefStrength !== undefined
        ? String(serverImgRefStrength)
        : '',
    );
    setRefUrlPreviewBroken(false);
  }, [
    card.id,
    serverImgCooldown,
    serverImgFallback,
    serverImgMode,
    serverImgPreferredTool,
    serverImgRefParam,
    serverImgRefSource,
    serverImgRefStrength,
    serverImgRefUrl,
    serverImgStyle,
  ]);

  const { data: imageMcpStatus } = useQuery({
    queryKey: queryKeys.mcpImageStatus,
    queryFn: getImageMcpStatus,
    staleTime: 15_000,
  });

  const probeImageMcpMutation = useMutation({
    mutationFn: probeImageMcpStatus,
    onSuccess: (status) => {
      queryClient.setQueryData(queryKeys.mcpImageStatus, status);
      void queryClient.invalidateQueries({ queryKey: queryKeys.mcpServers });
      if (status.state === 'online') {
        toast.success('生图 MCP 已恢复在线');
      } else {
        toast.info('生图 MCP 仍未上线，启动后会自动恢复');
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '探测生图 MCP 失败');
    },
  });

  useEffect(() => {
    onDirtyChange(false);
  }, [onDirtyChange]);

  const { data: stateData, isLoading } = useQuery({
    queryKey: queryKeys.cardState(card.id, directorDebugMode),
    queryFn: () => getCardState(card.id, directorDebugMode),
    staleTime: 10_000,
  });

  const { data: globalPinnedPromptsData } = useQuery({
    queryKey: queryKeys.agentPrompts,
    queryFn: getAgentPinnedPrompts,
    staleTime: 30_000,
  });

  const configuredGlobalPinnedCount = useMemo(() => {
    const prompts = globalPinnedPromptsData?.prompts;
    if (!prompts) {
      return null;
    }
    const cardSlots = ['main', 'back', 'heartbeat', 'state', 'player', 'memory', 'compact'] as const;
    return cardSlots.filter((slot) => (prompts[slot] ?? '').trim().length > 0).length;
  }, [globalPinnedPromptsData]);

  const toggleMutation = useMutation({
    mutationFn: (nextEnabled: boolean) =>
      patchCardConfig(card.id, { state_config: { enabled: nextEnabled } }),
    onMutate: (nextEnabled) => {
      setEnabled(nextEnabled);
    },
    onSuccess: (updated, nextEnabled) => {
      queryClient.setQueryData(queryKeys.card(card.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.cardStatePrefix(card.id),
      });
      toast.success(
        nextEnabled
          ? '已开启状态追踪（StateAgent），下一轮对话后生效'
          : '已关闭状态追踪（StateAgent）',
      );
    },
    onError: (err) => {
      setEnabled(serverEnabled);
      toast.error(err instanceof Error ? err.message : '更新状态追踪开关失败');
    },
  });

  const togglePinnedPromptsMutation = useMutation({
    mutationFn: (nextEnabled: boolean) =>
      patchCardConfig(card.id, { use_pinned_system_prompts: nextEnabled }),
    onMutate: (nextEnabled) => {
      setPinnedEnabled(nextEnabled);
    },
    onSuccess: (updated, nextEnabled) => {
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) => (item.id === updated.id ? updated : item)),
      );
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(
        nextEnabled
          ? '已开启全局置顶系统提示词'
          : '已关闭全局置顶系统提示词，本卡仅使用角色卡自身提示词',
      );
    },
    onError: (err) => {
      setPinnedEnabled(serverPinnedEnabled);
      toast.error(
        err instanceof Error ? err.message : '更新全局置顶系统提示词开关失败',
      );
    },
  });

  const playerAssistMutation = useMutation({
    mutationFn: (patch: Partial<PlayerAssistConfig>) =>
      patchCardConfig(card.id, { player_assist_config: patch }),
    onMutate: (patch) => {
      if (patch.enabled !== undefined) {
        setPlayerAssistEnabled(patch.enabled);
      }
      if (patch.recent_turns_window !== undefined) {
        setRecentTurnsWindow(patch.recent_turns_window);
      }
      if (patch.length_preset !== undefined) {
        setLengthPreset(patch.length_preset);
      }
      if (patch.follow_player_length !== undefined) {
        setFollowPlayerLength(patch.follow_player_length);
      }
    },
    onSuccess: (updated, patch) => {
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) => (item.id === updated.id ? updated : item)),
      );
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      if (patch.enabled !== undefined) {
        toast.success(
          patch.enabled
            ? '已启用玩家输入预测（输入框将显示骰子帮写按钮）'
            : '已关闭玩家输入预测',
        );
      } else if (patch.recent_turns_window !== undefined) {
        toast.success(
          `已将玩家代笔近期完整对话窗口调整为最近 ${patch.recent_turns_window} 轮`,
        );
      } else if (patch.length_preset !== undefined) {
        toast.success('已更新帮写师默认篇幅档位');
      } else if (patch.min_chars !== undefined || patch.max_chars !== undefined) {
        toast.success('已保存帮写师自定义字数区间');
      } else if (patch.style_hint !== undefined) {
        toast.success('已保存帮写师专属风格要求');
      } else if (patch.follow_player_length !== undefined) {
        toast.success(
          patch.follow_player_length
            ? '已开启兼顾玩家历史字数密度'
            : '已关闭历史短篇幅模仿，将严格按目标档位生成',
        );
      }
    },
    onError: (err) => {
      setPlayerAssistEnabled(serverPlayerAssistEnabled);
      setRecentTurnsWindow(serverRecentTurnsWindow);
      setLengthPreset(serverLengthPreset);
      setFollowPlayerLength(serverFollowLength);
      toast.error(
        err instanceof Error ? err.message : '更新玩家输入预测配置失败',
      );
    },
  });

  const imageGenMutation = useMutation({
    mutationFn: (patch: Partial<ImageGenConfig>) =>
      patchCardConfig(card.id, { image_gen_config: patch }),
    onMutate: (patch) => {
      if (patch.mode !== undefined) {
        setImgMode(patch.mode);
      }
      if (patch.cooldown_turns !== undefined) {
        setImgCooldown(patch.cooldown_turns);
      }
      if (patch.enforce_fallback !== undefined) {
        setImgFallback(patch.enforce_fallback);
      }
      if (patch.preferred_tool !== undefined) {
        setImgPreferredTool(patch.preferred_tool ?? '');
      }
      if (patch.reference_image_source !== undefined) {
        setImgRefSource(patch.reference_image_source);
      }
      if (patch.reference_image_param !== undefined) {
        setImgRefParam(patch.reference_image_param ?? '');
      }
    },
    onSuccess: (updated, patch) => {
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) => (item.id === updated.id ? updated : item)),
      );
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      if (patch.mode !== undefined) {
        toast.success(
          patch.mode === 'every_turn'
            ? '已开启每轮伴随生图（服务离线时自动纯文本）'
            : patch.mode === 'off'
              ? '已关闭本卡生图'
              : '已切回按需自动生图',
        );
      } else if (patch.style_prompt !== undefined) {
        toast.success('已保存固定画风约束');
      } else if (patch.preferred_tool !== undefined) {
        toast.success('已更新优先调用生图工具');
      } else if (patch.cooldown_turns !== undefined) {
        toast.success('已更新单卡生图间隔轮次');
      } else if (patch.enforce_fallback !== undefined) {
        toast.success(
          patch.enforce_fallback
            ? '已开启漏调后台异步补图兜底'
            : '已关闭漏调后台异步补图兜底',
        );
      } else if (patch.reference_image_url !== undefined) {
        toast.success(
          patch.reference_image_url
            ? '已保存参考图外部链接'
            : '已清空参考图外部链接',
        );
      } else if (patch.reference_image_param !== undefined) {
        toast.success(
          patch.reference_image_param
            ? `已指定参考图参数名：${patch.reference_image_param}`
            : '已恢复自动匹配工具参考图参数',
        );
      } else if (patch.reference_strength !== undefined) {
        toast.success(
          patch.reference_strength !== null
            ? `已保存参考图权重：${patch.reference_strength}`
            : '已恢复服务端默认参考图权重',
        );
      } else if (patch.reference_image_source !== undefined) {
        const labelMap: Record<ReferenceImageSource, string> = {
          none: '不使用固定参考图',
          avatar: '复用角色卡头像',
          media: '使用本地上传参考图',
          url: '使用外部图像链接',
        };
        toast.success(`参考图来源已切换：${labelMap[patch.reference_image_source]}`);
      }
    },
    onError: (err) => {
      setImgMode(serverImgMode);
      setImgCooldown(serverImgCooldown);
      setImgFallback(serverImgFallback);
      setImgPreferredTool(serverImgPreferredTool);
      setImgRefSource(serverImgRefSource);
      setImgRefParam(serverImgRefParam);
      toast.error(err instanceof Error ? err.message : '更新自动生图配置失败');
    },
  });

  const handlePickAndUploadRefImage = async () => {
    if (refImgUploading) {
      return;
    }
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        toast.warn('未授予相册访问权限，无法上传参考图');
        return;
      }
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 0.92,
      });
      if (picked.canceled || !picked.assets || picked.assets.length === 0) {
        return;
      }
      const asset = picked.assets[0];
      setRefImgUploading(true);
      const ext = (asset.mimeType?.split('/')[1] || 'png').replace('jpeg', 'jpg');
      const uploaded = await uploadMedia(card.id, {
        fileUri: asset.uri,
        fileName: asset.fileName || `ref-${Date.now()}.${ext}`,
        mimeType: asset.mimeType || 'image/png',
        sizeBytes: asset.fileSize,
      });
      const updated = await patchCardConfig(card.id, {
        image_gen_config: {
          reference_image_source: 'media',
          reference_media_id: uploaded.id,
        },
      });
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) => (item.id === updated.id ? updated : item)),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: ['media'] });
      toast.success('固定参考图已上传并绑定');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '上传参考图失败');
    } finally {
      setRefImgUploading(false);
    }
  };

  const hasEffectiveRefImage = useMemo(() => {
    if (imgRefSource === 'avatar') {
      return Boolean(card.avatar_media_id);
    }
    if (imgRefSource === 'media') {
      return Boolean(serverImgRefMediaId);
    }
    if (imgRefSource === 'url') {
      return Boolean(serverImgRefUrl.trim());
    }
    return false;
  }, [card.avatar_media_id, imgRefSource, serverImgRefMediaId, serverImgRefUrl]);

  const selectedOnlineImageTool = useMemo(() => {
    if (!imgPreferredTool || !imageMcpStatus?.online_tools) {
      return null;
    }
    return (
      imageMcpStatus.online_tools.find(
        (t) =>
          t.exposed_name === imgPreferredTool ||
          t.raw_name === imgPreferredTool,
      ) ?? null
    );
  }, [imageMcpStatus?.online_tools, imgPreferredTool]);

  const availableRefParams = useMemo(() => {
    if (selectedOnlineImageTool?.image_input_params?.length) {
      return selectedOnlineImageTool.image_input_params;
    }
    const merged = new Set<string>();
    for (const t of imageMcpStatus?.online_tools ?? []) {
      for (const p of t.image_input_params ?? []) {
        merged.add(p);
      }
    }
    return Array.from(merged);
  }, [imageMcpStatus?.online_tools, selectedOnlineImageTool]);

  const showToolRefMismatchHint = Boolean(
    hasEffectiveRefImage &&
      selectedOnlineImageTool &&
      selectedOnlineImageTool.supports_reference_image === false &&
      !imgRefParam.trim(),
  );

  const handleSaveRefStrength = () => {
    const raw = imgRefStrengthInput.trim();
    if (!raw) {
      imageGenMutation.mutate({ reference_strength: null });
      return;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      toast.error('参考图权重必须为 0 到 100 之间的数字');
      return;
    }
    imageGenMutation.mutate({ reference_strength: num });
  };

  const handleSaveCustomAssistLength = () => {
    const minRes = parseStrictInt(minCharsInput, '最小字数', 20, 1500);
    if (!minRes.ok) {
      toast.error(minRes.message);
      return;
    }
    const maxRes = parseStrictInt(maxCharsInput, '最大字数', 40, 2000);
    if (!maxRes.ok) {
      toast.error(maxRes.message);
      return;
    }
    if (maxRes.value < minRes.value) {
      toast.error('最大字数不能小于最小字数');
      return;
    }
    playerAssistMutation.mutate({
      length_preset: 'custom',
      min_chars: minRes.value,
      max_chars: maxRes.value,
    });
  };

  const modes = [
    ['first_person', '第一人称'],
    ['third_person_limited', '第三人称限知'],
    ['third_person_ensemble', '第三人称群像'],
  ] as const;
  const contract = card.role_contract;
  const [cardNameInput, setCardNameInput] = useState(card.name);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [exportingCardZip, setExportingCardZip] = useState(false);
  const [playerNameInput, setPlayerNameInput] = useState(
    card.player_name ?? contract?.player.name ?? '用户',
  );
  const [playerBriefInput, setPlayerBriefInput] = useState(
    card.player_brief ?? '',
  );
  useEffect(() => {
    setCardNameInput(card.name);
  }, [card.id, card.name]);
  useEffect(() => {
    setPlayerNameInput(card.player_name ?? contract?.player.name ?? '用户');
  }, [card.id, card.player_name, contract?.player.name]);
  useEffect(() => {
    setPlayerBriefInput(card.player_brief ?? '');
  }, [card.id, card.player_brief]);

  const renameCardMutation = useMutation({
    mutationFn: (nextName: string) =>
      patchCardConfig(card.id, { name: nextName }),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(`角色卡已重命名为「${updated.name}」`);
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : '修改角色卡名称失败'),
  });

  const handlePickAndUploadAvatar = async () => {
    if (avatarUploading) {
      return;
    }
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        toast.warn('未授予相册访问权限，无法更换头像');
        return;
      }
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.9,
      });
      if (picked.canceled || !picked.assets || picked.assets.length === 0) {
        return;
      }
      const asset = picked.assets[0];
      setAvatarUploading(true);
      const ext = (asset.mimeType?.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
      const uploaded = await uploadMedia(card.id, {
        fileUri: asset.uri,
        fileName: asset.fileName || `avatar-${Date.now()}.${ext}`,
        mimeType: asset.mimeType || 'image/jpeg',
        sizeBytes: asset.fileSize,
      });
      const updated = await patchCardConfig(card.id, {
        avatar_media_id: uploaded.id,
      });
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: ['media'] });
      toast.success('角色头像已更新');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '更换头像失败');
    } finally {
      setAvatarUploading(false);
    }
  };

  const clearAvatarMutation = useMutation({
    mutationFn: () => patchCardConfig(card.id, { avatar_media_id: null }),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success('已清除角色头像');
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : '清除角色头像失败'),
  });

  const handleExportCardZip = async () => {
    if (exportingCardZip) {
      return;
    }
    setExportingCardZip(true);
    try {
      const safeSlug = (card.name || card.id).replace(/[\\/:*?"<>|]/g, '_');
      const fileName = `${safeSlug}-card-backup.zip`;
      const baseDir =
        FileSystem.cacheDirectory ?? FileSystem.documentDirectory ?? '';
      const localUri = `${baseDir}${fileName}`;
      await downloadCardBackupToFile(card.id, localUri);
      const msg = await saveDownloadedFileToUserStorage({
        localUri,
        fileName,
        mimeType: 'application/zip',
      });
      toast.success(msg);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '导出单卡备份失败');
    } finally {
      setExportingCardZip(false);
    }
  };

  const changePlayerName = useMutation({
    mutationFn: (playerName: string) =>
      patchCardConfig(card.id, { player_name: playerName }),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.cardStatePrefix(updated.id),
      });
      toast.success(`已将玩家姓名（{{user}}）更新为「${updated.role_contract?.player?.name ?? ''}」`);
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : '更新玩家姓名失败'),
  });

  const savePlayerBrief = useMutation({
    mutationFn: (brief: string) =>
      patchCardConfig(card.id, { player_brief: brief.trim() || null }),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(
        updated.player_brief
          ? '已保存前情背景（对话页默认折叠展示）'
          : '已清空前情背景',
      );
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : '更新前情背景失败'),
  });

  const changeMode = useMutation({
    mutationFn: (mode: NarrativeMode) => patchCardConfig(card.id, { narrative_mode: mode }),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: ['cards', updated.id, 'files'] });
      toast.success('已更新叙事视角，历史消息保持不变');
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : '视角更新失败，请用构建师核对开场白与阵容'),
  });
  const fields = stateData?.schema?.fields ?? [];
  const groups = stateData?.schema?.groups ?? [];
  const pinnedFields = fields.filter((f) => f.pinned);
  const hiddenFields = fields.filter((f) => f.hidden);

  return (
    <ScrollView
      style={styles.tabScroll}
      contentContainerStyle={styles.tabContent}
      showsVerticalScrollIndicator={false}
    >
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
          基础资料与单卡备份
        </Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <AuthImage
            mediaId={card.avatar_media_id}
            fallbackText={card.name}
            borderRadius={14}
            style={{ width: 56, height: 56 }}
          />
          <View style={{ flex: 1, gap: 8 }}>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <PrimaryButton
                testID="card-settings-upload-avatar"
                label={avatarUploading ? '上传中...' : '更换头像'}
                variant="secondary"
                size="sm"
                loading={avatarUploading}
                icon={<ImagePlus size={14} color={colors.accent} />}
                onPress={() => void handlePickAndUploadAvatar()}
                style={{ flex: 1 }}
              />
              {card.avatar_media_id ? (
                <PrimaryButton
                  testID="card-settings-clear-avatar"
                  label="清除"
                  variant="ghost"
                  size="sm"
                  loading={clearAvatarMutation.isPending}
                  onPress={() => clearAvatarMutation.mutate()}
                />
              ) : null}
            </View>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
              从相册选取 1:1 裁切图片上传并设为该角色卡头像
            </Text>
          </View>
        </View>

        <View style={{ gap: 8 }}>
          <FormField
            testID="card-settings-name-input"
            label="角色卡显示名称"
            value={cardNameInput}
            onChangeText={setCardNameInput}
            placeholder="输入角色卡名称"
          />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <PrimaryButton
              testID="card-settings-name-save"
              label="保存名称"
              variant="secondary"
              size="sm"
              loading={renameCardMutation.isPending}
              disabled={
                renameCardMutation.isPending ||
                !cardNameInput.trim() ||
                cardNameInput.trim() === card.name
              }
              icon={<Save size={14} color={colors.accent} />}
              onPress={() => renameCardMutation.mutate(cardNameInput.trim())}
              style={{ flex: 1 }}
            />
            <PrimaryButton
              testID="card-settings-export-zip"
              label={exportingCardZip ? '打包中...' : '导出整包 (.zip)'}
              variant="secondary"
              size="sm"
              loading={exportingCardZip}
              icon={<Archive size={14} color={colors.accent} />}
              onPress={() => void handleExportCardZip()}
              style={{ flex: 1 }}
            />
          </View>
        </View>
      </SurfaceCard>

      <SurfaceCard variant="card" style={{ gap: 10 }}>
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>叙事视角与角色</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {modes.map(([id, label]) => {
            const active = contract?.narrative.mode === id;
            return (
              <Pressable key={id} accessibilityRole="button" accessibilityState={{ selected: active }}
                disabled={active || changeMode.isPending} onPress={() => changeMode.mutate(id)}
                style={{ paddingHorizontal: 10, paddingVertical: 12, borderRadius: radii.md,
                  backgroundColor: active ? colors.primary : colors.background }}>
                <Text style={{ color: active ? colors.primaryFg : colors.foreground, fontSize: 12 }}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
        <View style={{ gap: 8 }}>
          <FormField
            testID="card-settings-player-name-input"
            label="玩家姓名（{{user}}）"
            hint="保存后将同步更新 card.yaml、USER.md 与当前在场状态"
            value={playerNameInput}
            onChangeText={setPlayerNameInput}
            placeholder="留空默认「用户」"
          />
          <PrimaryButton
            testID="card-settings-player-name-save"
            label="保存玩家姓名"
            variant="secondary"
            size="sm"
            loading={changePlayerName.isPending}
            disabled={
              changePlayerName.isPending ||
              (playerNameInput.trim() || '用户') ===
                (card.player_name ?? contract?.player.name ?? '用户')
            }
            onPress={() =>
              changePlayerName.mutate(playerNameInput.trim() || '用户')
            }
          />
        </View>
        {contract ? <>
          <Text style={{ color: colors.foreground }}>玩家 · {contract.player.name} {contract.player.identity}</Text>
          {contract.cast.map((m) => <Text key={m.id} style={{ color: colors.foreground }}>
            {m.role === 'protagonist' ? '主角' : '配角'} · {m.name}
            {m.id === contract.narrative.viewpoint_character_id ? '（视角人物）' : ''}
            {m.aliases.length > 0 ? ` · ${m.aliases.join('、')}` : ''}
          </Text>)}
        </> : <Text style={{ color: colors.foregroundMuted }}>旧版卡尚无人物阵容，可使用构建师补齐。</Text>}
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>只切换旁白，不改变角色对白。修改阵容或开场白请使用「二次改造」。</Text>

        <View style={{ gap: 8, marginTop: 4 }}>
          <FormField
            testID="card-settings-player-brief-input"
            label="玩家前情背景（默认折叠展示）"
            hint="仅玩家界面与幕后导演可见，绝不发送给前台演员；留空则不显示"
            value={playerBriefInput}
            onChangeText={setPlayerBriefInput}
            placeholder="支持简洁 Markdown：来历、当前身份与现实处境、已知人物与开放方向"
            multiline
            numberOfLines={5}
          />
          <PrimaryButton
            testID="card-settings-player-brief-save"
            label="保存前情背景"
            variant="secondary"
            size="sm"
            loading={savePlayerBrief.isPending}
            disabled={
              savePlayerBrief.isPending ||
              playerBriefInput.trim() === (card.player_brief ?? '').trim()
            }
            onPress={() => savePlayerBrief.mutate(playerBriefInput)}
          />
        </View>
      </SurfaceCard>
      <SurfaceCard variant="card" padded={false} style={{ paddingHorizontal: 14 }}>
        <SwitchRow
          testID="card-pinned-prompts-enabled-switch"
          title="启用全局置顶系统提示词"
          description={
            pinnedEnabled && configuredGlobalPinnedCount === 0
              ? '当前全局未填写卡内 Agent 置顶提示词，暂不附加额外文本；切换后下一轮对话会重算一次前缀缓存'
              : '开启后本卡调用各 Agent 时自动前置全局置顶提示词；关闭后仅使用角色卡自身提示词。切换后下一轮会重算一次前缀缓存'
          }
          badge={
            <PillBadge
              label={
                !pinnedEnabled
                  ? '已关闭'
                  : configuredGlobalPinnedCount === 0
                    ? '全局未配置'
                    : '已开启'
              }
              tone={
                pinnedEnabled && configuredGlobalPinnedCount !== 0
                  ? 'online'
                  : 'neutral'
              }
            />
          }
          value={pinnedEnabled}
          disabled={togglePinnedPromptsMutation.isPending}
          onValueChange={(next) => togglePinnedPromptsMutation.mutate(next)}
        />
      </SurfaceCard>
      <CardStylePresetPanel
        card={card}
        pinnedMainPromptChars={
          (globalPinnedPromptsData?.prompts?.main ?? '').trim().length
        }
        pinnedPromptsEnabled={pinnedEnabled}
        onDisablePinnedPrompts={() => togglePinnedPromptsMutation.mutate(false)}
      />
      <SurfaceCard variant="card" padded={false} style={{ paddingHorizontal: 14 }}>
        <SwitchRow
          testID="card-player-assist-enabled-switch"
          title="启用玩家输入预测（骰子代笔）"
          description="开启后在聊天输入框上方显示骰子按钮，结合前情背景、历史摘要与近期完整对话，以纯玩家已知视角帮写或扩写回复（支持独立 player 模型槽位，未配时回退 main）"
          badge={
            <PillBadge
              label={playerAssistEnabled ? '已开启' : '已关闭'}
              tone={playerAssistEnabled ? 'online' : 'neutral'}
            />
          }
          value={playerAssistEnabled}
          disabled={playerAssistMutation.isPending}
          onValueChange={(next) =>
            playerAssistMutation.mutate({ enabled: next })
          }
        />
        {playerAssistEnabled ? (
          <View
            style={{
              paddingBottom: 14,
              paddingTop: 2,
              gap: 12,
            }}
          >
            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                默认生成篇幅档位（聊天栏长按骰子按钮也可单次临时切换）：
              </Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {(
                  [
                    ['short', '简短 50~120'],
                    ['medium', '适中 120~260'],
                    ['long', '详细 260~500'],
                    ['custom', '自定义'],
                  ] as const
                ).map(([presetId, label]) => {
                  const active = lengthPreset === presetId;
                  return (
                    <Pressable
                      key={presetId}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      disabled={playerAssistMutation.isPending}
                      onPress={() => {
                        if (presetId === 'custom') {
                          setLengthPreset('custom');
                        } else if (!active) {
                          playerAssistMutation.mutate({
                            length_preset: presetId,
                          });
                        }
                      }}
                      style={{
                        paddingHorizontal: 11,
                        paddingVertical: 7,
                        borderRadius: radii.md,
                        backgroundColor: active
                          ? colors.primary
                          : colors.background,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: active ? '600' : '500',
                          color: active ? colors.primaryFg : colors.foreground,
                        }}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {lengthPreset === 'custom' ? (
              <View style={{ gap: 8 }}>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <View style={{ flex: 1 }}>
                    <FormField
                      label="最小字数 (20~1500)"
                      keyboardType="number-pad"
                      value={minCharsInput}
                      onChangeText={setMinCharsInput}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <FormField
                      label="最大字数 (40~2000)"
                      keyboardType="number-pad"
                      value={maxCharsInput}
                      onChangeText={setMaxCharsInput}
                    />
                  </View>
                </View>
                <PrimaryButton
                  label="保存自定义字数区间"
                  variant="secondary"
                  size="sm"
                  loading={playerAssistMutation.isPending}
                  onPress={handleSaveCustomAssistLength}
                />
              </View>
            ) : null}

            <View style={{ gap: 8 }}>
              <FormField
                label="帮写师文风与细节要求（可选）"
                value={assistStyleHintInput}
                onChangeText={setAssistStyleHintInput}
                placeholder="例如：多写神态动作与细腻内心活动，口语自然"
              />
              <PrimaryButton
                label="保存文风要求"
                variant="secondary"
                size="sm"
                loading={playerAssistMutation.isPending}
                disabled={
                  playerAssistMutation.isPending ||
                  assistStyleHintInput.trim() === serverStyleHint.trim()
                }
                onPress={() =>
                  playerAssistMutation.mutate({
                    style_hint: assistStyleHintInput.trim(),
                  })
                }
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                近期完整对话窗口（更早轮次自动读取压缩摘要与过渡摘录）：
              </Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {([4, 6, 8, 12] as const).map((turnsCount) => {
                  const active = recentTurnsWindow === turnsCount;
                  return (
                    <Pressable
                      key={turnsCount}
                      testID={`card-player-assist-window-${turnsCount}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      disabled={active || playerAssistMutation.isPending}
                      onPress={() =>
                        playerAssistMutation.mutate({
                          recent_turns_window: turnsCount,
                        })
                      }
                      style={{
                        paddingHorizontal: 12,
                        paddingVertical: 8,
                        borderRadius: radii.md,
                        backgroundColor: active
                          ? colors.primary
                          : colors.background,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: active ? '600' : '500',
                          color: active ? colors.primaryFg : colors.foreground,
                        }}
                      >
                        最近 {turnsCount} 轮
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <SwitchRow
              title="兼顾玩家历史回复字数密度"
              description="默认关闭，避免平时发的短句把帮写师篇幅越拖越短"
              value={followPlayerLength}
              disabled={playerAssistMutation.isPending}
              onValueChange={(next) =>
                playerAssistMutation.mutate({ follow_player_length: next })
              }
            />
          </View>
        ) : null}
      </SurfaceCard>

      {/* 自动插画生成（生图 MCP）配置卡 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            自动插画生成（生图 MCP）
          </Text>
          {imageMcpStatus ? (
            <PillBadge
              label={
                imageMcpStatus.state === 'online'
                  ? `在线 (${imageMcpStatus.online_tools.length})`
                  : imageMcpStatus.state === 'standby'
                    ? '离线待机探活'
                    : imageMcpStatus.state === 'disabled'
                      ? '已停用'
                      : '未配置'
              }
              tone={
                imageMcpStatus.state === 'online'
                  ? 'online'
                  : imageMcpStatus.state === 'standby'
                    ? 'warn'
                    : 'neutral'
              }
            />
          ) : null}
        </View>
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          动态附着在当前轮次末尾，不破坏长对话前缀缓存；生图服务临时关闭时自动静默纯文本对话，重启后自动恢复。
        </Text>

        {imageMcpStatus?.state === 'standby' ? (
          <PrimaryButton
            label="立即探测生图服务"
            variant="secondary"
            size="sm"
            loading={probeImageMcpMutation.isPending}
            onPress={() => probeImageMcpMutation.mutate()}
          />
        ) : null}

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {(
            [
              ['off', '关闭生图'],
              ['auto', '按需自动'],
              ['every_turn', '每轮伴随生图'],
            ] as const
          ).map(([modeId, label]) => {
            const active = imgMode === modeId;
            return (
              <Pressable
                key={modeId}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                disabled={active || imageGenMutation.isPending}
                onPress={() => imageGenMutation.mutate({ mode: modeId })}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: radii.md,
                  backgroundColor: active ? colors.primary : colors.background,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: active ? '600' : '500',
                    color: active ? colors.primaryFg : colors.foreground,
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {imgMode !== 'off' ? (
          <View style={{ gap: 10 }}>
            <FormField
              label="固定画风与视觉约束"
              hint="例如：半写实风格，细腻光影，人物造型与当前场景保持一致"
              value={imgStyleInput}
              onChangeText={setImgStyleInput}
              placeholder="半写实风格..."
            />
            <PrimaryButton
              label="保存画风约束"
              variant="secondary"
              size="sm"
              loading={imageGenMutation.isPending}
              disabled={
                imageGenMutation.isPending ||
                imgStyleInput.trim() === serverImgStyle.trim()
              }
              onPress={() =>
                imageGenMutation.mutate({ style_prompt: imgStyleInput.trim() })
              }
            />

            {imageMcpStatus && imageMcpStatus.online_tools.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                  优先调用生图工具：
                </Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  {[
                    {
                      val: '',
                      label: hasEffectiveRefImage
                        ? '自动优先图生图'
                        : '自动优先文生图',
                    },
                    ...imageMcpStatus.online_tools.map((t) => ({
                      val: t.exposed_name,
                      label: t.supports_reference_image
                        ? `${t.raw_name}（参考图）`
                        : t.raw_name,
                    })),
                  ].map((opt) => {
                    const active = imgPreferredTool === opt.val;
                    return (
                      <Pressable
                        key={opt.val || '__auto__'}
                        disabled={active || imageGenMutation.isPending}
                        onPress={() =>
                          imageGenMutation.mutate({
                            preferred_tool: opt.val || null,
                          })
                        }
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: radii.md,
                          backgroundColor: active
                            ? colors.primary
                            : colors.background,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: active ? '600' : '500',
                            color: active
                              ? colors.primaryFg
                              : colors.foreground,
                          }}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                生图间隔轮次：
              </Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {(
                  [
                    [null, imgMode === 'every_turn' ? '默认每轮' : '全局冷却'],
                    [0, '不冷却'],
                    [2, '每2轮'],
                    [3, '每3轮'],
                  ] as ReadonlyArray<[number | null, string]>
                ).map(([val, label]) => {
                  const active = imgCooldown === val;
                  return (
                    <Pressable
                      key={String(val)}
                      disabled={active || imageGenMutation.isPending}
                      onPress={() =>
                        imageGenMutation.mutate({ cooldown_turns: val })
                      }
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: radii.md,
                        backgroundColor: active
                          ? colors.primary
                          : colors.background,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: active ? '600' : '500',
                          color: active ? colors.primaryFg : colors.foreground,
                        }}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* 固定参考图（图生图风格与人物一致性） */}
            <View
              style={{
                gap: 10,
                padding: 12,
                borderRadius: radii.md,
                backgroundColor: colors.background,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <View style={{ gap: 4 }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: '600',
                    color: colors.foreground,
                  }}
                >
                  固定参考图（图生图一致性）
                </Text>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  调用图生图工具时由后端自动注入参考图（本地图片自动转 Base64，公网链接直传），不占对话上下文。
                </Text>
              </View>

              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {(
                  [
                    ['none', '不使用'],
                    ['avatar', '角色头像'],
                    ['media', '上传图片'],
                    ['url', '图片链接'],
                  ] as ReadonlyArray<[ReferenceImageSource, string]>
                ).map(([srcId, label]) => {
                  const active = imgRefSource === srcId;
                  return (
                    <Pressable
                      key={srcId}
                      disabled={active || imageGenMutation.isPending}
                      onPress={() =>
                        imageGenMutation.mutate({
                          reference_image_source: srcId,
                        })
                      }
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: radii.md,
                        backgroundColor: active
                          ? colors.primary
                          : colors.surface1,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: active ? '600' : '500',
                          color: active ? colors.primaryFg : colors.foreground,
                        }}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {imgRefSource === 'avatar' ? (
                card.avatar_media_id ? (
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 10,
                    }}
                  >
                    <AuthImage
                      mediaId={card.avatar_media_id}
                      fallbackText={card.name}
                      borderRadius={10}
                      style={{ width: 52, height: 52 }}
                    />
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 11,
                        color: colors.foregroundMuted,
                      }}
                    >
                      已绑定当前角色卡头像作为固定参考图，更换头像后自动同步生效。
                    </Text>
                  </View>
                ) : (
                  <Text style={{ fontSize: 11, color: colors.directorWarn }}>
                    当前角色卡尚未设置头像，请先在上方上传头像，或切换为“上传图片 / 图片链接”；未设头像时将自动回退文生图。
                  </Text>
                )
              ) : null}

              {imgRefSource === 'media' ? (
                <View style={{ gap: 8 }}>
                  {serverImgRefMediaId ? (
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 10,
                      }}
                    >
                      <AuthImage
                        mediaId={serverImgRefMediaId}
                        fallbackText="参考图"
                        borderRadius={10}
                        style={{ width: 56, height: 56 }}
                      />
                      <View style={{ flex: 1, gap: 6 }}>
                        <View style={{ flexDirection: 'row', gap: 8 }}>
                          <PrimaryButton
                            label={refImgUploading ? '上传中...' : '更换图片'}
                            variant="secondary"
                            size="sm"
                            loading={refImgUploading}
                            icon={<ImagePlus size={14} color={colors.accent} />}
                            onPress={() => void handlePickAndUploadRefImage()}
                            style={{ flex: 1 }}
                          />
                          <PrimaryButton
                            label="清除"
                            variant="ghost"
                            size="sm"
                            disabled={imageGenMutation.isPending}
                            onPress={() =>
                              imageGenMutation.mutate({
                                reference_image_source: 'none',
                                reference_media_id: null,
                              })
                            }
                          />
                        </View>
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 10,
                            color: colors.foregroundMuted,
                          }}
                        >
                          媒体 ID: {serverImgRefMediaId}
                        </Text>
                      </View>
                    </View>
                  ) : (
                    <PrimaryButton
                      label={refImgUploading ? '上传中...' : '从相册选择参考图'}
                      variant="secondary"
                      size="sm"
                      loading={refImgUploading}
                      icon={<ImagePlus size={14} color={colors.accent} />}
                      onPress={() => void handlePickAndUploadRefImage()}
                    />
                  )}
                </View>
              ) : null}

              {imgRefSource === 'url' ? (
                <View style={{ gap: 8 }}>
                  <FormField
                    label="外部图像链接（HTTP / HTTPS）"
                    value={imgRefUrlInput}
                    onChangeText={setImgRefUrlInput}
                    placeholder="https://example.com/reference.png"
                    autoCapitalize="none"
                  />
                  <PrimaryButton
                    label="保存参考图链接"
                    variant="secondary"
                    size="sm"
                    loading={imageGenMutation.isPending}
                    disabled={
                      imageGenMutation.isPending ||
                      imgRefUrlInput.trim() === serverImgRefUrl.trim()
                    }
                    onPress={() =>
                      imageGenMutation.mutate({
                        reference_image_source: 'url',
                        reference_image_url: imgRefUrlInput.trim(),
                      })
                    }
                  />
                  {serverImgRefUrl.trim() ? (
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 10,
                      }}
                    >
                      {!refUrlPreviewBroken ? (
                        <Image
                          source={{ uri: serverImgRefUrl }}
                          onError={() => setRefUrlPreviewBroken(true)}
                          style={{
                            width: 48,
                            height: 48,
                            borderRadius: 8,
                            backgroundColor: colors.surface1,
                          }}
                        />
                      ) : null}
                      <Text
                        style={{
                          flex: 1,
                          fontSize: 11,
                          color: colors.foregroundMuted,
                        }}
                      >
                        {refUrlPreviewBroken
                          ? '预览加载失败（可能受防盗链限制），不影响服务端向生图 MCP 传入该链接。'
                          : '已绑定外部参考图链接，调用图生图工具时将自动传入。'}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}

              {imgRefSource !== 'none' ? (
                <View style={{ gap: 8 }}>
                  {availableRefParams.length > 0 ? (
                    <View style={{ gap: 6 }}>
                      <Text
                        style={{ fontSize: 12, color: colors.foregroundMuted }}
                      >
                        参考图参数名（可选覆写）：
                      </Text>
                      <View
                        style={{
                          flexDirection: 'row',
                          flexWrap: 'wrap',
                          gap: 6,
                        }}
                      >
                        {[
                          { val: '', label: '自动识别' },
                          ...availableRefParams.map((p) => ({
                            val: p,
                            label: p,
                          })),
                        ].map((opt) => {
                          const active = imgRefParam === opt.val;
                          return (
                            <Pressable
                              key={opt.val || '__auto_ref_param__'}
                              disabled={active || imageGenMutation.isPending}
                              onPress={() =>
                                imageGenMutation.mutate({
                                  reference_image_param: opt.val || null,
                                })
                              }
                              style={{
                                paddingHorizontal: 10,
                                paddingVertical: 5,
                                borderRadius: radii.md,
                                backgroundColor: active
                                  ? colors.primary
                                  : colors.surface1,
                              }}
                            >
                              <Text
                                style={{
                                  fontSize: 11,
                                  fontWeight: active ? '600' : '500',
                                  color: active
                                    ? colors.primaryFg
                                    : colors.foreground,
                                }}
                              >
                                {opt.label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>
                  ) : null}

                  <FormField
                    label="参考图权重（可选，0~100，留空用服务端默认）"
                    value={imgRefStrengthInput}
                    onChangeText={setImgRefStrengthInput}
                    placeholder="例如 1.0"
                    keyboardType="decimal-pad"
                  />
                  <PrimaryButton
                    label="保存参考图权重"
                    variant="secondary"
                    size="sm"
                    loading={imageGenMutation.isPending}
                    disabled={
                      imageGenMutation.isPending ||
                      imgRefStrengthInput.trim() ===
                        (serverImgRefStrength !== null &&
                        serverImgRefStrength !== undefined
                          ? String(serverImgRefStrength)
                          : '')
                    }
                    onPress={handleSaveRefStrength}
                  />
                </View>
              ) : null}

              {showToolRefMismatchHint ? (
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'flex-start',
                    gap: 6,
                    padding: 8,
                    borderRadius: radii.sm,
                    backgroundColor: colors.warnSoft,
                  }}
                >
                  <AlertTriangle size={14} color={colors.directorWarn} />
                  <Text style={{ flex: 1, fontSize: 11, color: colors.directorWarn }}>
                    当前选中的优先工具未检测到参考图参数，建议切换为“自动优先图生图”或选择带“参考图”标注的工具。
                  </Text>
                </View>
              ) : null}
            </View>

            <SwitchRow
              title="漏调后台异步补图兜底"
              description="每轮生图或玩家明确求图但主模型漏调工具时，后台调用模型结合角色外貌、当前状态与剧情上下文提炼画面词异步补图（绝不直发原文）"
              value={imgFallback}
              disabled={imageGenMutation.isPending}
              onValueChange={(next) =>
                imageGenMutation.mutate({ enforce_fallback: next })
              }
            />
          </View>
        ) : null}
      </SurfaceCard>
      <SurfaceCard variant="card" padded={false} style={{ paddingHorizontal: 14 }}>
        <SwitchRow
          testID="card-state-enabled-switch"
          title="启用结构化状态追踪（StateAgent）"
          description="每轮主对话吐字完成后，自动结算好感、位置、物品等状态并随隐式 Git 提交归档"
          badge={
            <PillBadge
              label={enabled ? '已开启' : '已关闭'}
              tone={enabled ? 'online' : 'neutral'}
            />
          }
          value={enabled}
          disabled={toggleMutation.isPending}
          onValueChange={(next) => toggleMutation.mutate(next)}
        />
      </SurfaceCard>

      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
          当前状态 Schema 概览
        </Text>

        {isLoading ? (
          <LoadingSpinner label="正在读取 State/schema.json..." />
        ) : stateData?.has_schema && stateData.schema ? (
          <>
            <View style={styles.statGrid}>
              <View
                style={[
                  styles.statBox,
                  {
                    backgroundColor: colors.background,
                    borderColor: colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  状态字段
                </Text>
                <Text
                  style={{
                    fontSize: 18,
                    fontFamily: 'monospace',
                    fontWeight: '700',
                    color: colors.foreground,
                    marginTop: 2,
                  }}
                >
                  {fields.length}
                </Text>
              </View>

              <View
                style={[
                  styles.statBox,
                  {
                    backgroundColor: colors.background,
                    borderColor: colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  分组数
                </Text>
                <Text
                  style={{
                    fontSize: 18,
                    fontFamily: 'monospace',
                    fontWeight: '700',
                    color: colors.foreground,
                    marginTop: 2,
                  }}
                >
                  {groups.length}
                </Text>
              </View>

              <View
                style={[
                  styles.statBox,
                  {
                    backgroundColor: colors.background,
                    borderColor: colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  顶栏固定
                </Text>
                <Text
                  style={{
                    fontSize: 18,
                    fontFamily: 'monospace',
                    fontWeight: '700',
                    color: colors.accent,
                    marginTop: 2,
                  }}
                >
                  {pinnedFields.length}
                </Text>
              </View>

              <View
                style={[
                  styles.statBox,
                  {
                    backgroundColor: colors.background,
                    borderColor: colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  隐藏字段
                </Text>
                <Text
                  style={{
                    fontSize: 18,
                    fontFamily: 'monospace',
                    fontWeight: '700',
                    color:
                      hiddenFields.length > 0
                        ? colors.directorWarn
                        : colors.foreground,
                    marginTop: 2,
                  }}
                >
                  {hiddenFields.length}
                </Text>
              </View>
            </View>

            {/* 字段清单标签 */}
            {fields.length > 0 ? (
              <View style={styles.tagsWrap}>
                {fields.map((field) => (
                  <PillBadge
                    key={field.key}
                    label={`${field.label} (${field.type})`}
                    tone={
                      field.hidden
                        ? 'warn'
                        : field.pinned
                          ? 'accent'
                          : 'neutral'
                    }
                    icon={
                      field.hidden ? (
                        <EyeOff size={10} color={colors.directorWarn} />
                      ) : field.pinned ? (
                        <Pin size={10} color={colors.accent} />
                      ) : undefined
                    }
                  />
                ))}
              </View>
            ) : null}

            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              最近结算：
              {stateData.current && stateData.current.last_turn_index > 0
                ? `第 ${stateData.current.last_turn_index} 轮`
                : '初始基线'}
              {' · '}State/current.json 全链路严格只读并随回退自动回档。
            </Text>
          </>
        ) : (
          <Text
            style={{
              fontSize: 12.5,
              lineHeight: 19,
              color: colors.foregroundMuted,
            }}
          >
            当前角色卡尚未检测到有效的 State/schema.json。在添加状态模板前，即使开启状态追踪也不会触发额外模型调用。
          </Text>
        )}

        <View style={styles.btnRow}>
          <PrimaryButton
            label="配置 state 模型槽位"
            variant="secondary"
            size="sm"
            icon={<Cpu size={14} color={colors.accent} />}
            onPress={onJumpSlots}
            style={{ flex: 1 }}
          />
          {stateData?.has_schema ? (
            <PrimaryButton
              label="查看完整状态面板"
              variant="secondary"
              size="sm"
              icon={<PanelRightOpen size={14} color={colors.accent} />}
              onPress={onOpenWorkspace}
              style={{ flex: 1 }}
            />
          ) : null}
        </View>
      </SurfaceCard>
    </ScrollView>
  );
}

// =============================================================================
// 页签 3：导演触发策略
// =============================================================================

const ANDROID_PACING_STYLE_OPTIONS: ReadonlyArray<{
  val: PacingStyle;
  title: string;
  desc: string;
}> = [
  { val: 'slice_of_life', title: '纯日常陪伴', desc: '偏重氛围，少硬冲突（冷却 4 轮）' },
  { val: 'slow_burn', title: '慢热治愈', desc: '尊重冷却期，错峰轻推（冷却 3 轮）' },
  { val: 'balanced', title: '均衡推进', desc: '日常与主线张力平衡（冷却 2 轮）' },
  { val: 'fast_paced', title: '强剧情快节奏', desc: '紧凑事件链与快切换（冷却 1 轮）' },
];

function DirectorTriggerSection({
  card,
  onDirtyChange,
}: {
  card: CardRecord;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();

  const { data: stateSchemaData } = useQuery({
    queryKey: queryKeys.cardState(card.id, true),
    queryFn: () => getCardState(card.id, true),
    staleTime: 15_000,
  });

  const [mode, setMode] = useState<'fixed' | 'random'>(card.trigger_config.mode);
  const [minTurnsText, setMinTurnsText] = useState(
    String(card.trigger_config.min_turns),
  );
  const [maxTurnsText, setMaxTurnsText] = useState(
    String(card.trigger_config.max_turns),
  );
  const [pacingStyle, setPacingStyle] = useState<PacingStyle>(
    card.trigger_config.pacing_style ?? 'balanced',
  );
  const [cooldownText, setCooldownText] = useState(
    String(card.trigger_config.min_event_cooldown ?? 2),
  );
  const [stateWatchFields, setStateWatchFields] = useState<string[]>(
    card.trigger_config.state_watch_fields ?? [],
  );
  const [watchFieldInput, setWatchFieldInput] = useState('');
  const [keywords, setKeywords] = useState<string[]>(
    card.trigger_config.keywords ?? [],
  );
  const [regexes, setRegexes] = useState<string[]>(
    card.trigger_config.regexes ?? [],
  );
  const [retainNotes, setRetainNotes] = useState(card.retain_director_notes);

  const [keywordInput, setKeywordInput] = useState('');
  const [regexInput, setRegexInput] = useState('');
  const [regexInputError, setRegexInputError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setMode(card.trigger_config.mode);
    setMinTurnsText(String(card.trigger_config.min_turns));
    setMaxTurnsText(String(card.trigger_config.max_turns));
    setPacingStyle(card.trigger_config.pacing_style ?? 'balanced');
    setCooldownText(String(card.trigger_config.min_event_cooldown ?? 2));
    setStateWatchFields(card.trigger_config.state_watch_fields ?? []);
    setKeywords(card.trigger_config.keywords ?? []);
    setRegexes(card.trigger_config.regexes ?? []);
    setRetainNotes(card.retain_director_notes);
    setErrors({});
  }, [card]);

  const isDirty = useMemo(() => {
    return (
      mode !== card.trigger_config.mode ||
      minTurnsText.trim() !== String(card.trigger_config.min_turns) ||
      (mode === 'random' &&
        maxTurnsText.trim() !== String(card.trigger_config.max_turns)) ||
      pacingStyle !== (card.trigger_config.pacing_style ?? 'balanced') ||
      cooldownText.trim() !== String(card.trigger_config.min_event_cooldown ?? 2) ||
      JSON.stringify(stateWatchFields) !==
        JSON.stringify(card.trigger_config.state_watch_fields ?? []) ||
      JSON.stringify(keywords) !==
        JSON.stringify(card.trigger_config.keywords ?? []) ||
      JSON.stringify(regexes) !==
        JSON.stringify(card.trigger_config.regexes ?? []) ||
      retainNotes !== card.retain_director_notes
    );
  }, [
    mode,
    minTurnsText,
    maxTurnsText,
    pacingStyle,
    cooldownText,
    stateWatchFields,
    keywords,
    regexes,
    retainNotes,
    card,
  ]);

  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  const handleToggleWatchField = (fieldKey: string) => {
    setStateWatchFields((prev) =>
      prev.includes(fieldKey)
        ? prev.filter((item) => item !== fieldKey)
        : [...prev, fieldKey],
    );
  };

  const handleAddWatchField = () => {
    const tokens = watchFieldInput
      .split(/[,，\s\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) {
      return;
    }
    setStateWatchFields((prev) => Array.from(new Set([...prev, ...tokens])));
    setWatchFieldInput('');
  };

  const handleAddKeyword = () => {
    const tokens = keywordInput
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) {
      return;
    }
    setKeywords((prev) => Array.from(new Set([...prev, ...tokens])));
    setKeywordInput('');
  };

  const handleAddRegex = () => {
    const trimmed = regexInput.trim();
    if (!trimmed) {
      return;
    }
    const err = validateRegexPattern(trimmed);
    if (err) {
      setRegexInputError(`正则表达式语法错误：${err}`);
      return;
    }
    setRegexInputError(null);
    if (!regexes.includes(trimmed)) {
      setRegexes((prev) => [...prev, trimmed]);
    }
    setRegexInput('');
  };

  const handleSave = async () => {
    const nextErrors: Record<string, string> = {};
    const minParsed = parseStrictInt(minTurnsText, '最小间隔轮次', 1, 100);
    if (!minParsed.ok) {
      nextErrors.minTurns = minParsed.message;
    }
    let finalMax = minParsed.ok ? minParsed.value : 1;
    if (mode === 'random') {
      const maxParsed = parseStrictInt(maxTurnsText, '最大间隔轮次', 1, 100);
      if (!maxParsed.ok) {
        nextErrors.maxTurns = maxParsed.message;
      } else if (minParsed.ok && maxParsed.value < minParsed.value) {
        nextErrors.maxTurns = '最大轮次必须大于或等于最小轮次';
      } else {
        finalMax = maxParsed.value;
      }
    }

    const cdParsed = parseStrictInt(cooldownText, '事件最小冷却轮数', 0, 20);
    if (!cdParsed.ok) {
      nextErrors.cooldown = cdParsed.message;
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }

    setErrors({});
    setSaving(true);
    try {
      const updated = await patchCardConfig(card.id, {
        trigger_config: {
          mode,
          min_turns: minParsed.ok ? minParsed.value : 1,
          max_turns: mode === 'fixed' ? (minParsed.ok ? minParsed.value : 1) : finalMax,
          pacing_style: pacingStyle,
          min_event_cooldown: cdParsed.ok ? cdParsed.value : 2,
          keywords,
          regexes,
          state_watch_fields: stateWatchFields,
          watch_rules: card.trigger_config.watch_rules ?? [],
        },
        retain_director_notes: retainNotes,
      });
      queryClient.setQueryData(queryKeys.card(card.id), updated);
      await queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success('导演触发策略已保存');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存导演触发策略失败');
    } finally {
      setSaving(false);
    }
  };

  const schemaFields = stateSchemaData?.schema?.fields ?? [];

  return (
    <ScrollView
      style={styles.tabScroll}
      contentContainerStyle={styles.tabContent}
      showsVerticalScrollIndicator={false}
    >
      {/* 节奏风格预设与事件冷却门禁 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            剧情节奏档位与事件冷却
          </Text>
          <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
            控制幕后导演推进节奏；事件冷却期内自动抑制普通关键词与轮次连发
          </Text>
        </View>

        <View style={styles.tagsWrap}>
          {ANDROID_PACING_STYLE_OPTIONS.map((opt) => {
            const active = pacingStyle === opt.val;
            return (
              <Pressable
                key={opt.val}
                onPress={() => setPacingStyle(opt.val)}
                style={[
                  styles.optionCard,
                  {
                    minWidth: '47%',
                    backgroundColor: active ? colors.accentSoft : colors.background,
                    borderColor: active ? colors.accent : colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: '600',
                    color: active ? colors.accent : colors.foreground,
                  }}
                >
                  {opt.title}
                </Text>
                <Text
                  style={{
                    marginTop: 2,
                    fontSize: 11,
                    color: colors.foregroundMuted,
                  }}
                >
                  {opt.desc}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <FormField
          label="事件后最小冷却轮数（0 ~ 20）"
          monospace
          keyboardType="number-pad"
          value={cooldownText}
          onChangeText={setCooldownText}
          placeholder="默认 2（慢热建议 3）"
          error={errors.cooldown}
        />
      </SurfaceCard>

      {/* 状态变化触发字段 */}
      <SurfaceCard variant="card" style={{ gap: 10 }}>
        <View>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            状态变化触发字段（state_watch_fields）
          </Text>
          <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
            下列状态字段发生实质变更时确定性唤醒导演（穿透普通冷却）
          </Text>
        </View>

        {schemaFields.length > 0 ? (
          <View style={styles.tagsWrap}>
            {schemaFields.map((fld) => {
              const selected = stateWatchFields.includes(fld.key);
              return (
                <Pressable
                  key={fld.key}
                  onPress={() => handleToggleWatchField(fld.key)}
                  style={[
                    styles.removableChip,
                    {
                      backgroundColor: selected ? colors.accentSoft : colors.background,
                      borderColor: selected ? colors.accent : colors.border,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: selected ? '600' : '400',
                      color: selected ? colors.accent : colors.foreground,
                    }}
                  >
                    {fld.label} ({fld.key})
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        <View style={styles.inlineAddRow}>
          <View style={{ flex: 1 }}>
            <FormField
              monospace
              autoCapitalize="none"
              autoCorrect={false}
              value={watchFieldInput}
              onChangeText={setWatchFieldInput}
              onSubmitEditing={handleAddWatchField}
              placeholder="手动输入字段 key（如 world_city）"
            />
          </View>
          <PrimaryButton
            label="添加"
            variant="secondary"
            size="md"
            icon={<Plus size={15} color={colors.foreground} />}
            onPress={handleAddWatchField}
          />
        </View>
      </SurfaceCard>

      {/* 触发模式卡片 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            常规唤醒周期模式
          </Text>
          <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
            已累计距上次导演运行 {card.turns_since_back} 轮（下次阈值：第{' '}
            {card.next_back_threshold} 轮）。
          </Text>
        </View>

        <View style={styles.twoColRow}>
          {(
            [
              {
                val: 'fixed',
                title: '固定轮次触发',
                desc: '每经过固定 N 轮唤醒一次',
              },
              {
                val: 'random',
                title: '随机区间触发',
                desc: '在最小~最大轮次间随机抽样',
              },
            ] as const
          ).map((opt) => {
            const active = mode === opt.val;
            return (
              <Pressable
                key={opt.val}
                onPress={() => setMode(opt.val)}
                style={[
                  styles.optionCard,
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
                    fontSize: 13.5,
                    fontWeight: '600',
                    color: active ? colors.accent : colors.foreground,
                  }}
                >
                  {opt.title}
                </Text>
                <Text
                  style={{
                    marginTop: 3,
                    fontSize: 11.5,
                    color: colors.foregroundMuted,
                  }}
                >
                  {opt.desc}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.twoColRow}>
          <View style={{ flex: 1 }}>
            <FormField
              label={mode === 'fixed' ? '固定间隔轮次' : '最小间隔轮次'}
              monospace
              keyboardType="number-pad"
              value={minTurnsText}
              onChangeText={setMinTurnsText}
              placeholder="1 ~ 100"
              error={errors.minTurns}
            />
          </View>
          {mode === 'random' ? (
            <View style={{ flex: 1 }}>
              <FormField
                label="最大间隔轮次"
                monospace
                keyboardType="number-pad"
                value={maxTurnsText}
                onChangeText={setMaxTurnsText}
                placeholder="1 ~ 100"
                error={errors.maxTurns}
              />
            </View>
          ) : null}
        </View>
      </SurfaceCard>

      {/* 关键词胶囊列表 */}
      <SurfaceCard variant="card" style={{ gap: 10 }}>
        <View>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            触发关键词（keywords）
          </Text>
          <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
            用户发言命中任意关键词时立即唤醒幕后导演（支持逗号分隔批量添加）
          </Text>
        </View>

        <View style={styles.inlineAddRow}>
          <View style={{ flex: 1 }}>
            <FormField
              value={keywordInput}
              onChangeText={setKeywordInput}
              onSubmitEditing={handleAddKeyword}
              placeholder="如：真相、秘密、离开"
            />
          </View>
          <PrimaryButton
            label="添加"
            variant="secondary"
            size="md"
            icon={<Plus size={15} color={colors.foreground} />}
            onPress={handleAddKeyword}
          />
        </View>

        <View style={styles.tagsWrap}>
          {keywords.length === 0 ? (
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              尚未设置触发关键词
            </Text>
          ) : (
            keywords.map((kw) => (
              <View
                key={kw}
                style={[
                  styles.removableChip,
                  {
                    backgroundColor: colors.background,
                    borderColor: colors.border,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text style={{ fontSize: 12.5, color: colors.foreground }}>
                  {kw}
                </Text>
                <Pressable
                  onPress={() =>
                    setKeywords((prev) => prev.filter((item) => item !== kw))
                  }
                  accessibilityLabel={`删除关键词 ${kw}`}
                  style={{ padding: 2 }}
                >
                  <X size={13} color={colors.foregroundMuted} />
                </Pressable>
              </View>
            ))
          )}
        </View>
      </SurfaceCard>

      {/* 安全正则标签列表 */}
      <SurfaceCard variant="card" style={{ gap: 10 }}>
        <View>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            安全正则表达式触发（regexes）
          </Text>
          <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
            高级剧情转折检测，添加前自动校验正则表达式语法合法性
          </Text>
        </View>

        <View style={styles.inlineAddRow}>
          <View style={{ flex: 1 }}>
            <FormField
              monospace
              autoCapitalize="none"
              autoCorrect={false}
              value={regexInput}
              onChangeText={(val) => {
                setRegexInput(val);
                setRegexInputError(null);
              }}
              onSubmitEditing={handleAddRegex}
              placeholder="(第[一二三]+天|突然.*出现)"
              error={regexInputError}
            />
          </View>
          <PrimaryButton
            label="添加"
            variant="secondary"
            size="md"
            icon={<Plus size={15} color={colors.foreground} />}
            onPress={handleAddRegex}
          />
        </View>

        <View style={styles.tagsWrap}>
          {regexes.length === 0 ? (
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              尚未设置正则规则
            </Text>
          ) : (
            regexes.map((pat) => (
              <View
                key={pat}
                style={[
                  styles.removableChip,
                  {
                    backgroundColor: colors.background,
                    borderColor: colors.border,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontFamily: 'monospace',
                    color: colors.foreground,
                  }}
                >
                  {pat}
                </Text>
                <Pressable
                  onPress={() =>
                    setRegexes((prev) => prev.filter((item) => item !== pat))
                  }
                  accessibilityLabel={`删除正则 ${pat}`}
                  style={{ padding: 2 }}
                >
                  <X size={13} color={colors.foregroundMuted} />
                </Pressable>
              </View>
            ))
          )}
        </View>
      </SurfaceCard>

      {/* 保留导演笔记缓存保活开关 */}
      <SurfaceCard variant="card" padded={false} style={{ paddingHorizontal: 14 }}>
        <SwitchRow
          title="保留历史导演笔记（retain_director_notes）"
          description="开启后历史导演指导笔记留在上下文中以保障缓存前缀稳定并持续参考；关闭则仅当轮生效"
          value={retainNotes}
          onValueChange={setRetainNotes}
        />
      </SurfaceCard>

      <PrimaryButton
        testID="card-settings-save-btn"
        label="保存导演触发策略"
        variant="primary"
        size="lg"
        fullWidth
        loading={saving}
        disabled={!isDirty}
        icon={<Save size={16} color={colors.primaryFg} />}
        onPress={() => void handleSave()}
      />
    </ScrollView>
  );
}

// =============================================================================
// 页签 4：主动心跳配置
// =============================================================================

function parseHourMinuteOrDefault(
  hhmm: string,
  fallbackHour: number,
  fallbackMinute: number,
): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(hhmm.trim());
  if (!m) {
    return { hour: fallbackHour, minute: fallbackMinute };
  }
  const h = Number.parseInt(m[1], 10);
  const min = Number.parseInt(m[2], 10);
  if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
    return { hour: h, minute: min };
  }
  return { hour: fallbackHour, minute: fallbackMinute };
}

function QuietHoursWheelRow({
  quietStart,
  quietEnd,
  onChangeStart,
  onChangeEnd,
}: {
  quietStart: string;
  quietEnd: string;
  onChangeStart: (v: string) => void;
  onChangeEnd: (v: string) => void;
}) {
  const { colors, radii } = useTheme();
  const [editingTarget, setEditingTarget] = useState<'start' | 'end' | null>(null);

  const currentVal = editingTarget === 'end' ? quietEnd : quietStart;
  const parsed = parseHourMinuteOrDefault(
    currentVal,
    editingTarget === 'end' ? 8 : 23,
    0,
  );

  return (
    <>
      <View style={styles.twoColRow}>
        <PrimaryButton
          label={`滚轮选择开始 (${quietStart || '23:00'})`}
          variant="secondary"
          size="sm"
          onPress={() => setEditingTarget('start')}
          style={{ flex: 1 }}
        />
        <PrimaryButton
          label={`滚轮选择结束 (${quietEnd || '08:00'})`}
          variant="secondary"
          size="sm"
          onPress={() => setEditingTarget('end')}
          style={{ flex: 1 }}
        />
      </View>

      <BottomSheetModal
        visible={Boolean(editingTarget)}
        onClose={() => setEditingTarget(null)}
        title={editingTarget === 'end' ? '选择勿扰结束时间' : '选择勿扰开始时间'}
        subtitle="滚动时/分滚轮选择精准时刻"
        maxHeightRatio={0.55}
        footer={
          <PrimaryButton
            label="完成"
            variant="primary"
            size="md"
            fullWidth
            onPress={() => setEditingTarget(null)}
          />
        }
      >
        <View style={{ paddingVertical: 8, gap: 10 }}>
          <TimeWheelPicker
            hour={parsed.hour}
            minute={parsed.minute}
            onChange={(h, m) => {
              const formatted = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
              if (editingTarget === 'end') {
                onChangeEnd(formatted);
              } else {
                onChangeStart(formatted);
              }
            }}
          />
          <Text
            style={{
              textAlign: 'center',
              fontSize: 12,
              color: colors.foregroundMuted,
              borderRadius: radii.sm,
            }}
          >
            当前选择：{String(parsed.hour).padStart(2, '0')}:
            {String(parsed.minute).padStart(2, '0')}
          </Text>
        </View>
      </BottomSheetModal>
    </>
  );
}

function HeartbeatConfigSection({
  card,
  onDirtyChange,
}: {
  card: CardRecord;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();

  const [enabled, setEnabled] = useState(card.heartbeat_config.enabled);
  const [minIdleText, setMinIdleText] = useState(
    String(card.heartbeat_config.min_idle_min),
  );
  const [maxIdleText, setMaxIdleText] = useState(
    String(card.heartbeat_config.max_idle_min),
  );
  const [quietStart, setQuietStart] = useState(card.heartbeat_config.quiet_start);
  const [quietEnd, setQuietEnd] = useState(card.heartbeat_config.quiet_end);
  const [maxUnreadText, setMaxUnreadText] = useState(
    String(card.heartbeat_config.max_unread),
  );
  const [allowImage, setAllowImage] = useState(card.heartbeat_config.allow_image);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setEnabled(card.heartbeat_config.enabled);
    setMinIdleText(String(card.heartbeat_config.min_idle_min));
    setMaxIdleText(String(card.heartbeat_config.max_idle_min));
    setQuietStart(card.heartbeat_config.quiet_start);
    setQuietEnd(card.heartbeat_config.quiet_end);
    setMaxUnreadText(String(card.heartbeat_config.max_unread));
    setAllowImage(card.heartbeat_config.allow_image);
    setErrors({});
  }, [card]);

  const isDirty = useMemo(() => {
    return (
      enabled !== card.heartbeat_config.enabled ||
      minIdleText.trim() !== String(card.heartbeat_config.min_idle_min) ||
      maxIdleText.trim() !== String(card.heartbeat_config.max_idle_min) ||
      quietStart.trim() !== card.heartbeat_config.quiet_start ||
      quietEnd.trim() !== card.heartbeat_config.quiet_end ||
      maxUnreadText.trim() !== String(card.heartbeat_config.max_unread) ||
      allowImage !== card.heartbeat_config.allow_image
    );
  }, [
    enabled,
    minIdleText,
    maxIdleText,
    quietStart,
    quietEnd,
    maxUnreadText,
    allowImage,
    card,
  ]);

  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  const handleSave = async () => {
    const nextErrors: Record<string, string> = {};
    const minIdle = parseStrictInt(minIdleText, '最短空闲时间（分钟）', 1, 10080);
    if (!minIdle.ok) {
      nextErrors.minIdle = minIdle.message;
    }
    const maxIdle = parseStrictInt(maxIdleText, '最长空闲时间（分钟）', 1, 20160);
    if (!maxIdle.ok) {
      nextErrors.maxIdle = maxIdle.message;
    } else if (minIdle.ok && maxIdle.value < minIdle.value) {
      nextErrors.maxIdle = '最长空闲时间必须大于或等于最短空闲时间';
    }
    if (!isValidHHMM(quietStart)) {
      nextErrors.quietStart = '请输入合法的 HH:MM 时间（如 23:00）';
    }
    if (!isValidHHMM(quietEnd)) {
      nextErrors.quietEnd = '请输入合法的 HH:MM 时间（如 08:00）';
    }
    const maxUnread = parseStrictInt(maxUnreadText, '连续未读熔断上限', 1, 50);
    if (!maxUnread.ok) {
      nextErrors.maxUnread = maxUnread.message;
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }

    setErrors({});
    setSaving(true);
    try {
      const updated = await patchCardConfig(card.id, {
        heartbeat_config: {
          enabled,
          min_idle_min: minIdle.ok ? minIdle.value : 30,
          max_idle_min: maxIdle.ok ? maxIdle.value : 180,
          quiet_start: quietStart.trim(),
          quiet_end: quietEnd.trim(),
          max_unread: maxUnread.ok ? maxUnread.value : 3,
          allow_image: allowImage,
        },
      });
      queryClient.setQueryData(queryKeys.card(card.id), updated);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.cards }),
        queryClient.invalidateQueries({ queryKey: queryKeys.jobs() }),
      ]);
      toast.success('主动消息心跳配置已保存并同步排期');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存心跳配置失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView
      style={styles.tabScroll}
      contentContainerStyle={styles.tabContent}
      showsVerticalScrollIndicator={false}
    >
      <SurfaceCard variant="card" padded={false} style={{ paddingHorizontal: 14 }}>
        <SwitchRow
          title="开启主动消息心跳"
          description="当你在设定空闲区间内未发言且不在勿扰时段时，角色将自动评估是否主动发来问候"
          value={enabled}
          onValueChange={setEnabled}
        />
      </SurfaceCard>

      <SurfaceCard
        variant="card"
        style={[{ gap: 12 }, !enabled && { opacity: 0.65 }]}
      >
        <View>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            随机空闲触发区间（分钟）
          </Text>
          <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
            距离你最后一次活动后，在此范围内随机排期下一次心跳评估
          </Text>
        </View>

        <View style={styles.twoColRow}>
          <View style={{ flex: 1 }}>
            <FormField
              label="最短空闲（min_idle_min）"
              monospace
              keyboardType="number-pad"
              value={minIdleText}
              onChangeText={setMinIdleText}
              placeholder="1 ~ 10080"
              error={errors.minIdle}
            />
          </View>
          <View style={{ flex: 1 }}>
            <FormField
              label="最长空闲（max_idle_min）"
              monospace
              keyboardType="number-pad"
              value={maxIdleText}
              onChangeText={setMaxIdleText}
              placeholder="1 ~ 20160"
              error={errors.maxIdle}
            />
          </View>
        </View>
      </SurfaceCard>

      <SurfaceCard
        variant="card"
        style={[{ gap: 12 }, !enabled && { opacity: 0.65 }]}
      >
        <View>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            夜间 / 勿扰时段（HH:MM）
          </Text>
          <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
            勿扰时段内不会发送主动消息，支持跨午夜（例如 23:00 至 08:00）
          </Text>
        </View>

        <View style={styles.twoColRow}>
          <View style={{ flex: 1 }}>
            <FormField
              label="开始时间（quiet_start）"
              monospace
              value={quietStart}
              onChangeText={setQuietStart}
              placeholder="23:00"
              error={errors.quietStart}
            />
          </View>
          <View style={{ flex: 1 }}>
            <FormField
              label="结束时间（quiet_end）"
              monospace
              value={quietEnd}
              onChangeText={setQuietEnd}
              placeholder="08:00"
              error={errors.quietEnd}
            />
          </View>
        </View>

        <QuietHoursWheelRow
          quietStart={quietStart}
          quietEnd={quietEnd}
          onChangeStart={setQuietStart}
          onChangeEnd={setQuietEnd}
        />

        <View style={styles.presetRow}>
          {[
            { label: '23:00 - 08:00', s: '23:00', e: '08:00' },
            { label: '00:00 - 07:30', s: '00:00', e: '07:30' },
            { label: '22:30 - 07:00', s: '22:30', e: '07:00' },
          ].map((preset) => (
            <Pressable
              key={preset.label}
              onPress={() => {
                setQuietStart(preset.s);
                setQuietEnd(preset.e);
              }}
              style={[
                styles.presetChip,
                {
                  backgroundColor: colors.background,
                  borderColor: colors.border,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 11.5,
                  fontFamily: 'monospace',
                  color: colors.foregroundMuted,
                }}
              >
                {preset.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </SurfaceCard>

      <SurfaceCard
        variant="card"
        style={[{ gap: 12 }, !enabled && { opacity: 0.65 }]}
      >
        <View style={styles.sectionHeaderBetween}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            连续未读熔断上限
          </Text>
          <PillBadge
            label={`当前连续未读 ${card.unread_proactive_count} 条`}
            tone={
              card.unread_proactive_count >= card.heartbeat_config.max_unread
                ? 'danger'
                : 'neutral'
            }
          />
        </View>

        <FormField
          label="最大连续未读条数（max_unread，1 ~ 50）"
          monospace
          keyboardType="number-pad"
          value={maxUnreadText}
          onChangeText={setMaxUnreadText}
          placeholder="3"
          hint="达到上限后暂停推送主动消息，直至你再次发言回复"
          error={errors.maxUnread}
        />

        <SwitchRow
          title="允许主动消息附带生图（allow_image）"
          description="若已配置生图 MCP 工具，允许角色主动分享日常配图"
          value={allowImage}
          onValueChange={setAllowImage}
        />
      </SurfaceCard>

      <PrimaryButton
        testID="card-settings-save-btn"
        label="保存主动心跳配置"
        variant="primary"
        size="lg"
        fullWidth
        loading={saving}
        disabled={!isDirty}
        icon={<Save size={16} color={colors.primaryFg} />}
        onPress={() => void handleSave()}
      />
    </ScrollView>
  );
}

// =============================================================================
// 页签 5：做梦与压缩 + 立即运维操作
// =============================================================================

function DreamAndCompactSection({
  card,
  onDirtyChange,
}: {
  card: CardRecord;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();

  const { data: runtimeSettings } = useQuery({
    queryKey: queryKeys.runtimeSettings,
    queryFn: getRuntimeSettings,
    staleTime: 30_000,
  });

  const globalCron = runtimeSettings?.default_dream_cron ?? '0 2 * * *';
  const globalTime = cronToTime(globalCron, '02:00');
  const globalRatio =
    runtimeSettings?.default_compact_ratio ??
    card.effective_compact_ratio ??
    0.9;
  const globalCompactPercent = Math.round(
    Math.min(1, Math.max(0.1, globalRatio)) * 100,
  );

  const [dreamEnabled, setDreamEnabled] = useState(card.dream_config.enabled);
  const [overrideSchedule, setOverrideSchedule] = useState(
    Boolean(card.dream_config.cron_expr?.trim()),
  );
  const [customCron, setCustomCron] = useState(
    card.dream_config.cron_expr?.trim() || globalCron,
  );
  const [showRawCron, setShowRawCron] = useState(
    Boolean(
      card.dream_config.cron_expr &&
        !isStandardDailyCron(card.dream_config.cron_expr),
    ),
  );

  const [overrideCompactRatio, setOverrideCompactRatio] = useState(
    card.compact_ratio !== null && card.compact_ratio !== undefined,
  );
  const [compactPercentText, setCompactPercentText] = useState(
    card.compact_ratio !== null && card.compact_ratio !== undefined
      ? String(Math.round(card.compact_ratio * 100))
      : String(globalCompactPercent),
  );
  const [compactMaxTokensText, setCompactMaxTokensText] = useState(
    card.compact_max_tokens !== null && card.compact_max_tokens !== undefined
      ? String(card.compact_max_tokens)
      : '',
  );

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [dreamResult, setDreamResult] = useState<DreamRunResponse | null>(null);
  const [compactResult, setCompactResult] =
    useState<CompactTriggerResponse | null>(null);

  useEffect(() => {
    const rawCron = card.dream_config.cron_expr?.trim() || '';
    const hasRatio = card.compact_ratio !== null && card.compact_ratio !== undefined;
    setDreamEnabled(card.dream_config.enabled);
    setOverrideSchedule(Boolean(rawCron));
    setCustomCron(rawCron || globalCron);
    setOverrideCompactRatio(hasRatio);
    setCompactPercentText(
      hasRatio
        ? String(Math.round((card.compact_ratio as number) * 100))
        : String(globalCompactPercent),
    );
    setCompactMaxTokensText(
      card.compact_max_tokens !== null && card.compact_max_tokens !== undefined
        ? String(card.compact_max_tokens)
        : '',
    );
    setErrors({});
  }, [card, globalCron, globalCompactPercent]);

  const isDirty = useMemo(() => {
    const initialOverrideSchedule = Boolean(card.dream_config.cron_expr?.trim());
    const initialCron = card.dream_config.cron_expr?.trim() || globalCron;
    const initialOverrideRatio =
      card.compact_ratio !== null && card.compact_ratio !== undefined;
    const initialPercent = initialOverrideRatio
      ? String(Math.round((card.compact_ratio as number) * 100))
      : String(globalCompactPercent);
    const initialMaxTokens =
      card.compact_max_tokens !== null && card.compact_max_tokens !== undefined
        ? String(card.compact_max_tokens)
        : '';

    return (
      dreamEnabled !== card.dream_config.enabled ||
      overrideSchedule !== initialOverrideSchedule ||
      (overrideSchedule && customCron.trim() !== initialCron) ||
      overrideCompactRatio !== initialOverrideRatio ||
      (overrideCompactRatio && compactPercentText.trim() !== initialPercent) ||
      compactMaxTokensText.trim() !== initialMaxTokens
    );
  }, [
    dreamEnabled,
    overrideSchedule,
    customCron,
    overrideCompactRatio,
    compactPercentText,
    compactMaxTokensText,
    card,
    globalCron,
    globalCompactPercent,
  ]);

  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  const derivedTime = useMemo(
    () => cronToTime(customCron || globalCron, '02:00'),
    [customCron, globalCron],
  );

  const stepCustomTime = (hourDelta: number, minDelta: number) => {
    const { hour, minute } = parseHHMM(derivedTime);
    const nextHHMM = formatHHMM(hour + hourDelta, minute + minDelta);
    setCustomCron(timeToCron(nextHHMM, customCron));
  };

  const dreamMutation = useMutation({
    mutationFn: () => triggerDream(card.id),
    onSuccess: (res) => {
      setDreamResult(res);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      if (res.rejected) {
        toast.error(res.warnings?.[0] ?? '记忆未通过来源校验，原始日志已保留');
      } else if (res.status === 'completed') {
        toast.success(
          `做梦整理完成，写入 ${res.written_files?.length ?? 0} 个记忆文件`,
        );
      } else {
        toast.info(
          `做梦执行结果：${res.status}${res.reason ? `（${res.reason}）` : ''}`,
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '触发立即做梦失败');
    },
  });

  const compactMutation = useMutation({
    mutationFn: () => triggerCompact(card.id, true),
    onSuccess: (res) => {
      setCompactResult(res);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      if (res.compacted && res.compaction) {
        toast.success(
          `上下文压缩完成，覆盖第 ${res.compaction.from_turn_index} ~ ${res.compaction.to_turn_index} 轮`,
        );
      } else {
        toast.info('当前对话轮次较少或暂无可压缩内容');
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '触发立即压缩失败');
    },
  });

  const handleSave = async () => {
    const nextErrors: Record<string, string> = {};
    if (overrideSchedule) {
      const cronErr = validateFivePartCron(customCron);
      if (cronErr) {
        nextErrors.customCron = cronErr;
      }
    }
    if (overrideCompactRatio) {
      const pctParsed = parseStrictInt(
        compactPercentText,
        '压缩比例百分比',
        10,
        100,
      );
      if (!pctParsed.ok) {
        nextErrors.compactPercent = pctParsed.message;
      }
    }
    const trimmedMaxTokens = compactMaxTokensText.trim();
    if (trimmedMaxTokens) {
      const maxParsed = parseStrictInt(
        trimmedMaxTokens,
        '绝对 Token 上限',
        1000,
        10_000_000,
      );
      if (!maxParsed.ok) {
        nextErrors.maxTokens = '留空不限，或输入大于等于 1000 的整数';
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }

    setErrors({});
    setSaving(true);
    try {
      const updated = await patchCardConfig(card.id, {
        dream_config: {
          enabled: dreamEnabled,
          cron_expr: overrideSchedule ? customCron.trim() : null,
        },
        compact_ratio: overrideCompactRatio
          ? Number(
              (Number.parseInt(compactPercentText.trim(), 10) / 100).toFixed(2),
            )
          : null,
        compact_max_tokens: trimmedMaxTokens
          ? Number.parseInt(trimmedMaxTokens, 10)
          : null,
      });
      queryClient.setQueryData(queryKeys.card(card.id), updated);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.cards }),
        queryClient.invalidateQueries({ queryKey: queryKeys.jobs() }),
      ]);
      toast.success('做梦与上下文压缩策略已保存');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存做梦与压缩设置失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView
      style={styles.tabScroll}
      contentContainerStyle={styles.tabContent}
      showsVerticalScrollIndicator={false}
    >
      {/* 1. 单卡做梦开关与时间覆写 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <SwitchRow
          title="启用单卡定时做梦"
          description="关闭后跳过定时夜间做梦排期，仍可随时手动「立即做梦」"
          value={dreamEnabled}
          onValueChange={setDreamEnabled}
          showDivider
        />

        <Text style={[styles.subLabel, { color: colors.foregroundMuted }]}>
          做梦时间表来源
        </Text>
        <View style={styles.twoColRow}>
          <Pressable
            onPress={() => setOverrideSchedule(false)}
            style={[
              styles.optionCard,
              {
                backgroundColor: !overrideSchedule
                  ? colors.accentSoft
                  : colors.background,
                borderColor: !overrideSchedule ? colors.accent : colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: '600',
                color: !overrideSchedule ? colors.accent : colors.foreground,
              }}
            >
              继承全局默认
            </Text>
            <Text
              style={{
                marginTop: 2,
                fontSize: 11.5,
                fontFamily: 'monospace',
                color: colors.foregroundMuted,
              }}
            >
              {isStandardDailyCron(globalCron) ? `每日 ${globalTime}` : globalCron}
            </Text>
          </Pressable>

          <Pressable
            onPress={() => setOverrideSchedule(true)}
            style={[
              styles.optionCard,
              {
                backgroundColor: overrideSchedule
                  ? colors.accentSoft
                  : colors.background,
                borderColor: overrideSchedule ? colors.accent : colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: '600',
                color: overrideSchedule ? colors.accent : colors.foreground,
              }}
            >
              单卡独立时间
            </Text>
            <Text
              style={{
                marginTop: 2,
                fontSize: 11.5,
                color: colors.foregroundMuted,
              }}
            >
              单独指定时刻或 Cron
            </Text>
          </Pressable>
        </View>

        {overrideSchedule ? (
          <View
            style={[
              styles.overrideBox,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <TimeWheelPicker
              hour={(() => {
                const [h] = derivedTime.split(':').map((n) => Number.parseInt(n, 10));
                return Number.isFinite(h) ? h : 2;
              })()}
              minute={(() => {
                const [, m] = derivedTime.split(':').map((n) => Number.parseInt(n, 10));
                return Number.isFinite(m) ? m : 0;
              })()}
              onChange={(nextH, nextM) => {
                const hhmm = `${String(nextH).padStart(2, '0')}:${String(nextM).padStart(2, '0')}`;
                setCustomCron(timeToCron(hhmm, customCron));
              }}
            />

            <View style={styles.sectionHeaderBetween}>
              <PillBadge label={customCron} tone="neutral" />
              <Pressable onPress={() => setShowRawCron((v) => !v)}>
                <Text style={{ fontSize: 12, fontWeight: '600', color: colors.accent }}>
                  {showRawCron ? '收起 Cron' : '编辑原始 Cron'}
                </Text>
              </Pressable>
            </View>

            {showRawCron ? (
              <FormField
                monospace
                autoCapitalize="none"
                autoCorrect={false}
                value={customCron}
                onChangeText={setCustomCron}
                placeholder="0 2 * * *"
                error={errors.customCron}
              />
            ) : errors.customCron ? (
              <Text style={{ fontSize: 12, color: colors.danger }}>
                {errors.customCron}
              </Text>
            ) : null}
          </View>
        ) : null}
      </SurfaceCard>

      {/* 2. 单卡压缩比例与绝对 Token 上限 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View style={styles.sectionHeaderBetween}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            上下文压缩水位（compact_ratio）
          </Text>
          {typeof card.effective_compact_ratio === 'number' ? (
            <PillBadge
              label={`当前生效 ${Math.round(card.effective_compact_ratio * 100)}%`}
              tone="accent"
            />
          ) : null}
        </View>

        <View style={styles.twoColRow}>
          <Pressable
            onPress={() => setOverrideCompactRatio(false)}
            style={[
              styles.optionCard,
              {
                backgroundColor: !overrideCompactRatio
                  ? colors.accentSoft
                  : colors.background,
                borderColor: !overrideCompactRatio
                  ? colors.accent
                  : colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: '600',
                color: !overrideCompactRatio ? colors.accent : colors.foreground,
              }}
            >
              跟随全局默认
            </Text>
            <Text
              style={{
                marginTop: 2,
                fontSize: 11.5,
                fontFamily: 'monospace',
                color: colors.foregroundMuted,
              }}
            >
              当前：{globalCompactPercent}%
            </Text>
          </Pressable>

          <Pressable
            onPress={() => setOverrideCompactRatio(true)}
            style={[
              styles.optionCard,
              {
                backgroundColor: overrideCompactRatio
                  ? colors.accentSoft
                  : colors.background,
                borderColor: overrideCompactRatio
                  ? colors.accent
                  : colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: '600',
                color: overrideCompactRatio ? colors.accent : colors.foreground,
              }}
            >
              单卡独立覆写
            </Text>
            <Text
              style={{
                marginTop: 2,
                fontSize: 11.5,
                color: colors.foregroundMuted,
              }}
            >
              独立设置百分比（10% ~ 100%）
            </Text>
          </Pressable>
        </View>

        {overrideCompactRatio ? (
          <View style={{ gap: 8 }}>
            <SliderField
              min={10}
              max={100}
              step={1}
              value={Math.min(100, Math.max(10, Number.parseInt(compactPercentText, 10) || 90))}
              onChange={(nextPct) => setCompactPercentText(String(nextPct))}
            />
            <View style={styles.inlineAddRow}>
              <Pressable
                onPress={() => {
                  const cur = Number.parseInt(compactPercentText, 10) || 90;
                  setCompactPercentText(String(Math.max(10, cur - 5)));
                }}
                style={[
                  styles.stepBtn,
                  { backgroundColor: colors.background, borderColor: colors.border, borderWidth: 1, borderRadius: radii.sm },
                ]}
              >
                <Minus size={14} color={colors.foreground} />
              </Pressable>
              <View style={{ flex: 1 }}>
                <FormField
                  monospace
                  keyboardType="number-pad"
                  value={compactPercentText}
                  onChangeText={setCompactPercentText}
                  placeholder="10 ~ 100"
                  rightElement={
                    <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
                      %
                    </Text>
                  }
                  error={errors.compactPercent}
                />
              </View>
              <Pressable
                onPress={() => {
                  const cur = Number.parseInt(compactPercentText, 10) || 90;
                  setCompactPercentText(String(Math.min(100, cur + 5)));
                }}
                style={[
                  styles.stepBtn,
                  { backgroundColor: colors.background, borderColor: colors.border, borderWidth: 1, borderRadius: radii.sm },
                ]}
              >
                <Plus size={14} color={colors.foreground} />
              </Pressable>
            </View>
          </View>
        ) : null}

        <FormField
          label="可选绝对 Token 上限（compact_max_tokens）"
          monospace
          keyboardType="number-pad"
          value={compactMaxTokensText}
          onChangeText={setCompactMaxTokensText}
          placeholder="留空继承自动计算（如 64000）"
          hint="留空表示按模型窗口 × 压缩比例自动计算；填写须 >= 1000"
          error={errors.maxTokens}
        />

        <PrimaryButton
          testID="card-settings-save-btn"
          label="保存做梦与压缩设置"
          variant="primary"
          size="md"
          fullWidth
          loading={saving}
          disabled={!isDirty}
          icon={<Save size={15} color={colors.primaryFg} />}
          onPress={() => void handleSave()}
        />
      </SurfaceCard>

      {/* 3. 即时运维操作卡片 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View style={styles.inlineRow}>
          <Sparkles size={16} color={colors.accent} />
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            即时运维操作
          </Text>
        </View>
        <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
          手动触发该角色卡的即时记忆整理（做梦）或强制上下文摘要压缩，不受定时排期开关限制。
        </Text>

        <View style={styles.btnRow}>
          <PrimaryButton
            testID="card-trigger-dream-btn"
            label="立即做梦"
            variant="secondary"
            size="md"
            loading={dreamMutation.isPending}
            disabled={compactMutation.isPending}
            icon={<MoonStar size={15} color={colors.accent} />}
            onPress={() => dreamMutation.mutate()}
            style={{ flex: 1 }}
          />
          <PrimaryButton
            testID="card-trigger-compact-btn"
            label="立即压缩上下文"
            variant="secondary"
            size="md"
            loading={compactMutation.isPending}
            disabled={dreamMutation.isPending}
            icon={<Layers size={15} color={colors.accent} />}
            onPress={() => compactMutation.mutate()}
            style={{ flex: 1 }}
          />
        </View>

        {dreamResult ? (
          <SurfaceCard variant="background" style={{ gap: 6 }}>
            <View style={styles.sectionHeaderBetween}>
              <View style={styles.inlineRow}>
                <CheckCircle2 size={14} color={colors.statusDotOnline} />
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: '600',
                    color: colors.foreground,
                  }}
                >
                  做梦结果：{dreamResult.rejected ? '未通过记忆校验' : dreamResult.status}
                </Text>
              </View>
              {dreamResult.commit_sha ? (
                <PillBadge
                  label={`Git ${dreamResult.commit_sha.slice(0, 7)}`}
                  tone="neutral"
                />
              ) : null}
            </View>
            {dreamResult.reason ? (
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                说明：{dreamResult.reason}
              </Text>
            ) : null}
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              写入文件：{dreamResult.written_files?.length ?? 0} 个
              {typeof dreamResult.fts_indexed_docs === 'number'
                ? ` · 重建索引 ${dreamResult.fts_indexed_docs} 篇`
                : ''}
            </Text>
            {dreamResult.main_summary ? (
              <Text
                style={{
                  fontSize: 12,
                  lineHeight: 18,
                  color: colors.foreground,
                }}
              >
                {dreamResult.main_summary}
              </Text>
            ) : null}
            {dreamResult.written_files && dreamResult.written_files.length > 0 ? (
              <View style={{ gap: 4 }}>
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: '600',
                    color: colors.foregroundMuted,
                  }}
                >
                  本次写入文件（{dreamResult.written_files.length} 个）：
                </Text>
                {dreamResult.written_files.map((relPath) => (
                  <Text
                    key={relPath}
                    numberOfLines={1}
                    style={{
                      fontSize: 11.5,
                      fontFamily: 'monospace',
                      color: colors.foreground,
                    }}
                  >
                    • {relPath}
                  </Text>
                ))}
              </View>
            ) : null}
            {dreamResult.warnings && dreamResult.warnings.length > 0 ? (
              <View style={{ gap: 4 }}>
                {dreamResult.warnings.map((w, idx) => (
                  <View key={idx} style={styles.inlineRow}>
                    <AlertTriangle size={12} color={colors.directorWarn} />
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 11.5,
                        color: colors.directorWarn,
                      }}
                    >
                      {w}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </SurfaceCard>
        ) : null}

        {compactResult ? (
          <SurfaceCard variant="background" style={{ gap: 6 }}>
            <View style={styles.inlineRow}>
              <Play size={14} color={colors.accent} />
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                {compactResult.compacted
                  ? '上下文压缩已完成'
                  : '本次未产生新的压缩摘要'}
              </Text>
            </View>
            {compactResult.compaction ? (
              <>
                <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                  覆盖第 {compactResult.compaction.from_turn_index} ~{' '}
                  {compactResult.compaction.to_turn_index} 轮 · 摘要估算{' '}
                  {formatTokenCount(compactResult.compaction.token_estimate)}{' '}
                  Tokens
                </Text>
                {compactResult.compaction.summary_text ? (
                  <Text
                    numberOfLines={4}
                    style={{
                      fontSize: 12,
                      lineHeight: 18,
                      color: colors.foreground,
                    }}
                  >
                    {compactResult.compaction.summary_text}
                  </Text>
                ) : null}
              </>
            ) : (
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                当前对话轮次较少或均已压缩，无需重复生成摘要。
              </Text>
            )}
          </SurfaceCard>
        ) : null}
      </SurfaceCard>
    </ScrollView>
  );
}

// =============================================================================
// 单卡设置主页面
// =============================================================================

type PendingLeaveAction =
  | { type: 'back' }
  | { type: 'tab'; target: CardSettingsTab }
  | { type: 'refactor' };

export default function CardSettingsScreen() {
  const { colors, radii, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const queryClient = useQueryClient();
  const params = useLocalSearchParams<{ cardId?: string; tab?: string }>();
  const setArchitectEntryPreset = useUIStore((s) => s.setArchitectEntryPreset);

  const cardId = typeof params.cardId === 'string' ? params.cardId : '';

  const initialTab: CardSettingsTab =
    params.tab === 'state' ||
    params.tab === 'trigger' ||
    params.tab === 'heartbeat' ||
    params.tab === 'dream'
      ? params.tab
      : 'slots';

  const [activeTab, setActiveTab] = useState<CardSettingsTab>(initialTab);
  const [sectionDirty, setSectionDirty] = useState(false);
  const [pendingAction, setPendingAction] =
    useState<PendingLeaveAction | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  useEffect(() => {
    setActiveTab(initialTab);
    setSectionDirty(false);
    setPendingAction(null);
    setDeleteConfirmOpen(false);
  }, [cardId, initialTab]);

  const deleteCardMutation = useMutation({
    mutationFn: (target: CardRecord) => deleteCard(target.id),
    onSuccess: (_res, target) => {
      setDeleteConfirmOpen(false);
      setSectionDirty(false);
      setPendingAction(null);
      cleanupDeletedCardState(queryClient, target.id);
      toast.success(`已彻底删除角色卡「${target.name}」`);
      router.replace('/(drawer)' as Href);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除角色卡失败');
    },
  });

  // 优先从 cards 列表缓存获取首帧数据，同时请求 getCard 同步最新状态
  const cachedCard = useMemo(() => {
    const list = queryClient.getQueryData<CardRecord[]>(queryKeys.cards);
    return list?.find((c) => c.id === cardId);
  }, [queryClient, cardId]);

  const {
    data: card,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: queryKeys.card(cardId),
    queryFn: () => getCard(cardId),
    enabled: Boolean(cardId),
    initialData: cachedCard,
    staleTime: 10_000,
  });

  const handleDirtyChange = useCallback((dirty: boolean) => {
    setSectionDirty(dirty);
  }, []);

  const executeLeaveAction = (action: PendingLeaveAction) => {
    setPendingAction(null);
    setSectionDirty(false);
    if (action.type === 'tab') {
      setActiveTab(action.target);
    } else if (action.type === 'refactor') {
      if (cardId) {
        setArchitectEntryPreset({ mode: 'refactor', cardId });
        router.push('/(drawer)/architect' as Href);
      }
    } else if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(drawer)' as Href);
    }
  };

  const requestAction = (action: PendingLeaveAction) => {
    if (action.type === 'tab' && action.target === activeTab) {
      return;
    }
    if (sectionDirty) {
      setPendingAction(action);
      return;
    }
    executeLeaveAction(action);
  };

  return (
    <View
      testID="card-settings-screen"
      style={[styles.screen, { backgroundColor: colors.background }]}
    >
      {/* 顶部安全区栏：返回 + 角色信息 + 构建师改造快捷按钮 */}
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
          testID="card-settings-back-btn"
          accessibilityRole="button"
          accessibilityLabel="返回上一页"
          hitSlop={touchTarget.hitSlop}
          onPress={() => requestAction({ type: 'back' })}
          style={({ pressed }) => [
            styles.backBtn,
            {
              backgroundColor: pressed ? colors.surfaceActive : 'transparent',
              borderRadius: radii.pill,
            },
          ]}
        >
          <ArrowLeft size={20} color={colors.foreground} />
        </Pressable>

        <View style={styles.headerCardInfo}>
          {card ? (
            <AuthImage
              mediaId={card.avatar_media_id}
              fallbackText={card.name}
              borderRadius={16}
              style={{ width: 32, height: 32 }}
            />
          ) : null}
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text
              numberOfLines={1}
              style={{
                fontSize: 15.5,
                fontWeight: '600',
                color: colors.foreground,
              }}
            >
              {card ? card.name : '单卡设置'}
            </Text>
            {card ? (
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 11,
                  fontFamily: 'monospace',
                  color: colors.foregroundMuted,
                }}
              >
                {card.id}
              </Text>
            ) : null}
          </View>
        </View>

        {card ? (
          <View style={styles.topActions}>
            <Pressable
              testID="card-settings-refactor-btn"
              accessibilityRole="button"
              accessibilityLabel="进入角色卡构建师改造此卡"
              onPress={() => requestAction({ type: 'refactor' })}
              style={({ pressed }) => [
                styles.refactorBtn,
                {
                  backgroundColor: pressed
                    ? colors.surfaceActive
                    : colors.accentSoft,
                  borderColor: colors.accent,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Wand2 size={14} color={colors.accent} />
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '600',
                  color: colors.accent,
                }}
              >
                改造
              </Text>
            </Pressable>

            <Pressable
              testID="card-settings-delete-btn"
              accessibilityRole="button"
              accessibilityLabel={`删除角色卡 ${card.name}`}
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
                setDeleteConfirmOpen(true);
              }}
              hitSlop={touchTarget.hitSlop}
              style={({ pressed }) => [
                styles.deleteBtn,
                {
                  backgroundColor: pressed
                    ? colors.dangerSoft
                    : colors.background,
                  borderColor: colors.danger,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Trash2 size={15} color={colors.danger} />
            </Pressable>
          </View>
        ) : null}
      </View>

      {/* 顶部横滑 5 个胶囊页签 */}
      <View
        style={[
          styles.tabBarWrap,
          {
            backgroundColor: colors.card,
            borderBottomColor: colors.borderSubtle,
          },
        ]}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tabBarScroll}
        >
          {CARD_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <Pressable
                key={tab.id}
                testID={tab.testID}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                accessibilityLabel={tab.label}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  requestAction({ type: 'tab', target: tab.id });
                }}
                style={[
                  styles.capsuleTab,
                  {
                    backgroundColor: active
                      ? colors.accentSoft
                      : colors.background,
                    borderColor: active ? colors.accent : colors.border,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Icon
                  size={14}
                  color={active ? colors.accent : colors.foregroundMuted}
                />
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: active ? '600' : '500',
                    color: active ? colors.accent : colors.foregroundMuted,
                  }}
                >
                  {tab.label}
                </Text>
                {active && sectionDirty ? (
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      backgroundColor: colors.directorWarn,
                    }}
                  />
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {/* 主体内容区 */}
      <View style={styles.body}>
        {isLoading && !card ? (
          <LoadingSpinner fullScreen label="正在加载角色卡配置..." />
        ) : error && !card ? (
          <EmptyState
            title="加载角色卡配置失败"
            description={
              error instanceof Error ? error.message : '未找到该角色卡配置'
            }
            actionLabel="重新加载"
            onAction={() => void refetch()}
          />
        ) : !card ? (
          <EmptyState
            title="未找到对应的角色卡"
            description="该角色卡可能已被移除，请返回角色列表刷新。"
          />
        ) : (
          <>
            {activeTab === 'slots' ? (
              <ScrollView
                style={styles.tabScroll}
                contentContainerStyle={styles.tabContent}
                showsVerticalScrollIndicator={false}
              >
                <Text
                  style={{
                    fontSize: 12.5,
                    lineHeight: 18,
                    color: colors.foregroundMuted,
                    marginBottom: 4,
                  }}
                >
                  默认全部 6 个单卡槽位跟随全局配置；你可以仅覆写个别槽位，保存后下一轮对话热生效。
                </Text>
                <ModelSlotSelector
                  mode="card"
                  scopeId={card.id}
                  onDirtyChange={handleDirtyChange}
                  onGoProviders={() =>
                    router.push('/(drawer)/settings?tab=providers' as Href)
                  }
                />
              </ScrollView>
            ) : null}

            {activeTab === 'state' ? (
              <StateTrackingSection
                card={card}
                onDirtyChange={handleDirtyChange}
                onJumpSlots={() => setActiveTab('slots')}
                onOpenWorkspace={() =>
                  router.push(`/(drawer)/workspace/${card.id}` as Href)
                }
              />
            ) : null}

            {activeTab === 'trigger' ? (
              <DirectorTriggerSection
                card={card}
                onDirtyChange={handleDirtyChange}
              />
            ) : null}

            {activeTab === 'heartbeat' ? (
              <HeartbeatConfigSection
                card={card}
                onDirtyChange={handleDirtyChange}
              />
            ) : null}

            {activeTab === 'dream' ? (
              <DreamAndCompactSection
                card={card}
                onDirtyChange={handleDirtyChange}
              />
            ) : null}
          </>
        )}
      </View>

      {/* 删除角色卡高危二次确认弹窗 */}
      <ConfirmDialog
        testID="card-settings-delete-dialog"
        visible={deleteConfirmOpen && Boolean(card)}
        destructive
        title={card ? `确认永久删除角色卡「${card.name}」？` : '确认删除角色卡？'}
        description={
          card
            ? `标识：${card.id}。此操作将彻底删除该角色卡的全部历史对话、记忆与世界书文件、结构化状态、关联媒体与待执行定时任务，且无法撤销（若关联酒馆画廊原卡归档，原卡文件会被保留）。`
            : undefined
        }
        confirmLabel="确认永久删除"
        cancelLabel="取消"
        loading={deleteCardMutation.isPending}
        onCancel={() => {
          if (!deleteCardMutation.isPending) {
            setDeleteConfirmOpen(false);
          }
        }}
        onConfirm={() => {
          if (card) {
            deleteCardMutation.mutate(card);
          }
        }}
      />

      {/* 未保存改动拦截弹窗 */}
      <ConfirmDialog
        visible={pendingAction !== null}
        destructive
        title="存在未保存的修改"
        description={
          pendingAction?.type === 'refactor'
            ? '当前分组有尚未保存的配置更改，进入角色卡构建师改造将丢失这些修改，确定放弃吗？'
            : pendingAction?.type === 'back'
              ? '当前分组有尚未保存的配置更改，离开页面将丢失这些修改，确定放弃吗？'
              : '当前分组有尚未保存的配置更改，切换页签将丢失这些修改，确定放弃吗？'
        }
        confirmLabel="放弃更改"
        cancelLabel="继续编辑"
        onCancel={() => setPendingAction(null)}
        onConfirm={() => {
          if (pendingAction) {
            executeLeaveAction(pendingAction);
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
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    gap: 8,
  },
  backBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerCardInfo: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minWidth: 0,
  },
  topActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  refactorBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  deleteBtn: {
    width: 34,
    height: 34,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabBarWrap: {
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  tabBarScroll: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
  },
  capsuleTab: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 13,
    paddingVertical: 8,
  },
  body: {
    flex: 1,
  },
  tabScroll: {
    flex: 1,
  },
  tabContent: {
    padding: 16,
    paddingBottom: 36,
    gap: 14,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  subLabel: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  cardDesc: {
    marginTop: 3,
    fontSize: 12,
    lineHeight: 17,
  },
  sectionHeaderBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  statBox: {
    width: '48.2%',
    borderWidth: 1,
    padding: 10,
  },
  tagsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  btnRow: {
    flexDirection: 'row',
    gap: 10,
  },
  twoColRow: {
    flexDirection: 'row',
    gap: 10,
  },
  optionCard: {
    flex: 1,
    borderWidth: 1,
    padding: 12,
  },
  inlineAddRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  removableChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingLeft: 10,
    paddingRight: 6,
    paddingVertical: 5,
  },
  presetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  presetChip: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  overrideBox: {
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  miniStepGroup: {
    flexDirection: 'row',
    gap: 6,
  },
  miniStepBtn: {
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  stepBtn: {
    width: 40,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
