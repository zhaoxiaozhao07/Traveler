/**
 * 角色卡构建师启动面板（ArchitectLauncher）。
 * - 顶部支持选择初始构建师模型（默认跟随全局 architect 槽位，弹窗从 listModels 按供应商分组快选）；
 * - 三张明亮极简功能卡片：导入酒馆角色卡（expo-document-picker + 30MB 校验 + 实时上传进度条）、
 *   从零灵感建卡（可选角色名 + 多行设定构想 + 灵感示例）、改造已有角色卡（搜索列表 + 自动响应预设 + Memories/* 锁定提示）；
 * - 若后台存在活跃草稿，顶部提供一键「返回当前草稿」横幅。
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as Haptics from 'expo-haptics';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  Cpu,
  FileArchive,
  FileJson2,
  Image as ImageIcon,
  Layers,
  Lock,
  Search,
  Sparkles,
  UploadCloud,
  UserRound,
  Wand2,
  X,
} from 'lucide-react-native';
import type {
  ArchitectMode,
  ArchitectSession,
  ArchitectStartSessionParams,
  CardRecord,
  ModelRecord,
  MultipartFilePart,
  ProviderSafeRecord,
} from '@/api/types';
import { AuthImage, toast } from '@/components/common';
import {
  EmptyState,
  FormField,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
import { formatFileSize } from '@/lib/utils';
import type { ArchitectPresetImportFile } from '@/stores/useUIStore';
import { useTheme } from '@/theme';
import {
  ALLOWED_ST_EXT_RE,
  ARCHITECT_MODE_META,
  MAX_ST_UPLOAD_BYTES,
  guessArchitectUploadMimeType,
  resolveSessionDisplayName,
} from './architectUtils';

export interface ArchitectLauncherProps {
  cards: CardRecord[];
  models: ModelRecord[];
  providers: ProviderSafeRecord[];
  globalArchitectModelId: string | null;
  existingSession: ArchitectSession | null;
  initialMode?: ArchitectMode;
  initialCardId?: string;
  initialFile?: ArchitectPresetImportFile | null;
  selectedModelId: string | null;
  isStarting: boolean;
  uploadProgress: number | null;
  onOpenModelPicker: () => void;
  onStart: (params: ArchitectStartSessionParams) => void;
  onReturnToActiveSession?: () => void;
}

interface PickedCardFile {
  fileUri: string;
  fileName: string;
  mimeType: string;
  sizeBytes?: number;
}

const IDEA_TEMPLATES: ReadonlyArray<{ title: string; roleName: string; text: string }> = [
  {
    title: '雨夜旧书店守夜人',
    roleName: '沈知白',
    text: '角色是一位在老城区巷尾经营旧书店的神秘店主，表面温润健谈、嗜茶如命，私下替异界旅人保管“遗失的记忆借条”。希望能追踪「信任度」「店内异象值」「当前话题线索」与「持有的借条清单」，前期日常温馨治愈，后期逐渐揭开旧书店与十年前失火案的隐秘联系。',
  },
  {
    title: '近未来轨交调度官',
    roleName: '林汐',
    text: '架空赛博雨城背景，角色是地下环线夜班调度员，嘴硬心软、专业冷静，擅长用无线电引导滞留乘客。平时对话充满生活化的吐槽与关怀，幕后暗藏城轨核心 AI 觉醒的支线冲突。需要好感度、警戒度、当前站台位置和随身装备物品栏。',
  },
  {
    title: '星海观象台见习学者',
    roleName: '艾琳',
    text: '低魔奇幻学院设定，角色是住在钟楼顶层观象台的失眠占星学徒，有点天然呆但在星图推演上极其执着。希望支持日常学习陪伴、夜间心跳主动发消息，并有隐藏的“星蚀倒计时”幕后剧情变量。',
  },
];

/**
 * 构建师三模式启动器组件。
 */
