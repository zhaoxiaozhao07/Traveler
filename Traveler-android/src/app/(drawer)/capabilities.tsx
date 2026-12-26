/**
 * 能力中心视图（src/app/(drawer)/capabilities.tsx）。
 * 100% 对齐 Traveler-web/src/components/views/CapabilitiesView.tsx 与移动端开发手册 4.6 节：
 * - 顶部双页签切换：Skills 技能库（cap-tab-skills）| MCP 服务（cap-tab-mcp）；
 * - Skills 页签：全局共享 / 角色卡工作区（main/back，严格防剧透守卫）、技能元数据与 issues 校验告警、
 *   一键刷新技能目录（refreshSkills）与导入技能包抽屉（SkillImportSheet）；
 * - MCP 页签：卡片式列出全部 MCPServerRecord（状态圆点、传输类型、暴露对象、last_error、已发现工具列表折叠展示）、
 *   支持新增/编辑（McpServerEditorSheet）、删除（ConfirmDialog）、单节点重连与顶部全局重载 MCP。
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { DrawerActions, useNavigation } from '@react-navigation/native';
import { useRouter, type Href } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  AlertTriangle,
  Blocks,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Edit3,
  EyeOff,
  FileCode2,
  FolderInput,
  Globe,
  Image as ImageIcon,
  Info,
  KeyRound,
  Menu,
  Plug,
  Plus,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react-native';
import {
  deleteMcpServer,
  deleteSkill,
  getSkillDetail,
  listCards,
  listMcpServers,
  listSkills,
  queryKeys,
  reconnectMcpServer,
  refreshSkills,
  reloadMcpServers,
  setMcpServerEnabled,
  setMcpToolEnabled,
} from '@/api/endpoints';
import type {
  CardRecord,
  MCPServerRecord,
  MCPServerStatus,
  SkillIssue,
  SkillRecord,
} from '@/api/types';
import { ConfirmDialog, LoadingSpinner, toast } from '@/components/common';
import {
  McpServerEditorSheet,
  SkillImportSheet,
} from '@/components/settings';
import {
  BottomSheetModal,
  EmptyState,
  PillBadge,
  PrimaryButton,
  SegmentedTabs,
  SurfaceCard,
  type PillBadgeTone,
} from '@/components/ui';
import { useUIStore } from '@/stores/useUIStore';
import { useTheme } from '@/theme';

type CapabilitiesTab = 'skills' | 'mcp';
type SkillScopeMode = 'global' | 'card';

const MCP_STATUS_META: Record<
  MCPServerStatus,
  { label: string; tone: PillBadgeTone }
> = {
  connected: { label: '已连接', tone: 'online' },
  connecting: { label: '连接中', tone: 'running' },
  degraded: { label: '降级运行', tone: 'warn' },
  standby: { label: '待机探活', tone: 'warn' },
  failed: { label: '连接失败', tone: 'danger' },
  stopped: { label: '已停止', tone: 'neutral' },
};

function formatExposeRole(role: string): string {
  if (role === 'main') {
    return '演员 (main)';
  }
  if (role === 'back') {
    return '导演 (back)';
  }
  if (role === 'media_worker') {
    return '生图 (media_worker)';
  }
  return role;
}

// =============================================================================
// 页签 1：Skills 技能库
// =============================================================================

function SkillsTabContent({ cards }: { cards: CardRecord[] }) {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);

  const [scopeMode, setScopeMode] = useState<SkillScopeMode>('global');
  const [selectedCardId, setSelectedCardId] = useState<string>(
    () => cards[0]?.id ?? '',
  );
  const [agentScope, setAgentScope] = useState<'main' | 'back'>('main');
  const [importSheetOpen, setImportSheetOpen] = useState(false);
  const [inspectSkill, setInspectSkill] = useState<SkillRecord | null>(null);
  const [activeFilePath, setActiveFilePath] = useState<string>('SKILL.md');
  const [deletingSkill, setDeletingSkill] = useState<SkillRecord | null>(null);

  // 防剧透守卫：关闭导演调试视角时自动撤回 back
  useEffect(() => {
    if (!directorDebugMode && agentScope === 'back') {
      setAgentScope('main');
    }
  }, [directorDebugMode, agentScope]);

  useEffect(() => {
    if (!selectedCardId && cards.length > 0) {
      setSelectedCardId(cards[0].id);
    }
  }, [cards, selectedCardId]);

  const effectiveAgent: 'main' | 'back' = directorDebugMode
    ? agentScope
    : 'main';

  const queryParams = useMemo(() => {
    if (scopeMode === 'global') {
      return undefined;
    }
    return {
      card_id: selectedCardId || undefined,
      agent: effectiveAgent,
    };
  }, [scopeMode, selectedCardId, effectiveAgent]);

  const {
    data: skills = [],
    isLoading,
    isFetching,
    error,
    refetch,
  } = useQuery({
    queryKey: queryKeys.skills(queryParams),
    queryFn: () => listSkills(queryParams),
    enabled: scopeMode === 'global' || Boolean(selectedCardId),
    staleTime: 20_000,
  });

  const {
    data: skillDetail,
    isLoading: loadingDetail,
    error: detailError,
  } = useQuery({
    queryKey: [
      'skill-detail',
      inspectSkill?.name ?? '',
      scopeMode,
      selectedCardId,
      effectiveAgent,
      activeFilePath,
    ],
    queryFn: () =>
      getSkillDetail({
        name: inspectSkill!.name,
        card_id: scopeMode === 'card' ? selectedCardId : undefined,
        agent: scopeMode === 'card' ? effectiveAgent : undefined,
        file_path:
          activeFilePath === 'SKILL.md' ? undefined : activeFilePath,
      }),
    enabled: Boolean(inspectSkill),
    staleTime: 10_000,
  });

  const deleteSkillMutation = useMutation({
    mutationFn: (skill: SkillRecord) =>
      deleteSkill({
        name: skill.name,
        scope: scopeMode,
        card_id: scopeMode === 'card' ? selectedCardId : undefined,
        agent: scopeMode === 'card' ? effectiveAgent : undefined,
      }),
    onSuccess: (res) => {
      setDeletingSkill(null);
      if (inspectSkill?.name === res.name) {
        setInspectSkill(null);
      }
      void queryClient.invalidateQueries({ queryKey: ['skills'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(`已删除技能「${res.name}」`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除技能失败');
    },
  });

  const refreshMutation = useMutation({
    mutationFn: () => refreshSkills(queryParams),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.skills(queryParams), res.skills);
      void queryClient.invalidateQueries({ queryKey: ['skills'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(
        `已刷新 Skills（同步 ${res.synced_cards} 张角色卡，发现 ${res.count} 个技能）`,
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '刷新 Skills 失败');
    },
  });

  const renderIssueItem = (issue: SkillIssue, idx: number) => {
    const isErr = issue.level === 'error';
    const isWarn = issue.level === 'warning';
    const fg = isErr
      ? colors.danger
      : isWarn
        ? colors.directorWarn
        : colors.foregroundMuted;
    const bg = isErr
      ? colors.dangerSoft
      : isWarn
        ? colors.warnSoft
        : colors.sidebar;
    const label = isErr ? '错误' : isWarn ? '警告' : '提示';

    return (
      <View
        key={idx}
        style={[styles.issueRow, { backgroundColor: bg, borderRadius: radii.sm }]}
      >
        {isErr ? (
          <AlertCircle size={13} color={fg} />
        ) : isWarn ? (
          <AlertTriangle size={13} color={fg} />
        ) : (
          <Info size={13} color={fg} />
        )}
        <Text style={{ flex: 1, fontSize: 11.5, lineHeight: 16, color: fg }}>
          [{label}] {issue.message}
        </Text>
      </View>
    );
  };

  return (
    <>
      <ScrollView
        style={styles.tabScroll}
        contentContainerStyle={styles.tabContent}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={isFetching || refreshMutation.isPending}
            onRefresh={() => refreshMutation.mutate()}
            tintColor={colors.accent}
          />
        }
      >
        {/* 作用域选择与操作条 */}
        <SurfaceCard variant="card" style={{ gap: 10 }}>
          <SegmentedTabs<SkillScopeMode>
            size="sm"
            value={scopeMode}
            onChange={setScopeMode}
            options={[
              { value: 'global', label: '全局共享 Skills' },
              {
                value: 'card',
                label: '角色卡专属 Skills',
                disabled: cards.length === 0,
              },
            ]}
          />

          {scopeMode === 'card' && cards.length > 0 ? (
            <>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 6 }}
              >
                {cards.map((card) => {
                  const active = selectedCardId === card.id;
                  return (
                    <Pressable
                      key={card.id}
                      onPress={() => setSelectedCardId(card.id)}
                      style={[
                        styles.chipPill,
                        {
                          backgroundColor: active
                            ? colors.accentSoft
                            : colors.background,
                          borderColor: active ? colors.accent : colors.border,
                          borderRadius: radii.pill,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 12.5,
                          fontWeight: active ? '600' : '500',
                          color: active ? colors.accent : colors.foreground,
                        }}
                      >
                        {card.name}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>

              <View style={styles.agentRow}>
                <Pressable
                  onPress={() => setAgentScope('main')}
                  style={[
                    styles.chipPill,
                    {
                      backgroundColor:
                        effectiveAgent === 'main'
                          ? colors.accentSoft
                          : colors.background,
                      borderColor:
                        effectiveAgent === 'main'
                          ? colors.accent
                          : colors.border,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: effectiveAgent === 'main' ? '600' : '500',
                      color:
                        effectiveAgent === 'main'
                          ? colors.accent
                          : colors.foregroundMuted,
                    }}
                  >
                    演员工作区（main）
                  </Text>
                </Pressable>

                {directorDebugMode ? (
                  <Pressable
                    onPress={() => setAgentScope('back')}
                    style={[
                      styles.chipPill,
                      {
                        backgroundColor:
                          effectiveAgent === 'back'
                            ? colors.warnSoft
                            : colors.background,
                        borderColor:
                          effectiveAgent === 'back'
                            ? colors.directorWarn
                            : colors.border,
                        borderRadius: radii.pill,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: effectiveAgent === 'back' ? '600' : '500',
                        color:
                          effectiveAgent === 'back'
                            ? colors.directorWarn
                            : colors.foregroundMuted,
                      }}
                    >
                      导演工作区（back）
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </>
          ) : null}

          <View style={styles.twoColBtns}>
            <PrimaryButton
              testID="cap-import-skill-btn"
              label="导入技能包"
              variant="secondary"
              size="sm"
              icon={<FolderInput size={14} color={colors.accent} />}
              onPress={() => setImportSheetOpen(true)}
              style={{ flex: 1 }}
            />
            <PrimaryButton
              testID="cap-refresh-skills-btn"
              label="刷新技能目录"
              variant="primary"
              size="sm"
              loading={refreshMutation.isPending}
              icon={<RefreshCw size={14} color={colors.primaryFg} />}
              onPress={() => refreshMutation.mutate()}
              style={{ flex: 1 }}
            />
          </View>
        </SurfaceCard>

        {scopeMode === 'card' && !directorDebugMode ? (
          <SurfaceCard variant="sidebar" style={{ flexDirection: 'row', gap: 8 }}>
            <EyeOff size={15} color={colors.accent} />
            <Text
              style={{
                flex: 1,
                fontSize: 12,
                lineHeight: 17,
                color: colors.foregroundMuted,
              }}
            >
              防剧透模式：已隐藏单卡导演工作区（back）Skills。如需查看或导入导演侧技能，请先开启「导演调试视角」。
            </Text>
          </SurfaceCard>
        ) : null}

        {/* Skills 列表 */}
        {error ? (
          <EmptyState
            icon={<AlertCircle size={24} color={colors.danger} />}
            title="获取技能列表失败"
            description={error instanceof Error ? error.message : '未知错误'}
            actionLabel="重试"
            onAction={() => void refetch()}
          />
        ) : isLoading ? (
          <LoadingSpinner label="正在加载 Skills 目录..." />
        ) : skills.length === 0 ? (
          <EmptyState
            icon={<Sparkles size={24} color={colors.foregroundMuted} />}
            title="当前作用域暂无已发现的 Skill"
            description="点击上方「导入技能包」选择 .zip 技能压缩包或 SKILL.md 文件导入，或放置至服务端目录后刷新。"
            actionLabel="导入技能包"
            onAction={() => setImportSheetOpen(true)}
          />
        ) : (
          <View style={{ gap: 12 }}>
            {skills.map((skill) => {
              const hasErrors = skill.issues.some((i) => i.level === 'error');
              const hasWarnings = skill.issues.some(
                (i) => i.level === 'warning',
              );

              return (
                <SurfaceCard
                  key={`${skill.name}-${skill.is_shared ? 'shared' : 'local'}`}
                  testID={`skill-card-${skill.name}`}
                  variant="card"
                  style={{ gap: 10 }}
                >
                  <View style={styles.rowBetween}>
                    <View style={styles.skillTitleRow}>
                      <Text
                        style={{
                          fontSize: 14.5,
                          fontFamily: 'monospace',
                          fontWeight: '600',
                          color: colors.foreground,
                        }}
                      >
                        {skill.name}
                      </Text>
                      <PillBadge
                        label={skill.is_shared ? '全局共享' : '角色专属'}
                        tone={skill.is_shared ? 'accent' : 'online'}
                      />
                    </View>

                    {skill.issues.length === 0 ? (
                      <PillBadge
                        label="校验通过"
                        tone="online"
                        icon={
                          <CheckCircle2
                            size={10}
                            color={colors.statusDotOnline}
                          />
                        }
                      />
                    ) : (
                      <PillBadge
                        label={`${skill.issues.length} 项告警`}
                        tone={
                          hasErrors
                            ? 'danger'
                            : hasWarnings
                              ? 'warn'
                              : 'neutral'
                        }
                        icon={
                          <AlertTriangle
                            size={10}
                            color={
                              hasErrors ? colors.danger : colors.directorWarn
                            }
                          />
                        }
                      />
                    )}
                  </View>

                  <Text
                    style={{
                      fontSize: 12.5,
                      lineHeight: 19,
                      color: colors.foregroundMuted,
                    }}
                  >
                    {skill.description || '未提供技能描述'}
                  </Text>

                  <SurfaceCard variant="background" style={{ gap: 6 }}>
                    <View style={styles.metaGrid}>
                      <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                        许可证：
                        <Text
                          style={{
                            fontFamily: 'monospace',
                            color: colors.foreground,
                          }}
                        >
                          {skill.license || '-'}
                        </Text>
                      </Text>
                      <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                        兼容性：
                        <Text style={{ color: colors.foreground }}>
                          {skill.compatibility || '-'}
                        </Text>
                      </Text>
                    </View>
                    {skill.metadata && Object.keys(skill.metadata).length > 0 ? (
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
                        {Object.entries(skill.metadata).map(([k, v]) => (
                          <PillBadge
                            key={`meta-${k}`}
                            label={`${k}: ${v}`}
                            tone="neutral"
                          />
                        ))}
                      </View>
                    ) : null}

                    {skill.allowed_tools ? (
                      <View style={styles.inlineTopRow}>
                        <Wrench size={12} color={colors.accent} />
                        <Text
                          style={{
                            flex: 1,
                            fontSize: 11.5,
                            fontFamily: 'monospace',
                            color: colors.foreground,
                          }}
                        >
                          允许工具：{skill.allowed_tools}
                        </Text>
                      </View>
                    ) : null}

                    {skill.allowed_env.length > 0 ? (
                      <View style={styles.inlineTopRow}>
                        <KeyRound size={12} color={colors.accent} />
                        <View style={styles.wrapBadges}>
                          {skill.allowed_env.map((envKey) => (
                            <PillBadge
                              key={envKey}
                              label={envKey}
                              tone="neutral"
                            />
                          ))}
                        </View>
                      </View>
                    ) : null}
                  </SurfaceCard>

                  {skill.issues.length > 0 ? (
                    <View style={{ gap: 6 }}>
                      {skill.issues.map(renderIssueItem)}
                    </View>
                  ) : null}

                  <View style={styles.twoColBtns}>
                    <PrimaryButton
                      testID={`skill-inspect-${skill.name}`}
                      label="查看源码"
                      variant="secondary"
                      size="sm"
                      icon={<FileCode2 size={14} color={colors.accent} />}
                      onPress={() => {
                        setActiveFilePath('SKILL.md');
                        setInspectSkill(skill);
                      }}
                      style={{ flex: 1 }}
                    />
                    {scopeMode === 'global' || !skill.is_shared ? (
                      <PrimaryButton
                        testID={`skill-delete-${skill.name}`}
                        label="删除"
                        variant="ghost"
                        size="sm"
                        icon={<Trash2 size={14} color={colors.danger} />}
                        onPress={() => setDeletingSkill(skill)}
                      />
                    ) : null}
                  </View>
                </SurfaceCard>
              );
            })}
          </View>
        )}
      </ScrollView>

      <BottomSheetModal
        visible={Boolean(inspectSkill)}
        onClose={() => setInspectSkill(null)}
        title={inspectSkill ? `技能源码 · ${inspectSkill.name}` : '技能源码'}
        subtitle={
          skillDetail
            ? `${skillDetail.selected_file_path || 'SKILL.md'} · 共 ${skillDetail.files.length} 个文件`
            : '正在读取技能目录...'
        }
      >
        <View style={{ gap: 10 }}>
          {skillDetail && skillDetail.files.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 6 }}
            >
              {skillDetail.files.map((fileItem) => {
                const currentPath =
                  skillDetail.selected_file_path || activeFilePath || 'SKILL.md';
                const active = fileItem.path === currentPath;
                return (
                  <Pressable
                    key={fileItem.path}
                    onPress={() => setActiveFilePath(fileItem.path)}
                    style={[
                      styles.chipPill,
                      {
                        backgroundColor: active
                          ? colors.accentSoft
                          : colors.background,
                        borderColor: active ? colors.accent : colors.border,
                        borderRadius: radii.pill,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11.5,
                        fontFamily: 'monospace',
                        color: active ? colors.accent : colors.foreground,
                      }}
                    >
                      {fileItem.path}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          {loadingDetail ? (
            <LoadingSpinner label="正在加载技能文件内容..." />
          ) : detailError ? (
            <Text style={{ fontSize: 12.5, color: colors.danger }}>
              {detailError instanceof Error ? detailError.message : '读取失败'}
            </Text>
          ) : (
            <SurfaceCard variant="background">
              <ScrollView style={{ maxHeight: 380 }} nestedScrollEnabled>
                <Text
                  selectable
                  style={{
                    fontSize: 11.5,
                    fontFamily: 'monospace',
                    lineHeight: 17,
                    color: colors.foreground,
                  }}
                >
                  {(activeFilePath === 'SKILL.md'
                    ? skillDetail?.skill_md
                    : skillDetail?.selected_file_content ??
                      skillDetail?.skill_md) || '（文件为空）'}
                </Text>
              </ScrollView>
            </SurfaceCard>
          )}
        </View>
      </BottomSheetModal>

      <ConfirmDialog
        visible={Boolean(deletingSkill)}
        destructive
        title={
          deletingSkill ? `确认删除技能「${deletingSkill.name}」？` : '确认删除技能？'
        }
        description={
          scopeMode === 'global'
            ? '将删除全局共享技能目录并同步移除所有角色卡中的对应软链接，此操作不可撤销。'
            : '将永久删除该角色卡专属技能目录，此操作不可撤销。'
        }
        confirmLabel="确认删除"
        cancelLabel="取消"
        loading={deleteSkillMutation.isPending}
        onCancel={() => {
          if (!deleteSkillMutation.isPending) {
            setDeletingSkill(null);
          }
        }}
        onConfirm={() => {
          if (deletingSkill) {
            deleteSkillMutation.mutate(deletingSkill);
          }
        }}
      />

      <SkillImportSheet
        visible={importSheetOpen}
        cards={cards}
        defaultScope={scopeMode}
        defaultCardId={selectedCardId}
        defaultAgent={effectiveAgent}
        onClose={() => setImportSheetOpen(false)}
        onImported={(res) => {
          setImportSheetOpen(false);
          void queryClient.invalidateQueries({ queryKey: ['skills'] });
          void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
          if (res.target_scope === 'global') {
            setScopeMode('global');
          } else if (res.card_id) {
            setScopeMode('card');
            setSelectedCardId(res.card_id);
            setAgentScope(
              directorDebugMode && res.agent === 'back' ? 'back' : 'main',
            );
          }
        }}
      />
    </>
  );
}

// =============================================================================
// 页签 2：MCP 服务
// =============================================================================

function McpTabContent() {
  const { colors, radii, touchTarget } = useTheme();
  const queryClient = useQueryClient();

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<MCPServerRecord | null>(
    null,
  );
  const [deletingServer, setDeletingServer] = useState<MCPServerRecord | null>(
    null,
  );
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);
  const [togglingServerId, setTogglingServerId] = useState<string | null>(null);
  const [togglingToolKey, setTogglingToolKey] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  const {
    data: servers = [],
    isLoading,
    isFetching,
    error,
    refetch,
  } = useQuery({
    queryKey: queryKeys.mcpServers,
    queryFn: listMcpServers,
    staleTime: 10_000,
    refetchInterval: (query) => {
      const list = query.state.data ?? [];
      const hasTransitioning = list.some(
        (s) => s.status === 'connecting' || s.status === 'degraded',
      );
      return hasTransitioning ? 3_000 : false;
    },
  });

  const reloadMutation = useMutation({
    mutationFn: reloadMcpServers,
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.mcpServers, updated);
      const connectedCount = updated.filter(
        (s) => s.status === 'connected',
      ).length;
      const failedCount = updated.filter(
        (s) => s.status === 'failed' || s.status === 'degraded',
      ).length;
      if (failedCount > 0) {
        toast.warn(
          `MCP 重载完成：${connectedCount} 个正常，${failedCount} 个异常/降级`,
        );
      } else {
        toast.success(
          `MCP 重载完成：共 ${updated.length} 个服务，${connectedCount} 个已就绪`,
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '重载全部 MCP 失败');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (serverId: string) => deleteMcpServer(serverId),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.mcpServers, res.servers);
      toast.success(`已删除 MCP 服务「${res.id}」`);
      setDeletingServer(null);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除 MCP 服务失败');
    },
  });

  const handleReconnect = async (serverId: string) => {
    setReconnectingId(serverId);
    try {
      const res = await reconnectMcpServer(serverId);
      queryClient.setQueryData(queryKeys.mcpServers, res.servers);
      if (res.server.status === 'connected') {
        toast.success(
          `「${serverId}」已重新连接（${res.server.tools.length} 个工具）`,
        );
      } else if (res.server.auto_disabled) {
        toast.warn(`「${serverId}」无法连接，连续重试失败后已自动禁用`);
      } else {
        toast.warn(
          `「${serverId}」重连未就绪：${res.server.last_error || res.server.status}`,
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '重连 MCP 服务失败');
    } finally {
      setReconnectingId(null);
    }
  };

  const handleToggleServerEnabled = async (
    serverId: string,
    nextEnabled: boolean,
  ) => {
    if (togglingServerId === serverId) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    setTogglingServerId(serverId);
    try {
      const res = await setMcpServerEnabled(serverId, nextEnabled);
      queryClient.setQueryData(queryKeys.mcpServers, res.servers);
      if (!nextEnabled) {
        toast.success(`已停用 MCP 服务「${serverId}」`);
      } else if (res.server.status === 'connected') {
        toast.success(
          `已启用并连接 MCP「${serverId}」（${res.server.tools.length} 个工具）`,
        );
      } else if (res.server.auto_disabled) {
        toast.warn(`「${serverId}」连续重试失败，已再次自动禁用`);
      } else {
        toast.warn(
          `已尝试启用「${serverId}」，当前状态：${MCP_STATUS_META[res.server.status]?.label ?? res.server.status}`,
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换 MCP 启用状态失败');
    } finally {
      setTogglingServerId(null);
    }
  };

  const handleToggleToolEnabled = async (
    serverId: string,
    rawToolName: string,
    nextEnabled: boolean,
  ) => {
    const key = `${serverId}::${rawToolName}`;
    if (togglingToolKey === key) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    setTogglingToolKey(key);
    try {
      const res = await setMcpToolEnabled(serverId, rawToolName, nextEnabled);
      queryClient.setQueryData(queryKeys.mcpServers, res.servers);
      toast.success(
        nextEnabled
          ? `已启用工具「${rawToolName}」`
          : `已停用工具「${rawToolName}」`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换工具启用状态失败');
    } finally {
      setTogglingToolKey(null);
    }
  };

  const toggleExpanded = (serverId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(serverId)) {
        next.delete(serverId);
      } else {
        next.add(serverId);
      }
      return next;
    });
  };

  const connectedCount = useMemo(
    () => servers.filter((s) => s.status === 'connected').length,
    [servers],
  );
  const enabledTools = useMemo(
    () =>
      servers.reduce(
        (acc, s) =>
          acc +
          (s.enabled === false
            ? 0
            : s.tools.filter((t) => t.enabled !== false).length),
        0,
      ),
    [servers],
  );
  const totalTools = useMemo(
    () => servers.reduce((acc, s) => acc + s.tools.length, 0),
    [servers],
  );

  return (
    <>
      <ScrollView
        style={styles.tabScroll}
        contentContainerStyle={styles.tabContent}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={isFetching || reloadMutation.isPending}
            onRefresh={() => void refetch()}
            tintColor={colors.accent}
          />
        }
      >
        {/* 顶部摘要与操作栏 */}
        <SurfaceCard variant="card" style={{ gap: 10 }}>
          <View style={styles.rowBetween}>
            <View style={styles.inlineRow}>
              <Plug size={15} color={colors.accent} />
              <Text style={{ fontSize: 14, fontWeight: '600', color: colors.foreground }}>
                受管 MCP 连接池
              </Text>
            </View>
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              已连接{' '}
              <Text style={{ fontWeight: '700', color: colors.statusDotOnline }}>
                {connectedCount}
              </Text>
              /{servers.length} · 启用工具 {enabledTools}/{totalTools}
            </Text>
          </View>

          <View style={styles.twoColBtns}>
            <PrimaryButton
              testID="cap-add-mcp-btn"
              label="新增 MCP 服务"
              variant="primary"
              size="sm"
              icon={<Plus size={14} color={colors.primaryFg} />}
              onPress={() => {
                setEditingServer(null);
                setEditorOpen(true);
              }}
              style={{ flex: 1 }}
            />
            <PrimaryButton
              testID="cap-reload-mcp-btn"
              label="重载全部 MCP"
              variant="secondary"
              size="sm"
              loading={reloadMutation.isPending}
              icon={<RefreshCw size={14} color={colors.foreground} />}
              onPress={() => reloadMutation.mutate()}
              style={{ flex: 1 }}
            />
          </View>
        </SurfaceCard>

        {error ? (
          <EmptyState
            icon={<AlertCircle size={24} color={colors.danger} />}
            title="拉取 MCP 服务列表失败"
            description={error instanceof Error ? error.message : '未知错误'}
            actionLabel="重试"
            onAction={() => void refetch()}
          />
        ) : isLoading ? (
          <LoadingSpinner label="正在加载 MCP 服务列表..." />
        ) : servers.length === 0 ? (
          <EmptyState
            icon={<Plug size={24} color={colors.foregroundMuted} />}
            title="暂未配置受管 MCP Server"
            description="支持在线添加 Streamable HTTP 或 Stdio 本地进程类型的 MCP 工具服务，保存后即时热连接。"
            actionLabel="新增 MCP 服务"
            onAction={() => {
              setEditingServer(null);
              setEditorOpen(true);
            }}
          />
        ) : (
          <View style={{ gap: 12 }}>
            {servers.map((server) => {
              const isServerEnabled = server.enabled !== false;
              const isAutoDisabled = Boolean(server.auto_disabled);
              const statusMeta = !isServerEnabled
                ? isAutoDisabled
                  ? { label: '重试失败已禁用', tone: 'danger' as const }
                  : { label: '已停用', tone: 'neutral' as const }
                : MCP_STATUS_META[server.status] ?? MCP_STATUS_META.stopped;
              const isExpanded = expandedIds.has(server.id);
              const isReconnecting = reconnectingId === server.id;
              const isTogglingServer = togglingServerId === server.id;
              const enabledInServer = server.tools.filter(
                (t) => t.enabled !== false,
              ).length;
              const endpointSummary =
                server.transport === 'streamable_http'
                  ? server.config?.url
                  : server.config?.command
                    ? [server.config.command, ...(server.config.args ?? [])].join(
                        ' ',
                      )
                    : null;

              return (
                <SurfaceCard
                  key={server.id}
                  testID={`mcp-card-${server.id}`}
                  variant="card"
                  padded={false}
                >
                  {/* 卡片头部（点击展开/折叠工具清单） */}
                  <Pressable
                    onPress={() => toggleExpanded(server.id)}
                    style={styles.mcpHeader}
                  >
                    <View style={styles.rowBetween}>
                      <View style={styles.mcpTitleWrap}>
                        {isExpanded ? (
                          <ChevronDown size={16} color={colors.foregroundMuted} />
                        ) : (
                          <ChevronRight size={16} color={colors.foregroundMuted} />
                        )}
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 14.5,
                            fontFamily: 'monospace',
                            fontWeight: '600',
                            color: colors.foreground,
                            flexShrink: 1,
                          }}
                        >
                          {server.id}
                        </Text>
                      </View>
                      <PillBadge
                        label={statusMeta.label}
                        tone={statusMeta.tone}
                        dot
                      />
                    </View>

                    <View style={styles.wrapBadges}>
                      <PillBadge
                        label={server.transport}
                        tone="neutral"
                        icon={
                          server.transport === 'stdio' ? (
                            <Terminal size={10} color={colors.foregroundMuted} />
                          ) : (
                            <Globe size={10} color={colors.foregroundMuted} />
                          )
                        }
                      />
                      <PillBadge
                        label={
                          server.tools.length > 0 &&
                          enabledInServer < server.tools.length
                            ? `${enabledInServer}/${server.tools.length} 个工具启用`
                            : `${server.tools.length} 个工具`
                        }
                        tone="accent"
                        icon={<Cpu size={10} color={colors.accent} />}
                      />
                      {server.expose_to.map((role) => (
                        <PillBadge
                          key={role}
                          label={formatExposeRole(role)}
                          tone={role === 'back' ? 'warn' : 'neutral'}
                        />
                      ))}
                    </View>
                  </Pressable>

                  {/* 错误诊断信息（含自动禁用一键再启用提示） */}
                  {server.last_error ? (
                    <View
                      style={[
                        styles.mcpErrorBar,
                        {
                          backgroundColor: colors.dangerSoft,
                          borderTopColor: colors.borderSubtle,
                        },
                      ]}
                    >
                      <AlertCircle size={14} color={colors.danger} />
                      <Text
                        style={{
                          flex: 1,
                          fontSize: 12,
                          lineHeight: 17,
                          color: colors.danger,
                        }}
                      >
                        {server.last_error}
                      </Text>
                    </View>
                  ) : null}

                  {/* 单节点操作条：启用开关 + 重连/重新启用 + 展开 + 编辑/删除 */}
                  <View
                    style={[
                      styles.mcpActionBar,
                      {
                        borderTopColor: colors.borderSubtle,
                        borderBottomColor: colors.borderSubtle,
                        borderBottomWidth: isExpanded
                          ? StyleSheet.hairlineWidth * 2
                          : 0,
                      },
                    ]}
                  >
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      <Switch
                        testID={`mcp-toggle-${server.id}`}
                        value={isServerEnabled}
                        disabled={isTogglingServer || isReconnecting}
                        onValueChange={(nextVal) =>
                          void handleToggleServerEnabled(server.id, nextVal)
                        }
                        trackColor={{
                          false: colors.border,
                          true: colors.accent,
                        }}
                        thumbColor="#FFFFFF"
                      />
                      <Text
                        style={{
                          fontSize: 11.5,
                          fontWeight: '600',
                          color: isServerEnabled
                            ? colors.foreground
                            : colors.foregroundMuted,
                        }}
                      >
                        {isTogglingServer
                          ? '切换中'
                          : isServerEnabled
                            ? '启用'
                            : '停用'}
                      </Text>
                    </View>

                    {isServerEnabled ? (
                      <Pressable
                        disabled={isReconnecting || isTogglingServer}
                        onPress={() => void handleReconnect(server.id)}
                        style={[
                          styles.mcpActionBtn,
                          {
                            backgroundColor: colors.background,
                            borderColor: colors.border,
                            borderRadius: radii.md,
                            opacity: isReconnecting ? 0.55 : 1,
                          },
                        ]}
                      >
                        {isReconnecting ? (
                          <ActivityIndicator size="small" color={colors.accent} />
                        ) : (
                          <RotateCw size={13} color={colors.accent} />
                        )}
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: '600',
                            color: colors.foreground,
                          }}
                        >
                          重连
                        </Text>
                      </Pressable>
                    ) : (
                      <Pressable
                        disabled={isTogglingServer || isReconnecting}
                        onPress={() =>
                          void handleToggleServerEnabled(server.id, true)
                        }
                        style={[
                          styles.mcpActionBtn,
                          {
                            backgroundColor: colors.primary,
                            borderColor: colors.primary,
                            borderRadius: radii.md,
                            opacity: isTogglingServer ? 0.6 : 1,
                          },
                        ]}
                      >
                        {isTogglingServer ? (
                          <ActivityIndicator size="small" color={colors.primaryFg} />
                        ) : (
                          <RotateCw size={13} color={colors.primaryFg} />
                        )}
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: '600',
                            color: colors.primaryFg,
                          }}
                        >
                          重新启用
                        </Text>
                      </Pressable>
                    )}

                    <Pressable
                      onPress={() => toggleExpanded(server.id)}
                      style={[
                        styles.mcpActionBtn,
                        {
                          backgroundColor: colors.background,
                          borderColor: colors.border,
                          borderRadius: radii.md,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '500',
                          color: colors.foregroundMuted,
                        }}
                      >
                        {isExpanded ? '收起工具' : '展开工具'}
                      </Text>
                    </Pressable>

                    <View style={styles.mcpRightIcons}>
                      <Pressable
                        hitSlop={touchTarget.hitSlop}
                        accessibilityRole="button"
                        accessibilityLabel={`编辑 MCP ${server.id}`}
                        onPress={() => {
                          setEditingServer(server);
                          setEditorOpen(true);
                        }}
                        style={[
                          styles.iconSquareBtn,
                          {
                            backgroundColor: colors.background,
                            borderColor: colors.border,
                            borderRadius: radii.sm,
                          },
                        ]}
                      >
                        <Edit3 size={14} color={colors.foregroundMuted} />
                      </Pressable>

                      <Pressable
                        hitSlop={touchTarget.hitSlop}
                        accessibilityRole="button"
                        accessibilityLabel={`删除 MCP ${server.id}`}
                        onPress={() => setDeletingServer(server)}
                        style={[
                          styles.iconSquareBtn,
                          {
                            backgroundColor: colors.dangerSoft,
                            borderColor: colors.dangerSoft,
                            borderRadius: radii.sm,
                          },
                        ]}
                      >
                        <Trash2 size={14} color={colors.danger} />
                      </Pressable>
                    </View>
                  </View>

                  {/* 展开详情与已发现工具列表（支持单工具热启用/停用） */}
                  {isExpanded ? (
                    <View style={styles.toolsSection}>
                      {endpointSummary ? (
                        <View
                          style={[
                            styles.endpointBox,
                            {
                              backgroundColor: colors.background,
                              borderColor: colors.borderSubtle,
                              borderRadius: radii.sm,
                            },
                          ]}
                        >
                          <ShieldCheck size={12} color={colors.accent} />
                          <Text
                            style={{
                              flex: 1,
                              fontSize: 11.5,
                              fontFamily: 'monospace',
                              color: colors.foregroundMuted,
                            }}
                          >
                            {endpointSummary}
                          </Text>
                        </View>
                      ) : null}

                      {server.tools.length === 0 ? (
                        <Text
                          style={{
                            textAlign: 'center',
                            paddingVertical: 12,
                            fontSize: 12,
                            color: colors.foregroundMuted,
                          }}
                        >
                          {isServerEnabled
                            ? '当前未发现可用工具'
                            : '该服务当前已停用，启用后可查看并管理下属工具'}
                        </Text>
                      ) : (
                        <View style={{ gap: 8 }}>
                          {server.tools.map((tool) => {
                            const isToolEnabled = tool.enabled !== false;
                            const toolKey = `${server.id}::${tool.raw_name}`;
                            const isTogglingTool = togglingToolKey === toolKey;
                            return (
                              <View
                                key={tool.exposed_name}
                                style={[
                                  styles.toolItemCard,
                                  {
                                    backgroundColor: colors.background,
                                    borderColor: !isToolEnabled
                                      ? colors.borderSubtle
                                      : tool.is_image_tool
                                        ? colors.accent
                                        : colors.borderSubtle,
                                    borderRadius: radii.md,
                                    opacity: isToolEnabled ? 1 : 0.65,
                                  },
                                ]}
                              >
                                <View style={styles.rowBetween}>
                                  <View
                                    style={{
                                      flex: 1,
                                      flexDirection: 'row',
                                      flexWrap: 'wrap',
                                      alignItems: 'center',
                                      gap: 6,
                                    }}
                                  >
                                    <Text
                                      style={{
                                        fontSize: 12.5,
                                        fontFamily: 'monospace',
                                        fontWeight: '600',
                                        color: colors.foreground,
                                      }}
                                    >
                                      {tool.exposed_name}
                                    </Text>
                                    {tool.is_image_tool ? (
                                      <PillBadge
                                        label="生图工具"
                                        tone="accent"
                                        icon={
                                          <ImageIcon
                                            size={10}
                                            color={colors.accent}
                                          />
                                        }
                                      />
                                    ) : null}
                                    {!isToolEnabled ? (
                                      <PillBadge label="已停用" tone="neutral" />
                                    ) : null}
                                  </View>

                                  <Switch
                                    testID={`mcp-tool-toggle-${tool.exposed_name}`}
                                    value={isToolEnabled}
                                    disabled={isTogglingTool}
                                    onValueChange={(nextVal) =>
                                      void handleToggleToolEnabled(
                                        server.id,
                                        tool.raw_name,
                                        nextVal,
                                      )
                                    }
                                    trackColor={{
                                      false: colors.border,
                                      true: colors.accent,
                                    }}
                                    thumbColor="#FFFFFF"
                                  />
                                </View>
                                {tool.raw_name !== tool.exposed_name ? (
                                  <Text
                                    style={{
                                      fontSize: 11,
                                      fontFamily: 'monospace',
                                      color: colors.foregroundExtraMuted,
                                    }}
                                  >
                                    原始名：{tool.raw_name}
                                  </Text>
                                ) : null}
                                <Text
                                  style={{
                                    fontSize: 12,
                                    lineHeight: 17,
                                    color: colors.foregroundMuted,
                                  }}
                                >
                                  {tool.description || '无工具描述'}
                                </Text>
                              </View>
                            );
                          })}
                        </View>
                      )}
                    </View>
                  ) : null}
                </SurfaceCard>
              );
            })}
          </View>
        )}
      </ScrollView>

      <McpServerEditorSheet
        visible={editorOpen}
        editingServer={editingServer}
        onClose={() => setEditorOpen(false)}
        onSaved={(updatedServers) => {
          queryClient.setQueryData(queryKeys.mcpServers, updatedServers);
          setEditorOpen(false);
        }}
      />

      <ConfirmDialog
        visible={Boolean(deletingServer)}
        destructive
        loading={deleteMutation.isPending}
        title="确认删除 MCP 服务"
        description={
          deletingServer
            ? `确定要删除并断开 MCP Server「${deletingServer.id}」吗？配置将从服务端 mcp_servers.json 中移除。`
            : undefined
        }
        confirmLabel="确认删除"
        onCancel={() => setDeletingServer(null)}
        onConfirm={() => {
          if (deletingServer) {
            deleteMutation.mutate(deletingServer.id);
          }
        }}
      />
    </>
  );
}

// =============================================================================
// 能力中心主页面
// =============================================================================

export default function CapabilitiesScreen() {
  const { colors, radii, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const router = useRouter();

  const [activeTab, setActiveTab] = useState<CapabilitiesTab>('skills');

  const { data: cards = [] } = useQuery({
    queryKey: queryKeys.cards,
    queryFn: listCards,
    staleTime: 20_000,
  });

  const { data: mcpServers = [] } = useQuery({
    queryKey: queryKeys.mcpServers,
    queryFn: listMcpServers,
    staleTime: 15_000,
  });

  const handleOpenMenu = () => {
    try {
      navigation.dispatch(DrawerActions.openDrawer());
    } catch {
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/(drawer)' as Href);
      }
    }
  };

  return (
    <View
      testID="capabilities-screen"
      style={[styles.screen, { backgroundColor: colors.background }]}
    >
      {/* 顶部安全区标题栏 */}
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
          testID="cap-menu-btn"
          accessibilityRole="button"
          accessibilityLabel="打开导航菜单"
          hitSlop={touchTarget.hitSlop}
          onPress={handleOpenMenu}
          style={({ pressed }) => [
            styles.iconBtn,
            {
              backgroundColor: pressed ? colors.surfaceActive : 'transparent',
              borderRadius: radii.pill,
            },
          ]}
        >
          <Menu size={20} color={colors.foreground} />
        </Pressable>

        <Text style={[styles.headerTitle, { color: colors.foreground }]}>
          能力中心
        </Text>

        <View style={{ width: 38 }} />
      </View>

      {/* 顶部双分段胶囊切换：Skills 技能库 | MCP 服务 */}
      <View
        style={[
          styles.segmentedBarWrap,
          {
            backgroundColor: colors.card,
            borderBottomColor: colors.borderSubtle,
          },
        ]}
      >
        <View
          style={[
            styles.segmentedTrack,
            {
              backgroundColor: colors.sidebar,
              borderColor: colors.borderSubtle,
              borderRadius: radii.card,
            },
          ]}
        >
          <Pressable
            testID="cap-tab-skills"
            accessibilityRole="tab"
            accessibilityState={{ selected: activeTab === 'skills' }}
            accessibilityLabel="Skills 技能库"
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              setActiveTab('skills');
            }}
            style={[
              styles.segmentedBtn,
              {
                backgroundColor:
                  activeTab === 'skills' ? colors.background : 'transparent',
                borderColor:
                  activeTab === 'skills' ? colors.border : 'transparent',
                borderWidth:
                  activeTab === 'skills' ? StyleSheet.hairlineWidth * 2 : 0,
                borderRadius: radii.md,
              },
            ]}
          >
            <Blocks
              size={14}
              color={
                activeTab === 'skills' ? colors.accent : colors.foregroundMuted
              }
            />
            <Text
              style={{
                fontSize: 13.5,
                fontWeight: activeTab === 'skills' ? '600' : '500',
                color:
                  activeTab === 'skills'
                    ? colors.foreground
                    : colors.foregroundMuted,
              }}
            >
              Skills 技能库
            </Text>
          </Pressable>

          <Pressable
            testID="cap-tab-mcp"
            accessibilityRole="tab"
            accessibilityState={{ selected: activeTab === 'mcp' }}
            accessibilityLabel="MCP 服务"
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              setActiveTab('mcp');
            }}
            style={[
              styles.segmentedBtn,
              {
                backgroundColor:
                  activeTab === 'mcp' ? colors.background : 'transparent',
                borderColor:
                  activeTab === 'mcp' ? colors.border : 'transparent',
                borderWidth:
                  activeTab === 'mcp' ? StyleSheet.hairlineWidth * 2 : 0,
                borderRadius: radii.md,
              },
            ]}
          >
            <Plug
              size={14}
              color={
                activeTab === 'mcp' ? colors.accent : colors.foregroundMuted
              }
            />
            <Text
              style={{
                fontSize: 13.5,
                fontWeight: activeTab === 'mcp' ? '600' : '500',
                color:
                  activeTab === 'mcp'
                    ? colors.foreground
                    : colors.foregroundMuted,
              }}
            >
              MCP 服务
            </Text>
            <View
              style={[
                styles.countPill,
                {
                  backgroundColor:
                    activeTab === 'mcp'
                      ? colors.accentSoft
                      : colors.surfaceActive,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: '600',
                  color:
                    activeTab === 'mcp'
                      ? colors.accent
                      : colors.foregroundMuted,
                }}
              >
                {mcpServers.length}
              </Text>
            </View>
          </Pressable>
        </View>
      </View>

      <View style={styles.body}>
        {activeTab === 'skills' ? (
          <SkillsTabContent cards={cards} />
        ) : (
          <McpTabContent />
        )}
      </View>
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
  },
  iconBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  segmentedBarWrap: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  segmentedTrack: {
    flexDirection: 'row',
    borderWidth: StyleSheet.hairlineWidth * 2,
    padding: 3,
    gap: 3,
  },
  segmentedBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 36,
    gap: 6,
  },
  countPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    minWidth: 18,
    alignItems: 'center',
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
  chipPill: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  agentRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  twoColBtns: {
    flexDirection: 'row',
    gap: 10,
  },
  rowBetween: {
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
  inlineTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
  },
  skillTitleRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  metaGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
  },
  wrapBadges: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    flex: 1,
  },
  issueRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  mcpHeader: {
    padding: 14,
    gap: 8,
  },
  mcpTitleWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  mcpErrorBar: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  mcpActionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  mcpActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  mcpRightIcons: {
    marginLeft: 'auto',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconSquareBtn: {
    width: 34,
    height: 34,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolsSection: {
    padding: 12,
    gap: 10,
  },
  endpointBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  toolItemCard: {
    borderWidth: 1,
    padding: 10,
    gap: 4,
  },
});
