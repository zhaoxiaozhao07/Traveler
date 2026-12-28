import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import * as Switch from '@radix-ui/react-switch';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  Activity,
  AlertTriangle,
  Archive,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Film,
  HeartPulse,
  Image as ImageIcon,
  Layers,
  Loader2,
  MoonStar,
  PanelRightOpen,
  Play,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import {
  deleteCard,
  exportCardBackupBlob,
  getAgentPinnedPrompts,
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
import { AuthImage } from '@/components/common/AuthImage';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { CardStylePresetSection } from '@/components/settings/CardStylePresetSection';
import { ModelSlotSelector } from '@/components/settings/ModelSlotSelector';
import { cleanupDeletedCardState } from '@/lib/cardCleanup';
import {
  cn,
  cronToTime,
  formatTokenCount,
  getInitials,
  isValidHHMM,
  timeToCron,
} from '@/lib/utils';
import { useUIStore, type CardSettingsTab } from '@/stores/useUIStore';

// =============================================================================
// 类型与常量
// =============================================================================

export interface CardSettingsDrawerProps {
  cards: CardRecord[];
}

type CardSettingsSection = CardSettingsTab;

const SECTION_TABS: ReadonlyArray<{
  id: CardSettingsSection;
  label: string;
  icon: typeof Cpu;
}> = [
  { id: 'slots', label: '模型覆写', icon: Cpu },
  { id: 'state', label: '叙事与状态', icon: Activity },
  { id: 'trigger', label: '导演触发', icon: Film },
  { id: 'heartbeat', label: '主动心跳', icon: HeartPulse },
  { id: 'dream', label: '做梦与压缩', icon: MoonStar },
];

const DAILY_CRON_RE = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;

/**
 * 标准 5 段 Cron 各字段范围定义（分 时 日 月 周，周允许 0 与 7 表示周日）。
 */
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

/**
 * 严格校验标准 5 段 Cron 表达式（分 时 日 月 周）：
 * - 每段支持逗号列表（禁止空项）；
 * - 每项支持 `*`、单值 `a`、范围 `a-b`，及可选正整数步长 `/n`；
 * - 校验各字段取值范围与起止顺序，返回错误提示字符串，合法返回 null。
 */
function validateFivePartCron(expr: string): string | null {
  const trimmed = expr.trim();
  if (!trimmed) {
    return '请输入 5 段标准 Cron 表达式';
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    return 'Cron 表达式必须由空格分隔为恰好 5 段（分 时 日 月 周）';
  }

  for (let i = 0; i < 5; i += 1) {
    const field = parts[i];
    const spec = CRON_FIELD_SPECS[i];
    const listItems = field.split(',');
    for (const item of listItems) {
      if (!item) {
        return `${spec.name}字段存在空的逗号分隔项`;
      }
      const stepParts = item.split('/');
      if (stepParts.length > 2) {
        return `${spec.name}字段「${item}」包含多余的步长斜杠`;
      }
      const base = stepParts[0];
      const stepRaw = stepParts[1];
      if (!base) {
        return `${spec.name}字段「${item}」缺少基准表达式`;
      }
      if (stepRaw !== undefined) {
        if (!/^\d+$/.test(stepRaw)) {
          return `${spec.name}字段步长「${stepRaw}」必须为正整数`;
        }
        const step = Number.parseInt(stepRaw, 10);
        if (step < 1 || step > spec.max - spec.min + 1) {
          return `${spec.name}字段步长必须在 1 ~ ${spec.max - spec.min + 1} 之间`;
        }
      }

      if (base === '*') {
        continue;
      }

      const rangeMatch = /^(\d+)-(\d+)$/.exec(base);
      if (rangeMatch) {
        const start = Number.parseInt(rangeMatch[1], 10);
        const end = Number.parseInt(rangeMatch[2], 10);
        if (start < spec.min || start > spec.max || end < spec.min || end > spec.max) {
          return `${spec.name}字段范围「${base}」超出允许范围（${spec.min} ~ ${spec.max}）`;
        }
        if (start > end) {
          return `${spec.name}字段范围「${base}」起始值不能大于结束值`;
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

/**
 * 校验整数字符串文本输入，返回解析后的整数或错误提示（不实时夹断，提交时统一校验）。
 */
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

/**
 * 计算单卡压缩比例的全局默认浮点值（0.5 ~ 1.0）。
 */
function resolveGlobalCompactRatio(
  runtimeDefault: number | undefined,
  card: CardRecord,
): number {
  const raw =
    runtimeDefault ??
    (card.compact_ratio === null ? card.effective_compact_ratio : undefined) ??
    0.9;
  return Number.isFinite(raw) ? Math.min(1, Math.max(0.5, raw)) : 0.9;
}

function ratioToPercentInt(ratio: number): number {
  return Math.round(Math.min(1, Math.max(0.5, ratio)) * 100);
}

function validateRegexPattern(pattern: string): string | null {
  try {
    new RegExp(pattern);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : '正则表达式语法不合法';
  }
}

function DrawerSwitch({
  checked,
  onCheckedChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel: string;
}) {
  return (
    <Switch.Root
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
      className={cn(
        'relative inline-flex h-5.5 w-10 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--border-subtle)]',
      )}
    >
      <Switch.Thumb
        className={cn(
          'pointer-events-none block h-4 w-4 rounded-full bg-white shadow transition-transform',
          checked ? 'translate-x-5' : 'translate-x-0.5',
        )}
      />
    </Switch.Root>
  );
}

// =============================================================================
// 分组 1.5：状态追踪（StateAgent）开关与状态快照概览
// =============================================================================

function StateTrackingSection({
  card,
  onDirtyChange,
  onJumpToSlots,
  onOpenStateDrawer,
}: {
  card: CardRecord;
  onDirtyChange?: (dirty: boolean) => void;
  onJumpToSlots: () => void;
  onOpenStateDrawer: () => void;
}) {
  const queryClient = useQueryClient();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const currentEnabled = card.state_config?.enabled ?? true;
  const [optimisticEnabled, setOptimisticEnabled] = useState<boolean>(currentEnabled);
  const currentPinnedEnabled = card.use_pinned_system_prompts ?? true;
  const [optimisticPinnedEnabled, setOptimisticPinnedEnabled] = useState<boolean>(
    currentPinnedEnabled,
  );
  const currentPlayerAssistEnabled = card.player_assist_config?.enabled ?? false;
  const currentRecentTurnsWindow =
    card.player_assist_config?.recent_turns_window ?? 6;
  const currentLengthPreset: PlayerAssistLengthPreset =
    card.player_assist_config?.length_preset ?? 'medium';
  const currentMinChars = card.player_assist_config?.min_chars ?? 120;
  const currentMaxChars = card.player_assist_config?.max_chars ?? 260;
  const currentStyleHint = card.player_assist_config?.style_hint ?? '';
  const currentFollowPlayerLength =
    card.player_assist_config?.follow_player_length ?? false;
  const [optimisticPlayerAssistEnabled, setOptimisticPlayerAssistEnabled] =
    useState<boolean>(currentPlayerAssistEnabled);
  const [optimisticRecentTurnsWindow, setOptimisticRecentTurnsWindow] =
    useState<number>(currentRecentTurnsWindow);
  const [optimisticLengthPreset, setOptimisticLengthPreset] =
    useState<PlayerAssistLengthPreset>(currentLengthPreset);
  const [minCharsInput, setMinCharsInput] = useState<string>(
    String(currentMinChars),
  );
  const [maxCharsInput, setMaxCharsInput] = useState<string>(
    String(currentMaxChars),
  );
  const [assistStyleHintInput, setAssistStyleHintInput] =
    useState<string>(currentStyleHint);
  const [optimisticFollowLength, setOptimisticFollowLength] = useState<boolean>(
    currentFollowPlayerLength,
  );

  // 单卡生图 MCP 自动化配置状态
  const currentImgMode: ImageGenMode = card.image_gen_config?.mode ?? 'auto';
  const currentImgStylePrompt = card.image_gen_config?.style_prompt ?? '';
  const currentImgPreferredTool = card.image_gen_config?.preferred_tool ?? '';
  const currentImgCooldownTurns =
    card.image_gen_config?.cooldown_turns ?? null;
  const currentImgEnforceFallback =
    card.image_gen_config?.enforce_fallback ?? true;
  const currentImgRefSource: ReferenceImageSource =
    card.image_gen_config?.reference_image_source ?? 'none';
  const currentImgRefMediaId =
    card.image_gen_config?.reference_media_id ?? null;
  const currentImgRefUrl = card.image_gen_config?.reference_image_url ?? '';
  const currentImgRefParam = card.image_gen_config?.reference_image_param ?? '';
  const currentImgRefStrength =
    card.image_gen_config?.reference_strength ?? null;

  const [optimisticImgMode, setOptimisticImgMode] =
    useState<ImageGenMode>(currentImgMode);
  const [imgStylePromptInput, setImgStylePromptInput] = useState<string>(
    currentImgStylePrompt,
  );
  const [imgPreferredToolInput, setImgPreferredToolInput] = useState<string>(
    currentImgPreferredTool,
  );
  const [optimisticImgCooldown, setOptimisticImgCooldown] = useState<
    number | null
  >(currentImgCooldownTurns);
  const [optimisticImgFallback, setOptimisticImgFallback] = useState<boolean>(
    currentImgEnforceFallback,
  );
  const [optimisticImgRefSource, setOptimisticImgRefSource] =
    useState<ReferenceImageSource>(currentImgRefSource);
  const [imgRefUrlInput, setImgRefUrlInput] =
    useState<string>(currentImgRefUrl);
  const [imgRefParamInput, setImgRefParamInput] =
    useState<string>(currentImgRefParam);
  const [imgRefStrengthInput, setImgRefStrengthInput] = useState<string>(
    currentImgRefStrength !== null && currentImgRefStrength !== undefined
      ? String(currentImgRefStrength)
      : '',
  );
  const [refUrlPreviewBroken, setRefUrlPreviewBroken] = useState(false);
  const refImageFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setOptimisticEnabled(currentEnabled);
  }, [card.id, currentEnabled]);

  useEffect(() => {
    setOptimisticPinnedEnabled(currentPinnedEnabled);
  }, [card.id, currentPinnedEnabled]);

  useEffect(() => {
    setOptimisticPlayerAssistEnabled(currentPlayerAssistEnabled);
    setOptimisticRecentTurnsWindow(currentRecentTurnsWindow);
    setOptimisticLengthPreset(currentLengthPreset);
    setMinCharsInput(String(currentMinChars));
    setMaxCharsInput(String(currentMaxChars));
    setAssistStyleHintInput(currentStyleHint);
    setOptimisticFollowLength(currentFollowPlayerLength);
  }, [
    card.id,
    currentFollowPlayerLength,
    currentLengthPreset,
    currentMaxChars,
    currentMinChars,
    currentPlayerAssistEnabled,
    currentRecentTurnsWindow,
    currentStyleHint,
  ]);

  useEffect(() => {
    setOptimisticImgMode(currentImgMode);
    setImgStylePromptInput(currentImgStylePrompt);
    setImgPreferredToolInput(currentImgPreferredTool);
    setOptimisticImgCooldown(currentImgCooldownTurns);
    setOptimisticImgFallback(currentImgEnforceFallback);
    setOptimisticImgRefSource(currentImgRefSource);
    setImgRefUrlInput(currentImgRefUrl);
    setImgRefParamInput(currentImgRefParam);
    setImgRefStrengthInput(
      currentImgRefStrength !== null && currentImgRefStrength !== undefined
        ? String(currentImgRefStrength)
        : '',
    );
    setRefUrlPreviewBroken(false);
  }, [
    card.id,
    currentImgCooldownTurns,
    currentImgEnforceFallback,
    currentImgMode,
    currentImgPreferredTool,
    currentImgRefParam,
    currentImgRefSource,
    currentImgRefStrength,
    currentImgRefUrl,
    currentImgStylePrompt,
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
        toast.success(
          `生图 MCP 已恢复在线（可用工具：${status.online_tools.map((t) => t.raw_name).join('、')}）`,
        );
      } else {
        toast.info('生图 MCP 当前仍未上线，服务启动后会自动恢复');
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '探测生图 MCP 状态失败');
    },
  });

  const { data: stateData, isLoading: loadingState } = useQuery({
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
    mutationFn: (enabled: boolean) =>
      patchCardConfig(card.id, { state_config: { enabled } }),
    onMutate: (enabled) => {
      setOptimisticEnabled(enabled);
    },
    onSuccess: (updatedCard, enabled) => {
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) => (item.id === updatedCard.id ? updatedCard : item)),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: queryKeys.card(card.id) });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.cardStatePrefix(card.id),
      });
      toast.success(
        enabled
          ? '已开启状态追踪（StateAgent），下一轮对话后生效'
          : '已关闭状态追踪（StateAgent），对话将暂停自动结算状态',
      );
    },
    onError: (err) => {
      setOptimisticEnabled(currentEnabled);
      toast.error(err instanceof Error ? err.message : '更新状态追踪开关失败');
    },
  });

  const togglePinnedPromptsMutation = useMutation({
    mutationFn: (enabled: boolean) =>
      patchCardConfig(card.id, { use_pinned_system_prompts: enabled }),
    onMutate: (enabled) => {
      setOptimisticPinnedEnabled(enabled);
    },
    onSuccess: (updatedCard, enabled) => {
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) => (item.id === updatedCard.id ? updatedCard : item)),
      );
      queryClient.setQueryData(queryKeys.card(updatedCard.id), updatedCard);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(
        enabled
          ? '已开启全局置顶系统提示词，本卡对话与后台 Agent 将前置全局置顶提示词'
          : '已关闭全局置顶系统提示词，本卡仅使用角色卡自身提示词',
      );
    },
    onError: (err) => {
      setOptimisticPinnedEnabled(currentPinnedEnabled);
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
        setOptimisticPlayerAssistEnabled(patch.enabled);
      }
      if (patch.recent_turns_window !== undefined) {
        setOptimisticRecentTurnsWindow(patch.recent_turns_window);
      }
      if (patch.length_preset !== undefined) {
        setOptimisticLengthPreset(patch.length_preset);
      }
      if (patch.follow_player_length !== undefined) {
        setOptimisticFollowLength(patch.follow_player_length);
      }
    },
    onSuccess: (updatedCard, patch) => {
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) => (item.id === updatedCard.id ? updatedCard : item)),
      );
      queryClient.setQueryData(queryKeys.card(updatedCard.id), updatedCard);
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
            ? '已开启兼顾历史回复字数密度'
            : '已关闭历史短篇幅模仿，将严格按目标档位生成',
        );
      }
    },
    onError: (err) => {
      setOptimisticPlayerAssistEnabled(currentPlayerAssistEnabled);
      setOptimisticRecentTurnsWindow(currentRecentTurnsWindow);
      setOptimisticLengthPreset(currentLengthPreset);
      setOptimisticFollowLength(currentFollowPlayerLength);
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
        setOptimisticImgMode(patch.mode);
      }
      if (patch.cooldown_turns !== undefined) {
        setOptimisticImgCooldown(patch.cooldown_turns);
      }
      if (patch.enforce_fallback !== undefined) {
        setOptimisticImgFallback(patch.enforce_fallback);
      }
      if (patch.reference_image_source !== undefined) {
        setOptimisticImgRefSource(patch.reference_image_source);
      }
    },
    onSuccess: (updatedCard, patch) => {
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) => (item.id === updatedCard.id ? updatedCard : item)),
      );
      queryClient.setQueryData(queryKeys.card(updatedCard.id), updatedCard);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      if (patch.mode !== undefined) {
        const label =
          patch.mode === 'every_turn'
            ? '每轮伴随生图（仅工具在线时生效）'
            : patch.mode === 'off'
              ? '已关闭本卡生图'
              : '按需自动生图';
        toast.success(`已切换插画模式：${label}`);
      } else if (patch.style_prompt !== undefined) {
        toast.success('已保存固定画风与视觉约束（不破坏前缀缓存）');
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
            : '已恢复自动识别工具参考图参数',
        );
      } else if (patch.reference_strength !== undefined) {
        toast.success(
          patch.reference_strength !== null
            ? `已保存参考图权重：${patch.reference_strength}`
            : '已恢复服务端默认参考图权重',
        );
      } else if (patch.reference_image_source !== undefined) {
        const srcLabelMap: Record<ReferenceImageSource, string> = {
          none: '不使用固定参考图',
          avatar: '复用当前角色卡头像',
          media: '使用本地上传参考图',
          url: '使用外部图像链接',
        };
        toast.success(
          `参考图来源已切换：${srcLabelMap[patch.reference_image_source]}`,
        );
      }
    },
    onError: (err) => {
      setOptimisticImgMode(currentImgMode);
      setOptimisticImgCooldown(currentImgCooldownTurns);
      setOptimisticImgFallback(currentImgEnforceFallback);
      setOptimisticImgRefSource(currentImgRefSource);
      toast.error(err instanceof Error ? err.message : '更新自动生图配置失败');
    },
  });

  const refMediaUploadMutation = useMutation({
    mutationFn: async (file: File) => {
      const asset = await uploadMedia(card.id, file);
      return patchCardConfig(card.id, {
        image_gen_config: {
          reference_image_source: 'media',
          reference_media_id: asset.id,
        },
      });
    },
    onSuccess: (updatedCard) => {
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) => (item.id === updatedCard.id ? updatedCard : item)),
      );
      queryClient.setQueryData(queryKeys.card(updatedCard.id), updatedCard);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: ['media'] });
      toast.success('已上传并绑定固定参考图');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '上传参考图失败');
    },
  });

  const hasEffectiveRefImage = useMemo(() => {
    if (optimisticImgRefSource === 'avatar') {
      return Boolean(card.avatar_media_id);
    }
    if (optimisticImgRefSource === 'media') {
      return Boolean(currentImgRefMediaId);
    }
    if (optimisticImgRefSource === 'url') {
      return Boolean(currentImgRefUrl.trim());
    }
    return false;
  }, [
    card.avatar_media_id,
    currentImgRefMediaId,
    currentImgRefUrl,
    optimisticImgRefSource,
  ]);

  const selectedOnlineImageTool = useMemo(() => {
    if (!imgPreferredToolInput || !imageMcpStatus?.online_tools) {
      return null;
    }
    return (
      imageMcpStatus.online_tools.find(
        (t) =>
          t.exposed_name === imgPreferredToolInput ||
          t.raw_name === imgPreferredToolInput,
      ) ?? null
    );
  }, [imageMcpStatus?.online_tools, imgPreferredToolInput]);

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
      !imgRefParamInput.trim(),
  );

  const handleSaveRefStrength = () => {
    const raw = imgRefStrengthInput.trim();
    if (!raw) {
      imageGenMutation.mutate({ reference_strength: null });
      return;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      toast.error('参考图权重必须为 0 到 100 之间的有效数字');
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
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);
  const [cardNameInput, setCardNameInput] = useState(card.name);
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

  const savedPlayerName = card.player_name ?? contract?.player.name ?? '用户';
  const isBasicInfoDirty =
    cardNameInput.trim() !== card.name ||
    (playerNameInput.trim() || '用户') !== savedPlayerName ||
    playerBriefInput.trim() !== (card.player_brief ?? '').trim();

  useEffect(() => {
    onDirtyChange?.(isBasicInfoDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isBasicInfoDirty, onDirtyChange]);

  const renameCardMutation = useMutation({
    mutationFn: (name: string) => patchCardConfig(card.id, { name }),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((c) => (c.id === updated.id ? updated : c)),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(`已将角色卡名称修改为「${updated.name}」`);
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : '修改角色卡名称失败'),
  });

  const avatarMutation = useMutation({
    mutationFn: async (file: File | null) => {
      if (file === null) {
        return patchCardConfig(card.id, { avatar_media_id: null });
      }
      const asset = await uploadMedia(card.id, file);
      return patchCardConfig(card.id, { avatar_media_id: asset.id });
    },
    onSuccess: (updated, file) => {
      queryClient.setQueryData(queryKeys.card(updated.id), updated);
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((c) => (c.id === updated.id ? updated : c)),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: ['media'] });
      toast.success(file ? '角色头像已更换' : '已清除角色头像');
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : '更新角色头像失败'),
  });

  const handleExportSingleCard = async () => {
    if (exportingCardZip) {
      return;
    }
    setExportingCardZip(true);
    try {
      const blob = await exportCardBackupBlob(card.id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      anchor.href = url;
      anchor.download = `traveler-card-${card.name}-${stamp}.zip`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast.success(`已导出角色卡「${card.name}」整包备份`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '导出角色卡失败');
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.cardState(updated.id) });
      void queryClient.invalidateQueries({ queryKey: ['cards', updated.id, 'files'] });
      toast.success(`已将玩家姓名（{{user}}）更新为「${updated.role_contract.player.name}」`);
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
      void queryClient.invalidateQueries({ queryKey: ['cards', updated.id, 'files'] });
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
  const fieldCount = stateData?.schema?.fields?.length ?? 0;
  const pinnedCount =
    stateData?.schema?.fields?.filter((field) => field.pinned).length ?? 0;

  return (
    <div className="space-y-4 pb-[env(safe-area-inset-bottom)]">
      {/* 基础资料：角色卡名称、头像更换与整包导出 */}
      <section className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
            基础资料与备份
          </h3>
          <button
            type="button"
            disabled={exportingCardZip}
            onClick={() => void handleExportSingleCard()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            {exportingCardZip ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Archive className="h-3.5 w-3.5 text-[var(--accent)]" />
            )}
            <span>导出整包备份</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3.5">
          <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]">
            {card.avatar_media_id ? (
              <AuthImage
                mediaId={card.avatar_media_id}
                alt={card.name}
                compact
                className="h-full w-full"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-base font-semibold text-[var(--accent)]">
                {getInitials(card.name)}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={avatarFileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) {
                  avatarMutation.mutate(file);
                }
              }}
            />
            <button
              type="button"
              disabled={avatarMutation.isPending}
              onClick={() => avatarFileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              {avatarMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Camera className="h-3.5 w-3.5 text-[var(--accent)]" />
              )}
              <span>更换头像</span>
            </button>
            {card.avatar_media_id && (
              <button
                type="button"
                disabled={avatarMutation.isPending}
                onClick={() => avatarMutation.mutate(null)}
                className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--danger)] disabled:opacity-50"
              >
                清除头像
              </button>
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor={`card-display-name-${card.id}`}
            className="text-xs font-medium text-[var(--text-primary)]"
          >
            角色卡显示名称
          </label>
          <div className="flex items-center gap-2">
            <input
              id={`card-display-name-${card.id}`}
              type="text"
              value={cardNameInput}
              onChange={(e) => setCardNameInput(e.target.value)}
              maxLength={64}
              placeholder="输入角色卡名称"
              className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            <button
              type="button"
              disabled={
                renameCardMutation.isPending ||
                !cardNameInput.trim() ||
                cardNameInput.trim() === card.name
              }
              onClick={() => renameCardMutation.mutate(cardNameInput.trim())}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45 dark:text-[#131314]"
            >
              {renameCardMutation.isPending && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              <span>保存名称</span>
            </button>
          </div>
        </div>
      </section>

      <section className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <h3 className="text-sm font-semibold text-[var(--text-primary)]">叙事视角与角色</h3>
        <div className="flex flex-wrap gap-1.5" aria-label="旁白人称">
          {modes.map(([id, label]) => {
            const active = contract?.narrative.mode === id;
            return (
              <button key={id} type="button" aria-pressed={active}
                disabled={active || changeMode.isPending} onClick={() => changeMode.mutate(id)}
                className={cn('rounded-lg px-3 py-2 text-xs font-medium transition-colors', active
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]')}>
                {label}
              </button>
            );
          })}
        </div>
        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor={`card-player-name-${card.id}`}
              className="text-xs font-medium text-[var(--text-primary)]"
            >
              玩家姓名（{'{{user}}'}）
            </label>
            <span className="text-[11px] text-[var(--text-secondary)]">
              同步更新 card.yaml、USER.md 与当前状态
            </span>
          </div>
          <div className="flex items-center gap-2">
            <input
              id={`card-player-name-${card.id}`}
              type="text"
              value={playerNameInput}
              onChange={(e) => setPlayerNameInput(e.target.value)}
              placeholder="留空默认「用户」"
              maxLength={64}
              className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            <button
              type="button"
              disabled={
                changePlayerName.isPending ||
                (playerNameInput.trim() || '用户') ===
                  (card.player_name ?? contract?.player.name ?? '用户')
              }
              onClick={() =>
                changePlayerName.mutate(playerNameInput.trim() || '用户')
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45 dark:text-[#131314]"
            >
              {changePlayerName.isPending && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              <span>保存</span>
            </button>
          </div>
        </div>
        <div className="space-y-1 text-xs leading-relaxed text-[var(--text-secondary)]">
          {contract ? <>
            <p>玩家 · {contract.player.name} {contract.player.identity}</p>
            {contract.cast.map((m) => <p key={m.id}>
              {m.role === 'protagonist' ? '主角' : '配角'} · {m.name}
              {m.id === contract.narrative.viewpoint_character_id ? '（视角人物）' : ''}
              {m.aliases.length > 0 ? ` · ${m.aliases.join('、')}` : ''}
            </p>)}
          </> : <p>旧版卡尚无人物阵容。可使用构建师补齐角色与玩家身份。</p>}
          <p>只切换旁白，不改变角色对白。修改阵容或开场白请使用「二次改造」。</p>
        </div>

        {/* 面向玩家的开局背景简报（player_brief） */}
        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor={`card-player-brief-${card.id}`}
              className="text-xs font-medium text-[var(--text-primary)]"
            >
              玩家前情背景（默认折叠展示）
            </label>
            <span className="text-[11px] text-[var(--text-secondary)]">
              仅玩家与幕后导演可见，绝不发送给前台演员
            </span>
          </div>
          <textarea
            id={`card-player-brief-${card.id}`}
            rows={5}
            value={playerBriefInput}
            onChange={(e) => setPlayerBriefInput(e.target.value)}
            placeholder="支持简洁 Markdown：交代你的来历、当前身份与现实处境、已知人物与开放方向（留空则聊天页不显示前情背景折叠条）"
            maxLength={3000}
            className="w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[11px] text-[var(--text-secondary)]">
              {playerBriefInput.trim().length} / 3000 字
            </span>
            <button
              type="button"
              disabled={
                savePlayerBrief.isPending ||
                playerBriefInput.trim() === (card.player_brief ?? '').trim()
              }
              onClick={() => savePlayerBrief.mutate(playerBriefInput)}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45 dark:text-[#131314]"
            >
              {savePlayerBrief.isPending && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              <span>保存背景</span>
            </button>
          </div>
        </div>
      </section>
      {/* 酒馆文风预设单卡配置与局部覆写 */}
      <CardStylePresetSection
        card={card}
        pinnedMainPromptChars={(globalPinnedPromptsData?.prompts?.main ?? '').trim().length}
        pinnedPromptsEnabled={optimisticPinnedEnabled}
        onDisablePinnedPrompts={() => togglePinnedPromptsMutation.mutate(false)}
      />

      {/* 全局置顶系统提示词单卡开关 */}
      <div className="flex items-start justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-[var(--text-primary)]">
              全局置顶系统提示词
            </span>
            <span
              className={cn(
                'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
                optimisticPinnedEnabled && configuredGlobalPinnedCount !== 0
                  ? 'bg-[var(--success-bg)] text-[var(--success)]'
                  : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
              )}
            >
              {!optimisticPinnedEnabled
                ? '已关闭'
                : configuredGlobalPinnedCount === 0
                  ? '全局未配置'
                  : '已开启'}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
            开启后，本角色卡调用各 Agent（演员、导演、状态结算、记忆等）时会自动前置全局设置中的置顶系统提示词；关闭后，本卡仅使用角色卡自身设定与协议提示词，不受全局置顶提示词影响。切换后下一轮对话会重新计算一次前缀缓存。
          </p>
          {optimisticPinnedEnabled && configuredGlobalPinnedCount === 0 && (
            <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
              当前全局设置中尚未填写卡内 Agent 置顶系统提示词，开启此开关暂不会附加额外文本。
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          {togglePinnedPromptsMutation.isPending && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
          )}
          <DrawerSwitch
            checked={optimisticPinnedEnabled}
            disabled={togglePinnedPromptsMutation.isPending}
            onCheckedChange={(checked) => togglePinnedPromptsMutation.mutate(checked)}
            ariaLabel="启用全局置顶系统提示词"
          />
        </div>
      </div>

      {/* 玩家输入预测（输入框骰子代笔）总开关 */}
      <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-[var(--text-primary)]">
                玩家输入预测（骰子代笔）
              </span>
              <span
                className={cn(
                  'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
                  optimisticPlayerAssistEnabled
                    ? 'bg-[var(--success-bg)] text-[var(--success)]'
                    : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                )}
              >
                {optimisticPlayerAssistEnabled ? '已开启' : '已关闭'}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
              开启后在聊天输入框控制栏显示骰子按钮，结合前情背景、历史摘要与近期完整对话，以纯玩家已知视角帮你预测或扩写下一句回复（支持在模型分工中单独指定 <span className="font-mono">player</span> 槽位，未配置时自动回退主模型）。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2 pt-0.5">
            {playerAssistMutation.isPending && (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
            )}
            <DrawerSwitch
              checked={optimisticPlayerAssistEnabled}
              disabled={playerAssistMutation.isPending}
              onCheckedChange={(checked) =>
                playerAssistMutation.mutate({ enabled: checked })
              }
              ariaLabel="玩家输入预测（骰子代笔）开关"
            />
          </div>
        </div>

        {optimisticPlayerAssistEnabled && (
          <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
            {/* 默认篇幅档位 */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--text-primary)]">
                  默认生成篇幅档位
                </span>
                <span className="text-[11px] text-[var(--text-secondary)]">
                  扩写时若原草稿更长会自动抬升上限防缩水
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['short', '简短 (50~120字)'],
                    ['medium', '适中 (120~260字)'],
                    ['long', '详细 (260~500字)'],
                    ['custom', '自定义'],
                  ] as const
                ).map(([presetId, label]) => {
                  const active = optimisticLengthPreset === presetId;
                  return (
                    <button
                      key={presetId}
                      type="button"
                      aria-pressed={active}
                      disabled={playerAssistMutation.isPending}
                      onClick={() => {
                        if (presetId === 'custom') {
                          setOptimisticLengthPreset('custom');
                        } else if (!active) {
                          playerAssistMutation.mutate({
                            length_preset: presetId,
                          });
                        }
                      }}
                      className={cn(
                        'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors',
                        active
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            {optimisticLengthPreset === 'custom' && (
              <div className="flex flex-wrap items-end gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-2.5">
                <div className="w-24">
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    最小字数
                  </label>
                  <input
                    type="number"
                    min={20}
                    max={1500}
                    value={minCharsInput}
                    onChange={(e) => setMinCharsInput(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <span className="pb-1.5 text-xs text-[var(--text-secondary)]">
                  ~
                </span>
                <div className="w-24">
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    最大字数
                  </label>
                  <input
                    type="number"
                    min={40}
                    max={2000}
                    value={maxCharsInput}
                    onChange={(e) => setMaxCharsInput(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <button
                  type="button"
                  disabled={playerAssistMutation.isPending}
                  onClick={handleSaveCustomAssistLength}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-45 dark:text-[#131314]"
                >
                  保存区间
                </button>
              </div>
            )}

            {/* 代笔风格补充要求 */}
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--text-primary)]">
                帮写师文风与细节要求（可选）
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={assistStyleHintInput}
                  onChange={(e) => setAssistStyleHintInput(e.target.value)}
                  maxLength={500}
                  placeholder="例如：多写神态动作与细腻内心活动，口语自然不书面化"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  disabled={
                    playerAssistMutation.isPending ||
                    assistStyleHintInput.trim() === currentStyleHint.trim()
                  }
                  onClick={() =>
                    playerAssistMutation.mutate({
                      style_hint: assistStyleHintInput.trim(),
                    })
                  }
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-45 dark:text-[#131314]"
                >
                  保存
                </button>
              </div>
            </div>

            {/* 近期完整对话窗口 */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-[var(--text-secondary)]">
                近期完整对话窗口（更早轮次看压缩摘要与过渡摘录）
              </span>
              <div className="flex flex-wrap gap-1.5">
                {([4, 6, 8, 12] as const).map((turnsCount) => {
                  const active = optimisticRecentTurnsWindow === turnsCount;
                  return (
                    <button
                      key={turnsCount}
                      type="button"
                      aria-pressed={active}
                      disabled={active || playerAssistMutation.isPending}
                      onClick={() =>
                        playerAssistMutation.mutate({
                          recent_turns_window: turnsCount,
                        })
                      }
                      className={cn(
                        'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors',
                        active
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      最近 {turnsCount} 轮
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 是否模仿历史短回复字数密度 */}
            <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  兼顾玩家历史回复字数密度
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  默认关闭，避免平时随手发的短句把帮写师篇幅越拖越短。
                </div>
              </div>
              <DrawerSwitch
                checked={optimisticFollowLength}
                disabled={playerAssistMutation.isPending}
                onCheckedChange={(checked) =>
                  playerAssistMutation.mutate({ follow_player_length: checked })
                }
                ariaLabel="兼顾玩家历史回复字数密度"
              />
            </div>
          </div>
        )}
      </div>

      {/* 自动插画生成（生图 MCP）单卡策略配置 */}
      <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <ImageIcon className="h-4 w-4 text-[var(--accent)]" />
              <span className="text-sm font-semibold text-[var(--text-primary)]">
                自动插画生成（生图 MCP）
              </span>
              {imageMcpStatus && (
                <span
                  className={cn(
                    'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
                    imageMcpStatus.state === 'online'
                      ? 'bg-[var(--success-bg)] text-[var(--success)]'
                      : imageMcpStatus.state === 'standby'
                        ? 'bg-[var(--warning-bg)] text-[var(--warning)]'
                        : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                  )}
                >
                  {imageMcpStatus.state === 'online'
                    ? `工具在线 (${imageMcpStatus.online_tools.length})`
                    : imageMcpStatus.state === 'standby'
                      ? '服务离线 · 待机探活中'
                      : imageMcpStatus.state === 'disabled'
                        ? 'MCP 已停用'
                        : '未配置生图 MCP'}
                </span>
              )}
            </div>
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
              配置持久化画风与自动调用策略；指令仅动态附着在当前轮次末尾，不破坏长对话前缀缓存。生图服务临时关闭时自动静默降级为纯文本对话，重启后自动恢复。
            </p>
          </div>
          {imageMcpStatus?.state === 'standby' && (
            <button
              type="button"
              disabled={probeImageMcpMutation.isPending}
              onClick={() => probeImageMcpMutation.mutate()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              {probeImageMcpMutation.isPending ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3 text-[var(--accent)]" />
              )}
              <span>立即探活</span>
            </button>
          )}
        </div>

        {/* 模式切换 */}
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              ['off', '关闭生图'],
              ['auto', '按需自动'],
              ['every_turn', '每轮伴随生图'],
            ] as const
          ).map(([modeId, label]) => {
            const active = optimisticImgMode === modeId;
            return (
              <button
                key={modeId}
                type="button"
                aria-pressed={active}
                disabled={active || imageGenMutation.isPending}
                onClick={() => imageGenMutation.mutate({ mode: modeId })}
                className={cn(
                  'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                  active
                    ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                )}
              >
                {label}
              </button>
            );
          })}
        </div>

        {optimisticImgMode !== 'off' && (
          <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
            {/* 固定画风与视觉约束 */}
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--text-primary)]">
                固定画风与画面约束（免去每轮重复描述）
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={imgStylePromptInput}
                  onChange={(e) => setImgStylePromptInput(e.target.value)}
                  maxLength={600}
                  placeholder="例如：半写实风格，细腻光影，人物外貌与当前场景服饰保持一致"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  disabled={
                    imageGenMutation.isPending ||
                    imgStylePromptInput.trim() === currentImgStylePrompt.trim()
                  }
                  onClick={() =>
                    imageGenMutation.mutate({
                      style_prompt: imgStylePromptInput.trim(),
                    })
                  }
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-45 dark:text-[#131314]"
                >
                  保存
                </button>
              </div>
            </div>

            {/* 优先工具与生图间隔 */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-xs font-medium text-[var(--text-primary)]">
                  优先调用工具
                </label>
                <div className="flex items-center gap-1.5">
                  <select
                    value={imgPreferredToolInput}
                    disabled={imageGenMutation.isPending}
                    onChange={(e) => {
                      const val = e.target.value;
                      setImgPreferredToolInput(val);
                      imageGenMutation.mutate({
                        preferred_tool: val ? val : null,
                      });
                    }}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  >
                    <option value="">
                      {hasEffectiveRefImage
                        ? '自动优先图生图工具'
                        : '自动优先文生图工具'}
                    </option>
                    {imageMcpStatus?.online_tools.map((t) => (
                      <option key={t.exposed_name} value={t.exposed_name}>
                        {t.exposed_name}
                        {t.supports_reference_image ? '（支持参考图）' : ''}
                      </option>
                    ))}
                    {imgPreferredToolInput &&
                      !imageMcpStatus?.online_tools.some(
                        (t) => t.exposed_name === imgPreferredToolInput,
                      ) && (
                        <option value={imgPreferredToolInput}>
                          {imgPreferredToolInput}（当前离线）
                        </option>
                      )}
                  </select>
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-xs font-medium text-[var(--text-primary)]">
                  生图间隔轮次
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      [
                        null,
                        optimisticImgMode === 'every_turn'
                          ? '默认每轮'
                          : '全局冷却',
                      ],
                      [0, '不冷却'],
                      [2, '每2轮'],
                      [3, '每3轮'],
                    ] as ReadonlyArray<[number | null, string]>
                  ).map(([val, label]) => {
                    const active = optimisticImgCooldown === val;
                    return (
                      <button
                        key={String(val)}
                        type="button"
                        aria-pressed={active}
                        disabled={active || imageGenMutation.isPending}
                        onClick={() =>
                          imageGenMutation.mutate({ cooldown_turns: val })
                        }
                        className={cn(
                          'rounded-lg px-2 py-1 text-xs font-medium transition-colors',
                          active
                            ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                            : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* 固定参考图（图生图风格一致性） */}
            <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3">
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  固定参考图（图生图风格与人物一致性）
                </div>
                <div className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  开启后系统将在后台调用图生图工具时自动注入固定参考图（本地图片自动转 Base64，外部链接直传），不占对话上下文且不污染工具记录。
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['none', '不使用'],
                    ['avatar', '角色头像'],
                    ['media', '上传图片'],
                    ['url', '图片链接'],
                  ] as ReadonlyArray<[ReferenceImageSource, string]>
                ).map(([srcId, label]) => {
                  const active = optimisticImgRefSource === srcId;
                  return (
                    <button
                      key={srcId}
                      type="button"
                      aria-pressed={active}
                      disabled={active || imageGenMutation.isPending}
                      onClick={() =>
                        imageGenMutation.mutate({
                          reference_image_source: srcId,
                        })
                      }
                      className={cn(
                        'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors',
                        active
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              {optimisticImgRefSource === 'avatar' && (
                <div className="flex items-center gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  {card.avatar_media_id ? (
                    <>
                      <AuthImage
                        mediaId={card.avatar_media_id}
                        alt="角色头像参考图"
                        className="h-14 w-14 shrink-0 rounded-lg border border-[var(--border-subtle)] object-cover"
                      />
                      <div className="min-w-0 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                        已绑定当前角色卡头像作为固定参考图，后续在上方更换头像时会自动同步生效。
                      </div>
                    </>
                  ) : (
                    <div className="text-[11px] leading-relaxed text-[var(--warning)]">
                      当前角色卡尚未上传头像，请先在上方基础信息中上传头像，或切换为“上传图片 / 图片链接”；未设置头像时将自动回退为文生图。
                    </div>
                  )}
                </div>
              )}

              {optimisticImgRefSource === 'media' && (
                <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <input
                    ref={refImageFileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) {
                        refMediaUploadMutation.mutate(file);
                      }
                    }}
                  />
                  {currentImgRefMediaId ? (
                    <div className="flex flex-wrap items-center gap-3">
                      <AuthImage
                        mediaId={currentImgRefMediaId}
                        alt="已上传参考图"
                        className="h-16 w-16 shrink-0 rounded-lg border border-[var(--border-subtle)] object-cover"
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
                          媒体 ID: {currentImgRefMediaId}
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={refMediaUploadMutation.isPending}
                            onClick={() =>
                              refImageFileInputRef.current?.click()
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                          >
                            {refMediaUploadMutation.isPending ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Camera className="h-3 w-3" />
                            )}
                            <span>更换图片</span>
                          </button>
                          <button
                            type="button"
                            disabled={imageGenMutation.isPending}
                            onClick={() =>
                              imageGenMutation.mutate({
                                reference_image_source: 'none',
                                reference_media_id: null,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>清除并停用</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        支持 PNG、JPEG、WEBP、GIF 格式图片（单张上限 20MB）。
                      </span>
                      <button
                        type="button"
                        disabled={refMediaUploadMutation.isPending}
                        onClick={() => refImageFileInputRef.current?.click()}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50 dark:text-[#131314]"
                      >
                        {refMediaUploadMutation.isPending ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <ImageIcon className="h-3.5 w-3.5" />
                        )}
                        <span>上传参考图片</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {optimisticImgRefSource === 'url' && (
                <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="flex items-center gap-2">
                    <input
                      type="url"
                      value={imgRefUrlInput}
                      onChange={(e) => setImgRefUrlInput(e.target.value)}
                      maxLength={2048}
                      placeholder="https://example.com/character-reference.png"
                      className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                    <button
                      type="button"
                      disabled={
                        imageGenMutation.isPending ||
                        imgRefUrlInput.trim() === currentImgRefUrl.trim()
                      }
                      onClick={() =>
                        imageGenMutation.mutate({
                          reference_image_source: 'url',
                          reference_image_url: imgRefUrlInput.trim(),
                        })
                      }
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-45 dark:text-[#131314]"
                    >
                      保存
                    </button>
                  </div>
                  {currentImgRefUrl.trim() && (
                    <div className="flex items-center gap-3 pt-1">
                      {!refUrlPreviewBroken ? (
                        <img
                          src={currentImgRefUrl}
                          alt="外部参考图预览"
                          referrerPolicy="no-referrer"
                          onError={() => setRefUrlPreviewBroken(true)}
                          className="h-14 w-14 shrink-0 rounded-lg border border-[var(--border-subtle)] object-cover"
                        />
                      ) : (
                        <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[10px] text-[var(--text-secondary)]">
                          无法预览
                        </div>
                      )}
                      <div className="min-w-0 flex-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                        {refUrlPreviewBroken
                          ? '浏览器预览加载失败（可能受防盗链限制），不影响服务端向生图 MCP 传递该链接。'
                          : '已绑定公网参考图链接，生图时将自动注入目标图生图工具。'}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {optimisticImgRefSource !== 'none' && (
                <div className="grid grid-cols-1 gap-2.5 border-t border-[var(--border-subtle)] pt-2.5 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-[var(--text-primary)]">
                      参考图参数名（可选覆写）
                    </label>
                    <select
                      value={imgRefParamInput}
                      disabled={imageGenMutation.isPending}
                      onChange={(e) => {
                        const val = e.target.value;
                        setImgRefParamInput(val);
                        imageGenMutation.mutate({
                          reference_image_param: val ? val : null,
                        });
                      }}
                      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    >
                      <option value="">自动匹配工具 Schema</option>
                      {availableRefParams.map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                      {imgRefParamInput &&
                        !availableRefParams.includes(imgRefParamInput) && (
                          <option value={imgRefParamInput}>
                            {imgRefParamInput}（自定义）
                          </option>
                        )}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-[var(--text-primary)]">
                      参考图权重（可选，0~100）
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step={0.1}
                        value={imgRefStrengthInput}
                        onChange={(e) => setImgRefStrengthInput(e.target.value)}
                        placeholder="留空使用服务端默认"
                        className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                      <button
                        type="button"
                        disabled={
                          imageGenMutation.isPending ||
                          imgRefStrengthInput.trim() ===
                            (currentImgRefStrength !== null &&
                            currentImgRefStrength !== undefined
                              ? String(currentImgRefStrength)
                              : '')
                        }
                        onClick={handleSaveRefStrength}
                        className="inline-flex shrink-0 items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
                      >
                        保存
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {showToolRefMismatchHint && (
                <div className="flex items-start gap-1.5 rounded-lg border border-[var(--warning)]/30 bg-[var(--warning-bg)] px-2.5 py-2 text-[11px] text-[var(--warning)]">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    当前选中的优先工具未检测到参考图参数，建议切换为“自动优先图生图工具”或选择带“支持参考图”标注的工具。
                  </span>
                </div>
              )}
            </div>

            {/* 漏调后台异步补图兜底（支持每轮生图及按需模式下玩家显式求图漏调兜底） */}
            <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  漏调后台异步补图兜底
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  当每轮伴随生图或玩家在对话中明确求图，但主模型因长对话纯文惯性漏调生图工具时，后台自动调用模型结合角色外貌、当前状态与剧情上下文提炼画面提示词异步补图（绝不直发小说原文）。
                </div>
              </div>
              <DrawerSwitch
                checked={optimisticImgFallback}
                disabled={imageGenMutation.isPending}
                onCheckedChange={(checked) =>
                  imageGenMutation.mutate({ enforce_fallback: checked })
                }
                ariaLabel="漏调后台异步补图兜底"
              />
            </div>
          </div>
        )}
      </div>

      {/* 状态追踪（StateAgent）总开关 */}
      <div className="flex items-start justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-[var(--text-primary)]">
              状态追踪（StateAgent）
            </span>
            <span
              className={cn(
                'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
                optimisticEnabled
                  ? 'bg-[var(--success-bg)] text-[var(--success)]'
                  : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
              )}
            >
              {optimisticEnabled ? '已开启' : '已关闭'}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
            开启后，若该角色卡存在合法的 <span className="font-mono">State/schema.json</span>，每轮主对话完成吐字后将由低延迟状态结算器自动计算好感、位置、物品等结构化变动并随隐式 Git 提交一并存档。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          {toggleMutation.isPending && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
          )}
          <DrawerSwitch
            checked={optimisticEnabled}
            disabled={toggleMutation.isPending}
            onCheckedChange={(checked) => toggleMutation.mutate(checked)}
            ariaLabel="状态追踪（StateAgent）开关"
          />
        </div>
      </div>

      {/* 当前卡片状态 Schema 概览 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            当前状态模板概览
          </div>
          {loadingState && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
          )}
        </div>

        {stateData?.has_schema && stateData.schema ? (
          <div className="mt-2.5 space-y-2.5">
            <div className="flex flex-wrap gap-2 text-xs text-[var(--text-secondary)]">
              <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1">
                可见字段：<strong className="font-mono text-[var(--text-primary)]">{fieldCount}</strong> 项
              </span>
              <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1">
                顶栏置顶：<strong className="font-mono text-[var(--text-primary)]">{pinnedCount}</strong> 项
              </span>
              <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1">
                最近结算：
                <strong className="font-mono text-[var(--text-primary)]">
                  {stateData.current && stateData.current.last_turn_index > 0
                    ? `第 ${stateData.current.last_turn_index} 轮`
                    : '初始基线'}
                </strong>
              </span>
            </div>
            <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
              运行态数值 <span className="font-mono">State/current.json</span> 由状态引擎维护，重生成或回退时会恢复对应的状态快照。
            </p>
          </div>
        ) : (
          <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
            当前角色卡尚未检测到有效的 <span className="font-mono">State/schema.json</span>。即使开关处于开启状态，在添加状态模板前也不会触发额外模型调用。
          </p>
        )}

        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={onJumpToSlots}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
            配置状态结算模型（state 槽位）
          </button>

          {stateData?.has_schema && (
            <button
              type="button"
              onClick={onOpenStateDrawer}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              <PanelRightOpen className="h-3.5 w-3.5 text-[var(--accent)]" />
              打开右侧状态面板
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// =============================================================================
// 分组 2：导演触发策略表单
// =============================================================================

const PACING_STYLE_OPTIONS: ReadonlyArray<{
  value: PacingStyle;
  title: string;
  desc: string;
  recCooldown: number;
}> = [
  {
    value: 'slice_of_life',
    title: '纯日常陪伴',
    desc: '不强塞外部危机，偏重 VIBE 氛围与生活层次',
    recCooldown: 4,
  },
  {
    value: 'slow_burn',
    title: '慢热治愈',
    desc: '冲突后充分留出治愈冷却期，错峰轻推主线',
    recCooldown: 3,
  },
  {
    value: 'balanced',
    title: '均衡推进',
    desc: '兼顾日常呼吸感与剧情张力推进（默认）',
    recCooldown: 2,
  },
  {
    value: 'fast_paced',
    title: '强剧情快节奏',
    desc: '紧凑事件链与高频场景转折，减少空转',
    recCooldown: 1,
  },
];

const triggerFormSchema = z
  .object({
    mode: z.enum(['fixed', 'random']),
    min_turns_text: z.string(),
    max_turns_text: z.string(),
    pacing_style: z.enum(['slice_of_life', 'slow_burn', 'balanced', 'fast_paced']),
    min_event_cooldown_text: z.string(),
    keywords: z.array(z.string()),
    regexes: z.array(z.string()).refine(
      (list) => list.every((pat) => validateRegexPattern(pat) === null),
      '存在语法不合法的正则表达式，请移除后重试',
    ),
    state_watch_fields: z.array(z.string()),
    retain_director_notes: z.boolean(),
  })
  .superRefine((data, ctx) => {
    const minParsed = parseStrictInt(data.min_turns_text, '最小间隔轮次', 1, 100);
    if (!minParsed.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: minParsed.message,
        path: ['min_turns_text'],
      });
    }
    if (data.mode === 'random') {
      const maxParsed = parseStrictInt(data.max_turns_text, '最大间隔轮次', 1, 100);
      if (!maxParsed.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: maxParsed.message,
          path: ['max_turns_text'],
        });
      } else if (minParsed.ok && maxParsed.value < minParsed.value) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '最大轮次必须大于或等于最小轮次',
          path: ['max_turns_text'],
        });
      }
    }
    const cdParsed = parseStrictInt(data.min_event_cooldown_text, '事件最小冷却轮数', 0, 20);
    if (!cdParsed.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: cdParsed.message,
        path: ['min_event_cooldown_text'],
      });
    }
  });

type TriggerFormValues = z.infer<typeof triggerFormSchema>;

function buildTriggerFormDefaults(card: CardRecord): TriggerFormValues {
  return {
    mode: card.trigger_config.mode,
    min_turns_text: String(card.trigger_config.min_turns),
    max_turns_text: String(card.trigger_config.max_turns),
    pacing_style: card.trigger_config.pacing_style ?? 'balanced',
    min_event_cooldown_text: String(card.trigger_config.min_event_cooldown ?? 2),
    keywords: card.trigger_config.keywords ?? [],
    regexes: card.trigger_config.regexes ?? [],
    state_watch_fields: card.trigger_config.state_watch_fields ?? [],
    retain_director_notes: card.retain_director_notes,
  };
}

function DirectorTriggerSection({
  card,
  onDirtyChange,
}: {
  card: CardRecord;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [keywordInput, setKeywordInput] = useState('');
  const [regexInput, setRegexInput] = useState('');
  const [regexError, setRegexError] = useState<string | null>(null);
  const [watchFieldInput, setWatchFieldInput] = useState('');
  const lastCardIdRef = useRef<string>(card.id);
  const isDirtyRef = useRef<boolean>(false);

  const { data: stateSchemaData } = useQuery({
    queryKey: queryKeys.cardState(card.id, true),
    queryFn: () => getCardState(card.id, true),
    staleTime: 15_000,
  });

  const {
    register,
    control,
    handleSubmit,
    reset,
    watch,
    setValue,
    formState: { errors, isDirty, isSubmitting },
  } = useForm<TriggerFormValues>({
    resolver: zodResolver(triggerFormSchema),
    defaultValues: buildTriggerFormDefaults(card),
  });

  isDirtyRef.current = isDirty;

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  // 仅在切换角色卡或当前无未保存修改时，用服务端最新数据同步表单，防止后台刷新冲掉草稿
  useEffect(() => {
    const isCardSwitched = lastCardIdRef.current !== card.id;
    if (isCardSwitched || !isDirtyRef.current) {
      lastCardIdRef.current = card.id;
      reset(buildTriggerFormDefaults(card));
      if (isCardSwitched) {
        setKeywordInput('');
        setRegexInput('');
        setRegexError(null);
        setWatchFieldInput('');
      }
    }
  }, [card, reset]);

  const mode = watch('mode');
  const pacingStyle = watch('pacing_style');
  const keywords = watch('keywords');
  const regexes = watch('regexes');
  const stateWatchFields = watch('state_watch_fields');

  const handleToggleWatchField = (fieldKey: string) => {
    const next = stateWatchFields.includes(fieldKey)
      ? stateWatchFields.filter((item) => item !== fieldKey)
      : [...stateWatchFields, fieldKey];
    setValue('state_watch_fields', next, { shouldDirty: true, shouldValidate: true });
  };

  const handleAddWatchField = () => {
    const tokens = watchFieldInput
      .split(/[,，\s\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) {
      return;
    }
    const merged = Array.from(new Set([...stateWatchFields, ...tokens]));
    setValue('state_watch_fields', merged, { shouldDirty: true, shouldValidate: true });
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
    const merged = Array.from(new Set([...keywords, ...tokens]));
    setValue('keywords', merged, { shouldDirty: true, shouldValidate: true });
    setKeywordInput('');
  };

  const handleRemoveKeyword = (target: string) => {
    setValue(
      'keywords',
      keywords.filter((item) => item !== target),
      { shouldDirty: true, shouldValidate: true },
    );
  };

  const handleAddRegex = () => {
    const trimmed = regexInput.trim();
    if (!trimmed) {
      return;
    }
    const errMsg = validateRegexPattern(trimmed);
    if (errMsg) {
      setRegexError(`正则表达式无效：${errMsg}`);
      return;
    }
    setRegexError(null);
    if (!regexes.includes(trimmed)) {
      setValue('regexes', [...regexes, trimmed], {
        shouldDirty: true,
        shouldValidate: true,
      });
    }
    setRegexInput('');
  };

  const handleRemoveRegex = (target: string) => {
    setValue(
      'regexes',
      regexes.filter((item) => item !== target),
      { shouldDirty: true, shouldValidate: true },
    );
  };

  const onSubmit = async (values: TriggerFormValues) => {
    try {
      const minTurns = Number.parseInt(values.min_turns_text.trim(), 10);
      const parsedMax =
        values.mode === 'fixed'
          ? minTurns
          : Number.parseInt(values.max_turns_text.trim(), 10);
      const normalizedMax =
        values.mode === 'fixed' ? minTurns : Math.max(minTurns, parsedMax);
      const cooldown = Number.parseInt(values.min_event_cooldown_text.trim(), 10);

      await patchCardConfig(card.id, {
        trigger_config: {
          mode: values.mode,
          min_turns: minTurns,
          max_turns: normalizedMax,
          pacing_style: values.pacing_style,
          min_event_cooldown: cooldown,
          keywords: values.keywords,
          regexes: values.regexes,
          state_watch_fields: values.state_watch_fields,
          watch_rules: card.trigger_config.watch_rules ?? [],
        },
        retain_director_notes: values.retain_director_notes,
      });
      reset({
        ...values,
        min_turns_text: String(minTurns),
        max_turns_text: String(normalizedMax),
        min_event_cooldown_text: String(cooldown),
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success('导演触发策略已保存');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存导演触发策略失败');
    }
  };

  const schemaFields = stateSchemaData?.schema?.fields ?? [];

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      {/* 节奏风格预设与事件冷却门禁 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          剧情节奏档位与事件冷却（pacing_style / min_event_cooldown）
        </div>
        <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
          控制幕后导演的推进节奏；事件冷却期内自动抑制普通关键词与轮次连发，防止剧情推得过快。
        </p>

        <div className="mt-3 grid grid-cols-2 gap-2">
          {PACING_STYLE_OPTIONS.map((opt) => {
            const active = pacingStyle === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  setValue('pacing_style', opt.value, {
                    shouldDirty: true,
                    shouldValidate: true,
                  });
                }}
                className={cn(
                  'rounded-xl border p-2.5 text-left transition-all',
                  active
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35 ring-1 ring-[var(--accent)]/30'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
                )}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                    {opt.title}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                    推荐冷却 {opt.recCooldown} 轮
                  </span>
                </div>
                <div className="mt-0.5 text-[11px] leading-snug text-[var(--text-secondary)]">
                  {opt.desc}
                </div>
              </button>
            );
          })}
        </div>

        <div className="mt-3.5 max-w-xs">
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            事件后最小冷却轮数（0 ~ 20，0 表示关闭冷却）
          </label>
          <input
            type="text"
            inputMode="numeric"
            {...register('min_event_cooldown_text')}
            placeholder="默认 2（慢热建议 3）"
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          {errors.min_event_cooldown_text && (
            <p className="mt-1 text-xs text-[var(--danger)]">
              {errors.min_event_cooldown_text.message}
            </p>
          )}
        </div>
      </div>

      {/* 状态变化触发字段 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          状态变化自动触发字段（state_watch_fields）
        </div>
        <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
          当以下状态字段在上轮发生实质变更（如跨城、切场景、人物入场或关键进度推进）时，零成本确定性唤醒导演（穿透普通冷却）。
        </p>

        {schemaFields.length > 0 && (
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {schemaFields.map((fld) => {
              const selected = stateWatchFields.includes(fld.key);
              return (
                <button
                  key={fld.key}
                  type="button"
                  onClick={() => handleToggleWatchField(fld.key)}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] transition-colors',
                    selected
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)]/45 font-medium text-[var(--accent)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  )}
                >
                  <span>{fld.label}</span>
                  <span className="font-mono text-[10px] opacity-75">{fld.key}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="mt-2.5 flex gap-2">
          <input
            type="text"
            value={watchFieldInput}
            onChange={(e) => setWatchFieldInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddWatchField();
              }
            }}
            placeholder="手动输入字段 key（如 world_city, world_scene）"
            className="min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="button"
            onClick={handleAddWatchField}
            className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            添加
          </button>
        </div>

        {stateWatchFields.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {stateWatchFields.map((fk) => (
              <span
                key={fk}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--accent)]/40 bg-[var(--accent-soft)]/25 px-2.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
              >
                {fk}
                <button
                  type="button"
                  onClick={() => handleToggleWatchField(fk)}
                  aria-label={`移除监控字段 ${fk}`}
                  className="rounded-full p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--danger)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 触发模式单选 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          常规唤醒周期模式
        </div>
        <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
          当前已累计距上次导演运行 {card.turns_since_back} 轮（下次阈值：第 {card.next_back_threshold} 轮）。
        </p>

        <div className="mt-3 grid grid-cols-2 gap-2.5">
          {[
            {
              value: 'fixed' as const,
              title: '固定轮次触发',
              desc: '每经过固定 N 轮唤醒一次幕后导演',
            },
            {
              value: 'random' as const,
              title: '随机区间触发',
              desc: '在最小~最大轮次之间随机抽样触发，节奏更自然',
            },
          ].map((opt) => {
            const active = mode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() =>
                  setValue('mode', opt.value, {
                    shouldDirty: true,
                    shouldValidate: true,
                  })
                }
                className={cn(
                  'rounded-xl border p-3 text-left transition-all',
                  active
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35 ring-1 ring-[var(--accent)]/30'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
                )}
              >
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {opt.title}
                </div>
                <div className="mt-1 text-[11px] leading-snug text-[var(--text-secondary)]">
                  {opt.desc}
                </div>
              </button>
            );
          })}
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {mode === 'fixed' ? '固定间隔轮次' : '最小间隔轮次（min_turns）'}
            </label>
            <input
              type="text"
              inputMode="numeric"
              {...register('min_turns_text')}
              placeholder="1 ~ 100"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
            {errors.min_turns_text && (
              <p className="mt-1 text-xs text-[var(--danger)]">
                {errors.min_turns_text.message}
              </p>
            )}
          </div>

          {mode === 'random' && (
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                最大间隔轮次（max_turns）
              </label>
              <input
                type="text"
                inputMode="numeric"
                {...register('max_turns_text')}
                placeholder="1 ~ 100"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.max_turns_text && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.max_turns_text.message}
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 关键词触发列表 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          关键词立即触发（keywords）
        </div>
        <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
          用户发言命中任意关键词时立即唤醒幕后导演（支持回车或逗号批量添加）。
        </p>

        <div className="mt-2.5 flex gap-2">
          <input
            type="text"
            value={keywordInput}
            onChange={(e) => setKeywordInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddKeyword();
              }
            }}
            placeholder="例如：真相、秘密、离开、告白"
            className="min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="button"
            onClick={handleAddKeyword}
            className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            添加
          </button>
        </div>

        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {keywords.length === 0 ? (
            <span className="text-[11px] text-[var(--text-secondary)]/80">
              尚未设置触发关键词
            </span>
          ) : (
            keywords.map((kw) => (
              <span
                key={kw}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-xs text-[var(--text-primary)]"
              >
                {kw}
                <button
                  type="button"
                  onClick={() => handleRemoveKeyword(kw)}
                  aria-label={`移除关键词 ${kw}`}
                  className="rounded-full p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--danger)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))
          )}
        </div>
      </div>

      {/* 正则规则触发列表 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          正则表达式触发（regexes）
        </div>
        <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
          高级剧情转折检测，添加前会自动校验正则表达式语法合法性。
        </p>

        <div className="mt-2.5 flex gap-2">
          <input
            type="text"
            value={regexInput}
            onChange={(e) => {
              setRegexInput(e.target.value);
              if (regexError) {
                setRegexError(null);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddRegex();
              }
            }}
            placeholder="例如：(第[一二三四五六七八九十]+天|突然.*出现)"
            className="min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="button"
            onClick={handleAddRegex}
            className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            添加
          </button>
        </div>

        {regexError && (
          <p className="mt-1.5 text-xs text-[var(--danger)]">{regexError}</p>
        )}
        {errors.regexes && (
          <p className="mt-1.5 text-xs text-[var(--danger)]">
            {errors.regexes.message}
          </p>
        )}

        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {regexes.length === 0 ? (
            <span className="text-[11px] text-[var(--text-secondary)]/80">
              尚未设置正则规则
            </span>
          ) : (
            regexes.map((pat) => (
              <span
                key={pat}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
              >
                {pat}
                <button
                  type="button"
                  onClick={() => handleRemoveRegex(pat)}
                  aria-label={`移除正则 ${pat}`}
                  className="rounded p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--danger)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))
          )}
        </div>
      </div>

      {/* 保留历史导演笔记开关 */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div>
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            保留历史导演笔记（retain_director_notes）
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            开启后，历史轮次中的导演指导笔记会保留在上下文中供演员持续参考；关闭则仅当轮即时生效，可节省上下文 Token。
          </p>
        </div>
        <Controller
          control={control}
          name="retain_director_notes"
          render={({ field }) => (
            <DrawerSwitch
              checked={field.value}
              onCheckedChange={field.onChange}
              ariaLabel="保留历史导演笔记"
            />
          )}
        />
      </div>

      <div className="flex items-center justify-end gap-2 pt-1 pb-[env(safe-area-inset-bottom)]">
        <button
          type="submit"
          disabled={!isDirty || isSubmitting}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
        >
          {isSubmitting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          保存导演策略
        </button>
      </div>
    </form>
  );
}

// =============================================================================
// 分组 3：主动消息心跳表单
// =============================================================================

const heartbeatFormSchema = z
  .object({
    enabled: z.boolean(),
    min_idle_min_text: z.string(),
    max_idle_min_text: z.string(),
    quiet_start: z.string().refine(isValidHHMM, '请输入合法的 HH:MM 时间'),
    quiet_end: z.string().refine(isValidHHMM, '请输入合法的 HH:MM 时间'),
    max_unread_text: z.string(),
    allow_image: z.boolean(),
  })
  .superRefine((data, ctx) => {
    const minIdle = parseStrictInt(data.min_idle_min_text, '最短空闲时间（分钟）', 1, 10080);
    if (!minIdle.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: minIdle.message,
        path: ['min_idle_min_text'],
      });
    }
    const maxIdle = parseStrictInt(data.max_idle_min_text, '最长空闲时间（分钟）', 1, 20160);
    if (!maxIdle.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: maxIdle.message,
        path: ['max_idle_min_text'],
      });
    } else if (minIdle.ok && maxIdle.value < minIdle.value) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '最大空闲时间必须大于或等于最小空闲时间',
        path: ['max_idle_min_text'],
      });
    }
    const maxUnread = parseStrictInt(data.max_unread_text, '连续未读熔断上限', 1, 50);
    if (!maxUnread.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: maxUnread.message,
        path: ['max_unread_text'],
      });
    }
  });

type HeartbeatFormValues = z.infer<typeof heartbeatFormSchema>;

function buildHeartbeatFormDefaults(card: CardRecord): HeartbeatFormValues {
  return {
    enabled: card.heartbeat_config.enabled,
    min_idle_min_text: String(card.heartbeat_config.min_idle_min),
    max_idle_min_text: String(card.heartbeat_config.max_idle_min),
    quiet_start: card.heartbeat_config.quiet_start,
    quiet_end: card.heartbeat_config.quiet_end,
    max_unread_text: String(card.heartbeat_config.max_unread),
    allow_image: card.heartbeat_config.allow_image,
  };
}

function HeartbeatConfigSection({
  card,
  onDirtyChange,
}: {
  card: CardRecord;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const lastCardIdRef = useRef<string>(card.id);
  const isDirtyRef = useRef<boolean>(false);

  const {
    register,
    control,
    handleSubmit,
    reset,
    watch,
    formState: { errors, isDirty, isSubmitting },
  } = useForm<HeartbeatFormValues>({
    resolver: zodResolver(heartbeatFormSchema),
    defaultValues: buildHeartbeatFormDefaults(card),
  });

  isDirtyRef.current = isDirty;

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  // 仅在切换角色卡或当前无未保存修改时，用服务端最新数据同步表单，防止后台刷新冲掉草稿
  useEffect(() => {
    const isCardSwitched = lastCardIdRef.current !== card.id;
    if (isCardSwitched || !isDirtyRef.current) {
      lastCardIdRef.current = card.id;
      reset(buildHeartbeatFormDefaults(card));
    }
  }, [card, reset]);

  const isEnabled = watch('enabled');

  const onSubmit = async (values: HeartbeatFormValues) => {
    try {
      const minIdleMin = Number.parseInt(values.min_idle_min_text.trim(), 10);
      const maxIdleMin = Number.parseInt(values.max_idle_min_text.trim(), 10);
      const maxUnread = Number.parseInt(values.max_unread_text.trim(), 10);

      await patchCardConfig(card.id, {
        heartbeat_config: {
          enabled: values.enabled,
          min_idle_min: minIdleMin,
          max_idle_min: maxIdleMin,
          quiet_start: values.quiet_start,
          quiet_end: values.quiet_end,
          max_unread: maxUnread,
          allow_image: values.allow_image,
        },
      });
      reset({
        ...values,
        min_idle_min_text: String(minIdleMin),
        max_idle_min_text: String(maxIdleMin),
        max_unread_text: String(maxUnread),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.cards }),
        queryClient.invalidateQueries({ queryKey: queryKeys.jobs() }),
      ]);
      toast.success('主动消息心跳配置已保存并同步排期');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存主动消息心跳配置失败');
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div>
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            开启主动消息心跳
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            开启后，当你在设定空闲区间内未发言且不在勿扰时段，角色将由心跳模型评估是否主动发来一条问候或日常分享。
          </p>
        </div>
        <Controller
          control={control}
          name="enabled"
          render={({ field }) => (
            <DrawerSwitch
              checked={field.value}
              onCheckedChange={field.onChange}
              ariaLabel="开启主动消息心跳"
            />
          )}
        />
      </div>

      <div
        className={cn(
          'space-y-4 transition-opacity',
          !isEnabled && 'opacity-65',
        )}
      >
        {/* 随机空闲区间 */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            随机空闲触发区间（分钟）
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
            距离你最后一次活动后，在此时间范围内随机安排下一次心跳评估。
          </p>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                最短空闲（min_idle_min）
              </label>
              <input
                type="text"
                inputMode="numeric"
                {...register('min_idle_min_text')}
                placeholder="1 ~ 10080"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.min_idle_min_text && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.min_idle_min_text.message}
                </p>
              )}
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                最长空闲（max_idle_min）
              </label>
              <input
                type="text"
                inputMode="numeric"
                {...register('max_idle_min_text')}
                placeholder="1 ~ 20160"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.max_idle_min_text && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.max_idle_min_text.message}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* 勿扰时段 */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            夜间 / 勿扰时段
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
            勿扰时段内不会发送主动消息，支持跨午夜设置（例如 23:00 至 08:00）。
          </p>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                开始时间（quiet_start）
              </label>
              <input
                type="time"
                {...register('quiet_start')}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.quiet_start && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.quiet_start.message}
                </p>
              )}
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                结束时间（quiet_end）
              </label>
              <input
                type="time"
                {...register('quiet_end')}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.quiet_end && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.quiet_end.message}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* 连续未读熔断上限与生图开关 */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
          <div className="grid grid-cols-1 gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-semibold text-[var(--text-primary)]">
                  连续未读熔断上限（max_unread）
                </label>
                <span className="text-[11px] text-[var(--text-secondary)]">
                  当前连续未读：{card.unread_proactive_count} 条
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                当连续发送的主动消息达到此数量仍未被你回复时，自动暂停推送直至你再次发言。
              </p>
              <input
                type="text"
                inputMode="numeric"
                {...register('max_unread_text')}
                placeholder="1 ~ 50"
                className="mt-2 w-32 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.max_unread_text && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.max_unread_text.message}
                </p>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)]/70 pt-3">
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  允许主动消息附带生图（allow_image）
                </div>
                <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                  若已接入支持生图的 MCP 工具，允许角色在主动分享生活瞬间时自动附带配图。
                </p>
              </div>
              <Controller
                control={control}
                name="allow_image"
                render={({ field }) => (
                  <DrawerSwitch
                    checked={field.value}
                    onCheckedChange={field.onChange}
                    ariaLabel="允许主动消息附带生图"
                  />
                )}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 pt-1 pb-[env(safe-area-inset-bottom)]">
        <button
          type="submit"
          disabled={!isDirty || isSubmitting}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
        >
          {isSubmitting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          保存心跳配置
        </button>
      </div>
    </form>
  );
}

// =============================================================================
// 分组 4：做梦、上下文压缩与快捷运维操作
// =============================================================================

const dreamAndCompactSchema = z
  .object({
    dream_enabled: z.boolean(),
    override_schedule: z.boolean(),
    custom_cron: z.string(),
    override_compact_ratio: z.boolean(),
    compact_percent_text: z.string(),
    compact_max_tokens_text: z.string(),
  })
  .superRefine((data, ctx) => {
    if (data.override_schedule) {
      const cronErr = validateFivePartCron(data.custom_cron);
      if (cronErr) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: cronErr,
          path: ['custom_cron'],
        });
      }
    }

    if (data.override_compact_ratio) {
      const pctParsed = parseStrictInt(
        data.compact_percent_text,
        '压缩比例百分比',
        50,
        100,
      );
      if (!pctParsed.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: pctParsed.message,
          path: ['compact_percent_text'],
        });
      }
    }

    const maxTokensTrimmed = data.compact_max_tokens_text.trim();
    if (maxTokensTrimmed) {
      if (!/^\d+$/.test(maxTokensTrimmed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '留空不限，或输入大于等于 1000 的整数',
          path: ['compact_max_tokens_text'],
        });
      } else {
        const num = Number.parseInt(maxTokensTrimmed, 10);
        if (Number.isNaN(num) || num < 1000) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: '留空不限，或输入大于等于 1000 的整数',
            path: ['compact_max_tokens_text'],
          });
        }
      }
    }
  });

type DreamAndCompactFormValues = z.infer<typeof dreamAndCompactSchema>;

function buildDreamFormDefaults(
  card: CardRecord,
  globalCron: string,
  globalCompactPercent: number,
): DreamAndCompactFormValues {
  const rawCron = card.dream_config.cron_expr?.trim() || '';
  const hasCompactOverride = card.compact_ratio !== null && card.compact_ratio !== undefined;
  const compactPercent = hasCompactOverride
    ? ratioToPercentInt(card.compact_ratio as number)
    : globalCompactPercent;

  return {
    dream_enabled: card.dream_config.enabled,
    override_schedule: Boolean(rawCron),
    custom_cron: rawCron || globalCron,
    override_compact_ratio: hasCompactOverride,
    compact_percent_text: String(compactPercent),
    compact_max_tokens_text:
      card.compact_max_tokens !== null && card.compact_max_tokens !== undefined
        ? String(card.compact_max_tokens)
        : '',
  };
}

function DreamAndCompactSection({
  card,
  onDirtyChange,
}: {
  card: CardRecord;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();

  const { data: runtimeSettings } = useQuery({
    queryKey: queryKeys.runtimeSettings,
    queryFn: getRuntimeSettings,
    staleTime: 30_000,
  });

  const globalCron = runtimeSettings?.default_dream_cron ?? '0 2 * * *';
  const globalTime = cronToTime(globalCron, '02:00');
  const globalCompactRatio = resolveGlobalCompactRatio(
    runtimeSettings?.default_compact_ratio,
    card,
  );
  const globalCompactPercent = ratioToPercentInt(globalCompactRatio);

  const lastCardIdRef = useRef<string>(card.id);
  const isDirtyRef = useRef<boolean>(false);

  const [showRawCron, setShowRawCron] = useState(
    Boolean(
      card.dream_config.cron_expr &&
        !isStandardDailyCron(card.dream_config.cron_expr),
    ),
  );
  const [dreamResult, setDreamResult] = useState<DreamRunResponse | null>(null);
  const [compactResult, setCompactResult] =
    useState<CompactTriggerResponse | null>(null);

  const {
    register,
    control,
    handleSubmit,
    reset,
    watch,
    setValue,
    formState: { errors, isDirty, isSubmitting },
  } = useForm<DreamAndCompactFormValues>({
    resolver: zodResolver(dreamAndCompactSchema),
    defaultValues: buildDreamFormDefaults(card, globalCron, globalCompactPercent),
  });

  isDirtyRef.current = isDirty;

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  // 仅在切换角色卡或当前无未保存修改时，用服务端最新数据同步表单，防止后台刷新冲掉草稿
  useEffect(() => {
    const isCardSwitched = lastCardIdRef.current !== card.id;
    if (isCardSwitched || !isDirtyRef.current) {
      lastCardIdRef.current = card.id;
      const rawCron = card.dream_config.cron_expr?.trim() || '';
      reset(buildDreamFormDefaults(card, globalCron, globalCompactPercent));
      if (isCardSwitched) {
        setShowRawCron(Boolean(rawCron && !isStandardDailyCron(rawCron)));
        setDreamResult(null);
        setCompactResult(null);
      }
    }
  }, [card, globalCron, globalCompactPercent, reset]);

  const overrideSchedule = watch('override_schedule');
  const customCron = watch('custom_cron');
  const overrideCompactRatio = watch('override_compact_ratio');
  const compactPercentText = watch('compact_percent_text');

  // 仅用于每日时刻选择器与滑块展示，绝不反向夹断文本输入框
  const derivedCustomTime = useMemo(
    () => cronToTime(customCron || globalCron, '02:00'),
    [customCron, globalCron],
  );

  const sliderCompactPercent = useMemo(() => {
    const parsed = Number.parseInt(compactPercentText.trim(), 10);
    if (Number.isNaN(parsed)) {
      return globalCompactPercent;
    }
    return Math.min(100, Math.max(50, parsed));
  }, [compactPercentText, globalCompactPercent]);

  const onSubmit = async (values: DreamAndCompactFormValues) => {
    try {
      const nextCron = values.override_schedule ? values.custom_cron.trim() : null;
      const nextRatio = values.override_compact_ratio
        ? Number((Number.parseInt(values.compact_percent_text.trim(), 10) / 100).toFixed(2))
        : null;
      const trimmedMaxTokens = values.compact_max_tokens_text.trim();
      const nextMaxTokens = trimmedMaxTokens
        ? Number.parseInt(trimmedMaxTokens, 10)
        : null;

      await patchCardConfig(card.id, {
        dream_config: {
          enabled: values.dream_enabled,
          cron_expr: nextCron,
        },
        compact_ratio: nextRatio,
        compact_max_tokens: nextMaxTokens,
      });

      reset({
        dream_enabled: values.dream_enabled,
        override_schedule: values.override_schedule,
        custom_cron: nextCron ?? globalCron,
        override_compact_ratio: values.override_compact_ratio,
        compact_percent_text: values.override_compact_ratio
          ? String(Number.parseInt(values.compact_percent_text.trim(), 10))
          : String(globalCompactPercent),
        compact_max_tokens_text:
          nextMaxTokens !== null ? String(nextMaxTokens) : '',
      });

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.cards }),
        queryClient.invalidateQueries({ queryKey: queryKeys.jobs() }),
      ]);
      toast.success('做梦与上下文压缩策略已保存');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存做梦与压缩配置失败');
    }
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
        toast.info(`做梦执行结果：${res.status}${res.reason ? `（${res.reason}）` : ''}`);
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
        toast.info('当前对话轮次无需压缩或暂无可压缩的历史内容');
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '触发立即压缩失败');
    },
  });

  return (
    <div className="space-y-4 pb-[env(safe-area-inset-bottom)]">
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        {/* 单卡做梦开关与时间覆写 */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                启用单卡定时做梦（dream_config.enabled）
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                关闭后将跳过该角色的定时夜间做梦排期，但仍可随时点击下方「立即做梦」手动整理记忆。
              </p>
            </div>
            <Controller
              control={control}
              name="dream_enabled"
              render={({ field }) => (
                <DrawerSwitch
                  checked={field.value}
                  onCheckedChange={field.onChange}
                  ariaLabel="启用单卡定时做梦"
                />
              )}
            />
          </div>

          <div className="mt-4 border-t border-[var(--border-subtle)]/70 pt-3.5">
            <div className="text-xs font-medium text-[var(--text-secondary)]">
              做梦时间表来源
            </div>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() =>
                  setValue('override_schedule', false, {
                    shouldDirty: true,
                    shouldValidate: true,
                  })
                }
                className={cn(
                  'rounded-xl border p-2.5 text-left transition-all',
                  !overrideSchedule
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
                )}
              >
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  继承全局默认
                </div>
                <div className="mt-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                  当前：{isStandardDailyCron(globalCron) ? `每日 ${globalTime}` : globalCron}
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setValue('override_schedule', true, {
                    shouldDirty: true,
                    shouldValidate: true,
                  });
                  if (!customCron.trim()) {
                    setValue('custom_cron', globalCron, {
                      shouldDirty: true,
                      shouldValidate: true,
                    });
                  }
                }}
                className={cn(
                  'rounded-xl border p-2.5 text-left transition-all',
                  overrideSchedule
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
                )}
              >
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  单卡独立时间
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                  为此角色单独指定每日时刻或 Cron
                </div>
              </button>
            </div>

            {overrideSchedule && (
              <div className="mt-3 space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                      每日时刻
                    </label>
                    <input
                      type="time"
                      value={derivedCustomTime}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val) {
                          setValue('custom_cron', timeToCron(val, customCron), {
                            shouldDirty: true,
                            shouldValidate: true,
                          });
                        }
                      }}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
                      生效 Cron 表达式
                    </div>
                    <div className="font-mono text-xs text-[var(--text-primary)]">
                      {customCron}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setShowRawCron((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent)] hover:underline"
                >
                  {showRawCron ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                  {showRawCron ? '收起原始 Cron' : '自定义原始 5 段 Cron 表达式'}
                </button>

                {showRawCron && (
                  <div>
                    <input
                      type="text"
                      {...register('custom_cron')}
                      placeholder="0 2 * * *"
                      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                )}

                {errors.custom_cron && (
                  <p className="text-xs text-[var(--danger)]">
                    {errors.custom_cron.message}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>

        {/* 上下文压缩策略（支持跟随全局默认或单卡独立覆写） */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
          <div>
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              上下文压缩触发水位（compact_ratio）
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
              超过模型窗口该百分比时自动摘要早期对话轮次，默认跟随全局策略自动联动。
            </p>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={() =>
                setValue('override_compact_ratio', false, {
                  shouldDirty: true,
                  shouldValidate: true,
                })
              }
              className={cn(
                'rounded-xl border p-2.5 text-left transition-all',
                !overrideCompactRatio
                  ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
              )}
            >
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                跟随全局默认
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                当前：{globalCompactPercent}%
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                setValue('override_compact_ratio', true, {
                  shouldDirty: true,
                  shouldValidate: true,
                });
                if (!compactPercentText.trim()) {
                  setValue('compact_percent_text', String(globalCompactPercent), {
                    shouldDirty: true,
                    shouldValidate: true,
                  });
                }
              }}
              className={cn(
                'rounded-xl border p-2.5 text-left transition-all',
                overrideCompactRatio
                  ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
              )}
            >
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                单卡独立覆写
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                为此角色单独指定触发百分比（50% ~ 100%）
              </div>
            </button>
          </div>

          {overrideCompactRatio ? (
            <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                  单卡触发水位百分比（允许清空重输，提交时校验 50 ~ 100）
                </span>
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    inputMode="numeric"
                    {...register('compact_percent_text')}
                    placeholder="50 ~ 100"
                    aria-label="单卡上下文压缩百分比"
                    className="w-16 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-1 text-right font-mono text-xs font-semibold text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <span className="text-xs text-[var(--text-secondary)]">%</span>
                </div>
              </div>

              <input
                type="range"
                min={50}
                max={100}
                step={1}
                value={sliderCompactPercent}
                onChange={(e) =>
                  setValue('compact_percent_text', e.target.value, {
                    shouldDirty: true,
                    shouldValidate: true,
                  })
                }
                aria-label="单卡上下文压缩水位滑块"
                className="mt-3 h-1.5 w-full cursor-pointer accent-[var(--accent)]"
              />

              {errors.compact_percent_text && (
                <p className="mt-1.5 text-xs text-[var(--danger)]">
                  {errors.compact_percent_text.message}
                </p>
              )}
            </div>
          ) : (
            <div className="mt-3 rounded-lg bg-[var(--bg-surface-subtle)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
              当前将继承全局默认压缩水位{' '}
              <span className="font-mono font-semibold text-[var(--text-primary)]">
                {globalCompactPercent}%
              </span>
              ，在全局设置中调整默认压缩比例时此角色将自动生效。
            </div>
          )}

          <div className="mt-4 border-t border-[var(--border-subtle)]/70 pt-3.5">
            <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
              可选绝对 Token 上限（compact_max_tokens）
            </label>
            <p className="mb-2 text-[11px] text-[var(--text-secondary)]">
              留空表示完全按照模型上下文窗口 × 压缩比例自动计算；如需严格控费，可填入固定 Token 阈值（至少 1000）。
            </p>
            <input
              type="text"
              inputMode="numeric"
              {...register('compact_max_tokens_text')}
              placeholder="留空不设绝对上限（例如 64000）"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
            {errors.compact_max_tokens_text && (
              <p className="mt-1 text-xs text-[var(--danger)]">
                {errors.compact_max_tokens_text.message}
              </p>
            )}
          </div>
        </div>

        {/* 保存按钮 */}
        <div className="flex items-center justify-end">
          <button
            type="submit"
            disabled={!isDirty || isSubmitting}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
          >
            {isSubmitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            保存做梦与压缩设置
          </button>
        </div>
      </form>

      {/* 快捷运维操作区 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
          <Sparkles className="h-4 w-4 text-[var(--accent)]" />
          快捷运维操作
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
          手动触发该角色卡的即时记忆整理（做梦）或强制上下文摘要压缩，不受定时排期开关限制。
        </p>

        <div className="mt-3 flex flex-wrap gap-2.5">
          <button
            type="button"
            disabled={dreamMutation.isPending || compactMutation.isPending}
            onClick={() => dreamMutation.mutate()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            {dreamMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
            ) : (
              <MoonStar className="h-3.5 w-3.5 text-[var(--accent)]" />
            )}
            立即做梦
          </button>

          <button
            type="button"
            disabled={compactMutation.isPending || dreamMutation.isPending}
            onClick={() => compactMutation.mutate()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            {compactMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
            ) : (
              <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
            )}
            立即压缩
          </button>
        </div>

        {/* 做梦执行结果摘要 */}
        {dreamResult && (
          <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--success)]" />
                做梦结果：{dreamResult.rejected ? '未通过记忆校验' : dreamResult.status}
              </span>
              {dreamResult.commit_sha && (
                <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                  Git {dreamResult.commit_sha.slice(0, 7)}
                </span>
              )}
            </div>
            {dreamResult.reason && (
              <p className="mt-1 text-[var(--text-secondary)]">
                说明：{dreamResult.reason}
              </p>
            )}
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--text-secondary)]">
              <span>写入文件：{dreamResult.written_files?.length ?? 0} 个</span>
              {typeof dreamResult.fts_indexed_docs === 'number' && (
                <span>重建索引：{dreamResult.fts_indexed_docs} 篇</span>
              )}
            </div>
            {dreamResult.written_files && dreamResult.written_files.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1">
                {dreamResult.written_files.map((fp) => (
                  <span
                    key={fp}
                    className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                  >
                    {fp}
                  </span>
                ))}
              </div>
            )}
            {dreamResult.main_summary && (
              <p className="mt-2 rounded-lg bg-[var(--bg-surface-subtle)] p-2 text-[11px] leading-relaxed text-[var(--text-primary)]">
                演员记忆摘要：{dreamResult.main_summary}
              </p>
            )}
            {dreamResult.warnings && dreamResult.warnings.length > 0 && (
              <div className="mt-2 space-y-1 rounded-lg bg-[var(--warning-bg)]/60 p-2 text-[11px] text-[var(--warning)]">
                {dreamResult.warnings.map((w, idx) => (
                  <div key={idx} className="flex items-start gap-1.5">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 压缩执行结果摘要 */}
        {compactResult && (
          <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
              <Play className="h-3.5 w-3.5 text-[var(--accent)]" />
              {compactResult.compacted
                ? '上下文压缩已完成'
                : '本次未产生新的压缩摘要'}
            </div>
            {compactResult.compaction ? (
              <div className="mt-1.5 space-y-1.5 text-[11px] text-[var(--text-secondary)]">
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  <span>
                    覆盖轮次：第 {compactResult.compaction.from_turn_index} ~{' '}
                    {compactResult.compaction.to_turn_index} 轮
                  </span>
                  <span>
                    摘要估算：{formatTokenCount(compactResult.compaction.token_estimate)}{' '}
                    Tokens
                  </span>
                </div>
                {compactResult.compaction.summary_text && (
                  <p className="line-clamp-4 rounded-lg bg-[var(--bg-surface-subtle)] p-2 leading-relaxed text-[var(--text-primary)]">
                    {compactResult.compaction.summary_text}
                  </p>
                )}
              </div>
            ) : (
              <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                当前对话轮次较少或均已被压缩，无需重复生成摘要。
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// =============================================================================
// 单卡设置右侧抽屉主组件
// =============================================================================

type PendingDiscardAction =
  | { type: 'switch_tab'; target: CardSettingsSection }
  | { type: 'close_drawer' }
  | { type: 'open_architect'; cardId: string }
  | { type: 'open_state_drawer' };

/**
 * 单卡设置右侧抽屉：
 * - 桌面端右侧宽抽屉（max-w-xl），移动端全屏抽屉；
 * - 涵盖模型槽位覆写、导演触发策略、主动消息心跳、做梦与上下文压缩四大分组；
 * - 支持切换分组与关闭抽屉时的未保存修改二次确认。
 */
export function CardSettingsDrawer({ cards }: CardSettingsDrawerProps) {
  const queryClient = useQueryClient();
  const cardSettingsCardId = useUIStore((s) => s.cardSettingsCardId);
  const cardSettingsTab = useUIStore((s) => s.cardSettingsTab);
  const closeCardSettings = useUIStore((s) => s.closeCardSettings);
  const openWorkspaceDrawerTab = useUIStore((s) => s.openWorkspaceDrawerTab);
  const openArchitect = useUIStore((s) => s.openArchitect);
  const [activeSection, setActiveSection] =
    useState<CardSettingsSection>('slots');
  const [isSectionDirty, setIsSectionDirty] = useState(false);
  const [pendingDiscard, setPendingDiscard] =
    useState<PendingDiscardAction | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const contentScrollRef = useRef<HTMLDivElement | null>(null);

  const card = useMemo(
    () => cards.find((item) => item.id === cardSettingsCardId) ?? null,
    [cards, cardSettingsCardId],
  );

  // 切换不同角色卡、指定初始分组或关闭后同步分组与脏状态
  useEffect(() => {
    if (cardSettingsCardId) {
      setActiveSection(cardSettingsTab);
    }
    setIsSectionDirty(false);
    setPendingDiscard(null);
    setDeleteConfirmOpen(false);
  }, [cardSettingsCardId, cardSettingsTab]);

  // 切换角色卡或分组时自动将内容滚动区回到顶部
  useEffect(() => {
    if (cardSettingsCardId) {
      contentScrollRef.current?.scrollTo({ top: 0 });
    }
  }, [cardSettingsCardId, activeSection]);

  const deleteCardMutation = useMutation({
    mutationFn: (target: CardRecord) => deleteCard(target.id),
    onSuccess: (_res, target) => {
      setDeleteConfirmOpen(false);
      setIsSectionDirty(false);
      setPendingDiscard(null);
      cleanupDeletedCardState(queryClient, target.id);
      toast.success(`已彻底删除角色卡「${target.name}」`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除角色卡失败');
    },
  });

  const handleSectionDirtyChange = useCallback((dirty: boolean) => {
    setIsSectionDirty(dirty);
  }, []);

  const requestSwitchTab = (target: CardSettingsSection) => {
    if (target === activeSection) {
      return;
    }
    if (isSectionDirty) {
      setPendingDiscard({ type: 'switch_tab', target });
      return;
    }
    setActiveSection(target);
  };

  const requestCloseDrawer = () => {
    if (isSectionDirty) {
      setPendingDiscard({ type: 'close_drawer' });
      return;
    }
    closeCardSettings();
  };

  const requestEnterArchitectRefactor = () => {
    if (!card) {
      return;
    }
    const uiState = useUIStore.getState();
    const hasWorkspaceDirty = uiState.activeView === 'chat' && uiState.workspaceDirty;
    if (isSectionDirty || hasWorkspaceDirty) {
      setPendingDiscard({ type: 'open_architect', cardId: card.id });
      return;
    }
    closeCardSettings();
    openArchitect({ mode: 'refactor', cardId: card.id });
  };

  const handleConfirmDiscard = () => {
    const action = pendingDiscard;
    setPendingDiscard(null);
    setIsSectionDirty(false);
    if (!action) {
      return;
    }
    if (action.type === 'switch_tab') {
      setActiveSection(action.target);
    } else if (action.type === 'open_architect') {
      useUIStore.getState().setWorkspaceDirty(false);
      closeCardSettings();
      openArchitect({ mode: 'refactor', cardId: action.cardId });
    } else if (action.type === 'open_state_drawer') {
      closeCardSettings();
      openWorkspaceDrawerTab('state');
    } else {
      closeCardSettings();
    }
  };

  return (
    <>
      <Dialog.Root
        open={Boolean(cardSettingsCardId)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            requestCloseDrawer();
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/45 backdrop-blur-[1px]" />
          <Dialog.Content
            aria-describedby={undefined}
            className="fixed inset-0 z-[61] flex h-[100dvh] w-full flex-col overflow-hidden bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-floating)] focus:outline-none md:inset-y-0 md:left-auto md:right-0 md:max-w-xl md:border-l md:border-[var(--border-subtle)]"
          >
            {/* 顶部角色卡信息栏 */}
            <div className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 sm:px-5">
              <div className="flex min-w-0 items-center gap-3">
                {card?.avatar_media_id ? (
                  <AuthImage
                    mediaId={card.avatar_media_id}
                    alt={card.name}
                    compact
                    className="h-9 w-9 shrink-0 rounded-full border border-[var(--border-subtle)]"
                  />
                ) : (
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-sm font-semibold text-[var(--accent)]">
                    {getInitials(card?.name)}
                  </div>
                )}
                <div className="min-w-0">
                  <Dialog.Title className="truncate text-sm font-semibold text-[var(--text-primary)]">
                    {card ? `${card.name} · 单卡设置` : '单卡设置'}
                  </Dialog.Title>
                  {card && (
                    <div className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
                      {card.id}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {card && (
                  <>
                    <button
                      type="button"
                      onClick={requestEnterArchitectRefactor}
                      title="将该角色卡载入构建师工作台进行二次改造"
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--accent)]/35 bg-[var(--accent-soft)]/55 px-2.5 py-1.5 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent-soft)]"
                    >
                      <Wand2 className="h-3.5 w-3.5 shrink-0" />
                      <span className="hidden sm:inline">进入构建师改造</span>
                      <span className="sm:hidden">改造</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setDeleteConfirmOpen(true)}
                      aria-label={`删除角色卡 ${card.name}`}
                      title="永久删除此角色卡"
                      className="inline-flex items-center gap-1 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 px-2.5 py-1.5 text-xs font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger-bg)]"
                    >
                      <Trash2 className="h-3.5 w-3.5 shrink-0" />
                      <span className="hidden sm:inline">删除</span>
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={requestCloseDrawer}
                  aria-label="关闭单卡设置"
                  className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4.5 w-4.5" />
                </button>
              </div>
            </div>

            {/* 4 分组切换栏 */}
            <div
              role="tablist"
              aria-label="单卡设置分组"
              className="flex shrink-0 gap-1 overflow-x-auto overscroll-x-contain border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 sm:px-4"
            >
              {SECTION_TABS.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeSection === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => requestSwitchTab(tab.id)}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors',
                      isActive
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {tab.label}
                    {isActive && isSectionDirty && (
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]"
                        aria-label="存在未保存修改"
                      />
                    )}
                  </button>
                );
              })}
            </div>

            {/* 内容滚动区 */}
            <div
              ref={contentScrollRef}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5 sm:py-5"
            >
              {!card ? (
                <div className="flex h-full flex-col items-center justify-center text-center text-xs text-[var(--text-secondary)]">
                  未找到对应的角色卡，可能已被移除。
                </div>
              ) : (
                <>
                  {activeSection === 'slots' && (
                    <div className="space-y-3">
                      <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                        默认全部槽位跟随全局配置；你可以按需仅覆写该角色的个别槽位（例如主对话、幕后导演或状态结算），保存后下一轮对话立即生效。
                      </p>
                      <ModelSlotSelector
                        mode="card"
                        scopeId={card.id}
                        onDirtyChange={handleSectionDirtyChange}
                      />
                    </div>
                  )}

                  {activeSection === 'state' && (
                    <StateTrackingSection
                      card={card}
                      onDirtyChange={handleSectionDirtyChange}
                      onJumpToSlots={() => requestSwitchTab('slots')}
                      onOpenStateDrawer={() => {
                        if (isSectionDirty) {
                          setPendingDiscard({ type: 'open_state_drawer' });
                          return;
                        }
                        closeCardSettings();
                        openWorkspaceDrawerTab('state');
                      }}
                    />
                  )}

                  {activeSection === 'trigger' && (
                    <DirectorTriggerSection
                      card={card}
                      onDirtyChange={handleSectionDirtyChange}
                    />
                  )}

                  {activeSection === 'heartbeat' && (
                    <HeartbeatConfigSection
                      card={card}
                      onDirtyChange={handleSectionDirtyChange}
                    />
                  )}

                  {activeSection === 'dream' && (
                    <DreamAndCompactSection
                      card={card}
                      onDirtyChange={handleSectionDirtyChange}
                    />
                  )}
                </>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ConfirmDialog
        open={deleteConfirmOpen && Boolean(card)}
        onOpenChange={(open) => {
          if (!open && !deleteCardMutation.isPending) {
            setDeleteConfirmOpen(false);
          }
        }}
        title={card ? `确认永久删除角色卡「${card.name}」？` : '确认删除角色卡？'}
        description={
          card
            ? `标识：${card.id}。此操作将彻底删除该角色卡的全部历史对话、记忆与世界书文件、结构化状态、关联媒体与待执行定时任务，且无法撤销（若该卡关联有酒馆画廊原卡归档，原卡文件会被保留）。`
            : undefined
        }
        confirmText="确认永久删除"
        cancelText="取消"
        variant="danger"
        loading={deleteCardMutation.isPending}
        onConfirm={() => {
          if (card) {
            deleteCardMutation.mutate(card);
          }
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingDiscard)}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDiscard(null);
          }
        }}
        title="存在未保存的修改"
        description={
          pendingDiscard?.type === 'close_drawer'
            ? '当前设置分组有尚未保存的配置更改，关闭抽屉将丢失这些修改，确定要放弃吗？'
            : pendingDiscard?.type === 'open_architect'
              ? '当前设置分组有尚未保存的配置更改，进入角色卡构建师改造将丢失这些修改，确定要放弃吗？'
              : pendingDiscard?.type === 'open_state_drawer'
                ? '当前设置分组有尚未保存的配置更改，打开右侧状态面板将丢失这些修改，确定要放弃吗？'
                : '当前设置分组有尚未保存的配置更改，切换分组将丢失这些修改，确定要放弃吗？'
        }
        confirmText={
          pendingDiscard?.type === 'close_drawer'
            ? '放弃并关闭'
            : pendingDiscard?.type === 'open_architect'
              ? '放弃并进入改造'
              : pendingDiscard?.type === 'open_state_drawer'
                ? '放弃并打开状态面板'
                : '放弃并切换'
        }
        cancelText="继续编辑"
        variant="danger"
        onConfirm={handleConfirmDiscard}
      />
    </>
  );
}