export function ArchitectLauncher({
  cards,
  models,
  globalArchitectModelId,
  existingSession,
  initialMode = 'import_st',
  initialCardId,
  initialFile = null,
  selectedModelId,
  isStarting,
  uploadProgress,
  onOpenModelPicker,
  onStart,
  onReturnToActiveSession,
}: ArchitectLauncherProps) {
  const { colors, radii, spacing, typography } = useTheme();

  const [mode, setMode] = useState<ArchitectMode>(initialMode);
  const [pickedFile, setPickedFile] = useState<PickedCardFile | null>(
    initialFile
      ? {
          fileUri: initialFile.fileUri,
          fileName: initialFile.fileName,
          mimeType: initialFile.mimeType,
          sizeBytes: initialFile.sizeBytes,
        }
      : null,
  );
  const [roleName, setRoleName] = useState('');
  const [playerName, setPlayerName] = useState('');
  const [ideaText, setIdeaText] = useState('');
  const [selectedCardId, setSelectedCardId] = useState<string>(
    initialCardId ?? cards[0]?.id ?? '',
  );
  const [cardSearch, setCardSearch] = useState('');

  // 当外部预设变化（如从单卡设置页跳转改造此卡、或画廊一键导入原卡）时自动同步
  useEffect(() => {
    if (initialMode) {
      setMode(initialMode);
    }
  }, [initialMode]);

  useEffect(() => {
    if (initialFile) {
      setMode('import_st');
      setPickedFile({
        fileUri: initialFile.fileUri,
        fileName: initialFile.fileName,
        mimeType: initialFile.mimeType,
        sizeBytes: initialFile.sizeBytes,
      });
    }
  }, [initialFile]);

  useEffect(() => {
    if (initialCardId) {
      setSelectedCardId(initialCardId);
    } else if (!selectedCardId && cards.length > 0) {
      setSelectedCardId(cards[0].id);
    }
  }, [cards, initialCardId, selectedCardId]);

  const filteredCards = useMemo(() => {
    const q = cardSearch.trim().toLowerCase();
    if (!q) {
      return cards;
    }
    return cards.filter(
      (c) =>
        c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q),
    );
  }, [cardSearch, cards]);

  const selectedModelRecord = useMemo(
    () =>
      selectedModelId
        ? models.find((m) => m.id === selectedModelId) ?? null
        : null,
    [models, selectedModelId],
  );

  const effectiveModelLabel = selectedModelId
    ? selectedModelRecord?.model_name ?? selectedModelId
    : globalArchitectModelId
      ? `跟随全局槽位（${globalArchitectModelId}）`
      : '未选模型（全局 architect 槽位为空）';

  const hasEffectiveModel = Boolean(selectedModelId || globalArchitectModelId);

  const existingCardName = existingSession?.target_card_id
    ? cards.find((c) => c.id === existingSession.target_card_id)?.name
    : null;

  const handlePickDocument = async () => {
    if (isStarting) {
      return;
    }
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: [
          'image/png',
          'application/json',
          'application/zip',
          'application/octet-stream',
          '*/*',
        ],
        copyToCacheDirectory: true,
        multiple: false,
      });

      if (result.canceled || !result.assets || result.assets.length === 0) {
        return;
      }

      const asset = result.assets[0];
      const fileName = asset.name || 'character.png';
      if (!ALLOWED_ST_EXT_RE.test(fileName)) {
        toast.error(
          '仅支持导入 .png（ST V2/V3）、.json 或 .charx 格式的角色卡文件',
        );
        return;
      }
      if (typeof asset.size === 'number' && asset.size > MAX_ST_UPLOAD_BYTES) {
        toast.error('上传文件超过 30MB 体积限制，请检查文件大小后重试');
        return;
      }

      setPickedFile({
        fileUri: asset.uri,
        fileName,
        mimeType: guessArchitectUploadMimeType(fileName, asset.mimeType),
        sizeBytes: asset.size,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '打开系统文件选择器失败');
    }
  };

  const handleSubmit = () => {
    if (isStarting) {
      return;
    }
    const cleanedPlayerName = playerName.trim() || undefined;
    if (mode === 'import_st') {
      if (!pickedFile) {
        toast.warn('请先选择一个酒馆角色卡文件（.png / .json / .charx）');
        return;
      }
      const filePart: Omit<MultipartFilePart, 'fieldName'> & {
        fieldName?: string;
      } = {
        fieldName: 'file',
        fileUri: pickedFile.fileUri,
        fileName: pickedFile.fileName,
        mimeType: pickedFile.mimeType,
        sizeBytes: pickedFile.sizeBytes,
      };
      onStart({
        mode: 'import_st',
        file: filePart,
        model_id: selectedModelId ?? undefined,
        player_name: cleanedPlayerName,
      });
      return;
    }

    if (mode === 'from_scratch') {
      const trimmedIdea = ideaText.trim();
      if (!trimmedIdea) {
        toast.warn('请输入角色与世界观构想，方便构建师开启阶段 1 诊断');
        return;
      }
      const trimmedName = roleName.trim();
      const combinedIdea = trimmedName
        ? `角色名：${trimmedName}\n\n${trimmedIdea}`
        : trimmedIdea;
      onStart({
        mode: 'from_scratch',
        initial_idea: combinedIdea,
        model_id: selectedModelId ?? undefined,
        player_name: cleanedPlayerName,
      });
      return;
    }

    if (!selectedCardId) {
      toast.warn('请先选择一张需要改造的现有角色卡');
      return;
    }
    onStart({
      mode: 'refactor',
      card_id: selectedCardId,
      model_id: selectedModelId ?? undefined,
      player_name: cleanedPlayerName,
    });
  };

  const submitDisabled =
    isStarting ||
    (mode === 'import_st' && !pickedFile) ||
    (mode === 'from_scratch' && !ideaText.trim()) ||
    (mode === 'refactor' && !selectedCardId);

  const modeCards: ReadonlyArray<{
    key: ArchitectMode;
    testID: string;
    icon: typeof UploadCloud;
  }> = [
    {
      key: 'import_st',
      testID: 'architect-import-card-btn',
      icon: UploadCloud,
    },
    {
      key: 'from_scratch',
      testID: 'architect-scratch-btn',
      icon: Sparkles,
    },
    {
      key: 'refactor',
      testID: 'architect-refactor-btn',
      icon: Layers,
    },
  ];

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={{
        padding: spacing.lg,
        paddingBottom: spacing.xxxl,
        gap: spacing.md,
      }}
      keyboardShouldPersistTaps="handled"
    >
      {/* 若已有活跃草稿，顶部展示返回继续横幅 */}
      {existingSession && onReturnToActiveSession ? (
        <SurfaceCard variant="warn" style={styles.activeBanner}>
          <View style={styles.activeBannerTextCol}>
            <Text style={[styles.activeBannerTitle, { color: colors.foreground }]}>
              存在进行中草稿：{resolveSessionDisplayName(existingSession, existingCardName)}
            </Text>
            <Text style={[styles.activeBannerSub, { color: colors.foregroundMuted }]}>
              阶段 {existingSession.stage} / 4 ·{' '}
              {ARCHITECT_MODE_META[existingSession.mode].shortLabel}
            </Text>
          </View>
          <PrimaryButton
            testID="architect-return-active-btn"
            label="继续草稿"
            variant="secondary"
            size="sm"
            icon={<ArrowLeft size={14} color={colors.foreground} />}
            onPress={onReturnToActiveSession}
          />
        </SurfaceCard>
      ) : null}

      {/* 标题与定位说明 */}
      <View style={{ gap: 6 }}>
        <PillBadge
          label="四阶段虚拟草稿沙盒 · 原子落盘零污染"
          tone="accent"
          icon={<Wand2 size={12} color={colors.accent} />}
        />
        <Text style={[typography.heading, { color: colors.foreground }]}>
          角色卡构建师工作台
        </Text>
        <Text style={[typography.secondary, { color: colors.foregroundMuted }]}>
          全部解析、改写与世界书分层均在虚拟草稿箱内完成，支持红绿 Diff 审阅与手动微调；正式落盘前不会影响磁盘角色卡。
        </Text>
      </View>

      {/* 初始构建师模型选择卡片 */}
      <SurfaceCard
        testID="architect-launcher-model-btn"
        variant={hasEffectiveModel ? 'card' : 'warn'}
        onPress={onOpenModelPicker}
        style={styles.modelCard}
      >
        <View style={styles.modelCardLeft}>
          <View
            style={[
              styles.modelIconWrap,
              {
                backgroundColor: hasEffectiveModel
                  ? colors.accentSoft
                  : colors.background,
                borderRadius: radii.md,
              },
            ]}
          >
            {hasEffectiveModel ? (
              <Cpu size={16} color={colors.accent} />
            ) : (
              <AlertTriangle size={16} color={colors.directorWarn} />
            )}
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.modelLabel, { color: colors.foregroundMuted }]}>
              初始构建师模型
            </Text>
            <Text
              numberOfLines={1}
              style={[styles.modelValue, { color: colors.foreground }]}
            >
              {effectiveModelLabel}
            </Text>
          </View>
        </View>
        <ChevronRight size={17} color={colors.foregroundMuted} />
      </SurfaceCard>

      {/* 三张明亮功能选择卡片 */}
      <View style={{ gap: spacing.sm }}>
        {modeCards.map((item) => {
          const Icon = item.icon;
          const meta = ARCHITECT_MODE_META[item.key];
          const isSelected = mode === item.key;

          return (
            <Pressable
              key={item.key}
              testID={item.testID}
              accessibilityRole="button"
              accessibilityLabel={meta.label}
              accessibilityState={{ selected: isSelected }}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                setMode(item.key);
              }}
              style={({ pressed }) => [
                styles.modeCard,
                {
                  backgroundColor: isSelected
                    ? colors.accentSoft
                    : pressed
                      ? colors.surfaceActive
                      : colors.card,
                  borderColor: isSelected ? colors.accent : colors.border,
                  borderRadius: radii.card,
                },
              ]}
            >
              <View
                style={[
                  styles.modeIconBox,
                  {
                    backgroundColor: isSelected
                      ? colors.accent
                      : colors.background,
                    borderColor: isSelected ? colors.accent : colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Icon
                  size={18}
                  color={isSelected ? '#FFFFFF' : colors.accent}
                />
              </View>

              <View style={styles.modeTextCol}>
                <View style={styles.modeTitleRow}>
                  <Text style={[styles.modeTitle, { color: colors.foreground }]}>
                    {meta.label}
                  </Text>
                  <PillBadge
                    label={meta.tag}
                    tone={isSelected ? 'accent' : 'neutral'}
                  />
                </View>
                <Text
                  style={[styles.modeDesc, { color: colors.foregroundMuted }]}
                >
                  {meta.description}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>

      {/* 模式专属配置表单面板 */}
      <SurfaceCard variant="background" style={{ gap: spacing.md }}>
        {mode === 'import_st' ? (
          <>
            <View style={{ gap: 4 }}>
              <Text style={[typography.sectionTitle, { color: colors.foreground }]}>
                选择酒馆角色卡文件
              </Text>
              <Text style={[styles.panelHint, { color: colors.foregroundMuted }]}>
                支持 SillyTavern V1 / V2 / V3 PNG、Character Card JSON、独立世界书 JSON 以及 .charx 压缩包（最大 30MB）。
              </Text>
            </View>

            <Pressable
              testID="architect-pick-file-btn"
              onPress={() => void handlePickDocument()}
              disabled={isStarting}
              accessibilityRole="button"
              accessibilityLabel="从手机文件选择酒馆角色卡"
              style={({ pressed }) => [
                styles.dropZone,
                {
                  backgroundColor: pickedFile
                    ? colors.statusDotOnlineSoft
                    : pressed
                      ? colors.surfaceActive
                      : colors.card,
                  borderColor: pickedFile
                    ? colors.statusDotOnline
                    : colors.border,
                  borderRadius: radii.card,
                },
              ]}
            >
              {pickedFile ? (
                <>
                  <View
                    style={[
                      styles.fileIconCircle,
                      { backgroundColor: colors.background },
                    ]}
                  >
                    {pickedFile.fileName.toLowerCase().endsWith('.png') ? (
                      <ImageIcon size={22} color={colors.statusDotOnline} />
                    ) : pickedFile.fileName.toLowerCase().endsWith('.charx') ? (
                      <FileArchive size={22} color={colors.statusDotOnline} />
                    ) : (
                      <FileJson2 size={22} color={colors.statusDotOnline} />
                    )}
                  </View>
                  <Text
                    numberOfLines={2}
                    style={[styles.pickedName, { color: colors.foreground }]}
                  >
                    {pickedFile.fileName}
                  </Text>
                  <Text style={[styles.pickedMeta, { color: colors.foregroundMuted }]}>
                    {pickedFile.sizeBytes !== undefined
                      ? `${formatFileSize(pickedFile.sizeBytes)} · `
                      : ''}
                    点击可重新选择文件
                  </Text>
                </>
              ) : (
                <>
                  <View
                    style={[
                      styles.fileIconCircle,
                      { backgroundColor: colors.accentSoft },
                    ]}
                  >
                    <UploadCloud size={22} color={colors.accent} />
                  </View>
                  <Text style={[styles.pickedName, { color: colors.foreground }]}>
                    点击从手机本地选择角色卡文件
                  </Text>
                  <Text style={[styles.pickedMeta, { color: colors.foregroundMuted }]}>
                    支持 .png / .json / .charx（Relay 模式下自动走分块加密流）
                  </Text>
                </>
              )}
            </Pressable>

            {/* 上传进度条 */}
            {isStarting && uploadProgress !== null ? (
              <View style={{ gap: 6 }}>
                <View style={styles.progressHeader}>
                  <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
                    正在上传并解析角色卡...
                  </Text>
                  <Text
                    style={{
                      fontFamily: 'monospace',
                      fontSize: 12.5,
                      fontWeight: '700',
                      color: colors.accent,
                    }}
                  >
                    {Math.round(uploadProgress)}%
                  </Text>
                </View>
                <View
                  style={[
                    styles.progressTrack,
                    {
                      backgroundColor: colors.sidebar,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.progressFill,
                      {
                        backgroundColor: colors.accent,
                        borderRadius: radii.pill,
                        width: `${Math.max(5, Math.min(100, uploadProgress))}%`,
                      },
                    ]}
                  />
                </View>
              </View>
            ) : null}

            {/* 确定性解包能力亮点 */}
            <View style={{ gap: 6 }}>
              {[
                '自动剥离 regex_scripts、tavern_helper 与开场白残留 HTML 状态栏',
                '世界书 1:1 零损耗转写为 YAML Frontmatter Markdown，支持阶段 3 分层',
                '自动提取 PNG / CharX 内嵌主头像并前置拦截越狱指令',
              ].map((line) => (
                <View key={line} style={styles.bulletRow}>
                  <CheckCircle2 size={14} color={colors.statusDotOnline} />
                  <Text
                    style={[styles.bulletText, { color: colors.foregroundMuted }]}
                  >
                    {line}
                  </Text>
                </View>
              ))}
            </View>
          </>
        ) : null}

        {mode === 'from_scratch' ? (
          <>
            <View style={{ gap: 4 }}>
              <Text style={[typography.sectionTitle, { color: colors.foreground }]}>
                输入初始设定构想
              </Text>
              <Text style={[styles.panelHint, { color: colors.foregroundMuted }]}>
                自由描述角色性格、背景、互动氛围、隐藏暗线或希望追踪的状态数值，直接开启阶段 1 蓝图诊断。
              </Text>
            </View>

            <FormField
              testID="architect-scratch-name-input"
              label="角色名称（可选）"
              value={roleName}
              onChangeText={setRoleName}
              placeholder="例如：沈知白、林汐（留空可由构建师一起构思）"
            />

            <FormField
              testID="architect-scratch-idea-input"
              label="角色与世界观构想"
              required
              multiline
              numberOfLines={5}
              value={ideaText}
              onChangeText={setIdeaText}
              placeholder="例如：居住在雨季港城旧钟楼里的修表匠，表面克制礼貌、喜欢用机械术语比喻情绪，实际守护着一座能回溯 24 小时的古董座钟..."
              inputContainerStyle={{ minHeight: 120 }}
            />

            <View style={{ gap: 6 }}>
              <Text style={[styles.tplHeading, { color: colors.foregroundMuted }]}>
                一键填充灵感示例：
              </Text>
              <View style={styles.tplWrap}>
                {IDEA_TEMPLATES.map((tpl) => (
                  <Pressable
                    key={tpl.title}
                    onPress={() => {
                      setRoleName(tpl.roleName);
                      setIdeaText(tpl.text);
                    }}
                    style={({ pressed }) => [
                      styles.tplChip,
                      {
                        backgroundColor: pressed
                          ? colors.surfaceActive
                          : colors.sidebar,
                        borderColor: colors.border,
                        borderRadius: radii.pill,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: '500',
                        color: colors.foreground,
                      }}
                    >
                      {tpl.title}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          </>
        ) : null}

        {mode === 'refactor' ? (
          <>
            <View style={{ gap: 4 }}>
              <Text style={[typography.sectionTitle, { color: colors.foreground }]}>
                选择要改造的现有角色卡
              </Text>
              <Text style={[styles.panelHint, { color: colors.foregroundMuted }]}>
                载入后默认对 Memories/* 加锁保护防止误改历史记忆；支持红绿 Diff 与乐观锁冲突检测。
              </Text>
            </View>

            {cards.length > 0 ? (
              <View
                style={[
                  styles.searchBox,
                  {
                    backgroundColor: colors.card,
                    borderColor: colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Search size={15} color={colors.foregroundMuted} />
                <TextInput
                  testID="architect-refactor-search-input"
                  value={cardSearch}
                  onChangeText={setCardSearch}
                  placeholder="搜索角色名称或标识..."
                  placeholderTextColor={colors.foregroundExtraMuted}
                  style={[styles.searchInput, { color: colors.foreground }]}
                />
                {cardSearch ? (
                  <Pressable
                    onPress={() => setCardSearch('')}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  >
                    <X size={15} color={colors.foregroundMuted} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            {cards.length === 0 ? (
              <EmptyState
                icon={<UserRound size={22} color={colors.foregroundMuted} />}
                title="暂无现有角色卡"
                description="请先使用「导入酒馆角色卡」或「从零灵感建卡」创建第一张角色卡。"
                style={{ paddingVertical: 16 }}
              />
            ) : filteredCards.length === 0 ? (
              <Text
                style={{
                  fontSize: 13,
                  color: colors.foregroundMuted,
                  textAlign: 'center',
                  paddingVertical: 16,
                }}
              >
                未找到匹配「{cardSearch}」的角色卡
              </Text>
            ) : (
              <View style={{ gap: 8 }}>
                {filteredCards.map((card) => {
                  const isSelected = selectedCardId === card.id;
                  return (
                    <Pressable
                      key={card.id}
                      testID={`architect-refactor-card-${card.id}`}
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {});
                        setSelectedCardId(card.id);
                      }}
                      style={({ pressed }) => [
                        styles.cardRow,
                        {
                          backgroundColor: isSelected
                            ? colors.accentSoft
                            : pressed
                              ? colors.surfaceActive
                              : colors.card,
                          borderColor: isSelected ? colors.accent : colors.border,
                          borderRadius: radii.md,
                        },
                      ]}
                    >
                      <AuthImage
                        mediaId={card.avatar_media_id}
                        fallbackText={card.name}
                        borderRadius={20}
                        style={{ width: 40, height: 40 }}
                      />
                      <View style={{ flex: 1 }}>
                        <Text
                          numberOfLines={1}
                          style={[styles.cardName, { color: colors.foreground }]}
                        >
                          {card.name}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.cardIdText,
                            { color: colors.foregroundMuted },
                          ]}
                        >
                          {card.id}
                        </Text>
                      </View>
                      {isSelected ? (
                        <CheckCircle2 size={18} color={colors.accent} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            )}

            <View
              style={[
                styles.lockNote,
                {
                  backgroundColor: colors.card,
                  borderColor: colors.borderSubtle,
                  borderRadius: radii.md,
                },
              ]}
            >
              <Lock size={14} color={colors.accent} />
              <Text style={[styles.lockNoteText, { color: colors.foregroundMuted }]}>
                Memories/* 历史记忆文件默认锁定保护；如需改动须在审阅器内二次确认解锁。
              </Text>
            </View>
          </>
        ) : null}

        {/* {{user}} 玩家姓名设置 */}
        <FormField
          testID="architect-launcher-player-name-input"
          label="玩家姓名（替换 {{user}} / <user>）"
          hint="选填，将写入角色卡配置与核心文档，后续可在单卡设置随时修改"
          value={playerName}
          onChangeText={setPlayerName}
          placeholder="例如：沈清河（留空默认「用户」）"
        />

        {/* 底部主开启按钮 */}
        <PrimaryButton
          testID="architect-start-submit-btn"
          label={
            isStarting
              ? '正在初始化虚拟草稿...'
              : mode === 'import_st'
                ? '解析并进入工作台'
                : mode === 'from_scratch'
                  ? '开启四阶段建卡'
                  : '载入并开始改造'
          }
          variant="primary"
          size="lg"
          fullWidth
          loading={isStarting}
          disabled={submitDisabled}
          icon={
            !isStarting ? (
              <ArrowRight size={17} color={colors.primaryFg} />
            ) : undefined
          }
          onPress={handleSubmit}
        />
      </SurfaceCard>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  activeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  activeBannerTextCol: {
    flex: 1,
    gap: 2,
  },
  activeBannerTitle: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  activeBannerSub: {
    fontSize: 12,
  },
  modelCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  modelCardLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
  },
  modelIconWrap: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modelLabel: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  modelValue: {
    fontSize: 13.5,
    fontWeight: '600',
    marginTop: 1,
  },
  modeCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    padding: 13,
    borderWidth: 1,
  },
  modeIconBox: {
    width: 38,
    height: 38,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modeTextCol: {
    flex: 1,
    gap: 4,
  },
  modeTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  modeTitle: {
    fontSize: 14.5,
    fontWeight: '600',
    flexShrink: 1,
  },
  modeDesc: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  panelHint: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  dropZone: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 24,
    paddingHorizontal: 16,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    gap: 8,
  },
  fileIconCircle: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pickedName: {
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
  },
  pickedMeta: {
    fontSize: 12,
    textAlign: 'center',
  },
  progressHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  progressTrack: {
    height: 6,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
  },
  bulletRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 7,
  },
  bulletText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  tplHeading: {
    fontSize: 12,
    fontWeight: '500',
  },
  tplWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  tplChip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderWidth: 1,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    height: 40,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: 13.5,
    paddingVertical: 0,
  },
  cardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 10,
    borderWidth: 1,
  },
  cardName: {
    fontSize: 14,
    fontWeight: '600',
  },
  cardIdText: {
    fontFamily: 'monospace',
    fontSize: 11.5,
    marginTop: 1,
  },
  lockNote: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 10,
    borderWidth: 1,
  },
  lockNoteText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
});
