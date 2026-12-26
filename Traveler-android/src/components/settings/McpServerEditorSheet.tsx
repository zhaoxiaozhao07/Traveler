/**
 * MCP Server 在线新增 / 编辑底部抽屉（McpServerEditorSheet）。
 * 100% 对齐 Traveler-web/src/components/views/CapabilitiesView.tsx：
 * 支持 streamable_http 与 stdio 两种协议，支持动态增删 headers/env 键值对且完整保留后端脱敏占位符（***）。
 */

import React, { useEffect, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  AlertCircle,
  Lock,
  Plus,
  Save,
  Trash2,
} from 'lucide-react-native';
import { upsertMcpServer } from '@/api/endpoints';
import type {
  MCPReconnectPolicy,
  MCPServerConfigPayload,
  MCPServerRecord,
} from '@/api/types';
import { toast } from '@/components/common';
import {
  BottomSheetModal,
  FormField,
  PillBadge,
  PrimaryButton,
  SegmentedTabs,
  SurfaceCard,
  SwitchRow,
} from '@/components/ui';
import { useTheme } from '@/theme';

const REDACTED_SECRET_PLACEHOLDER = '***';

const EXPOSE_ROLE_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'main', label: '演员（main）' },
  { id: 'back', label: '导演（back）' },
  { id: 'media_worker', label: '生图（media_worker）' },
];

interface KeyValueEntry {
  uid: string;
  key: string;
  value: string;
  isMasked: boolean;
  originalKey: string;
}

let kvSeq = 0;
function nextKvUid(): string {
  kvSeq += 1;
  return `kv-${kvSeq}`;
}

function recordToEntries(record?: Record<string, string>): KeyValueEntry[] {
  if (!record) {
    return [];
  }
  return Object.entries(record).map(([k, rawVal]) => {
    const val = rawVal ?? '';
    const isMasked = val.trim() === REDACTED_SECRET_PLACEHOLDER;
    return {
      uid: nextKvUid(),
      key: k,
      value: isMasked ? '' : val,
      isMasked,
      originalKey: k,
    };
  });
}

function entriesToRecord(entries: KeyValueEntry[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const trimmedKey = entry.key.trim();
    if (!trimmedKey) {
      continue;
    }
    const trimmedVal = entry.value.trim();
    if (
      entry.isMasked &&
      trimmedKey === entry.originalKey &&
      (trimmedVal === '' || trimmedVal === REDACTED_SECRET_PLACEHOLDER)
    ) {
      out[trimmedKey] = REDACTED_SECRET_PLACEHOLDER;
    } else {
      out[trimmedKey] = entry.value;
    }
  }
  return out;
}

function validateEntries(
  entries: KeyValueEntry[],
  isHeaders: boolean,
  label: string,
): string | null {
  const seen = new Set<string>();
  for (const entry of entries) {
    const trimmedKey = entry.key.trim();
    const trimmedVal = entry.value.trim();
    if (!trimmedKey && !trimmedVal && !entry.isMasked) {
      continue;
    }
    if (!trimmedKey) {
      return `请填写${label}键名或删除空行`;
    }
    const dedupeKey = isHeaders ? trimmedKey.toLowerCase() : trimmedKey;
    if (seen.has(dedupeKey)) {
      return `${label}键名「${trimmedKey}」重复`;
    }
    seen.add(dedupeKey);
    if (entry.isMasked && trimmedKey !== entry.originalKey && !trimmedVal) {
      return `已修改脱敏项「${entry.originalKey}」的键名，请重新填写密钥值`;
    }
  }
  return null;
}

export interface McpServerEditorSheetProps {
  visible: boolean;
  editingServer: MCPServerRecord | null;
  onClose: () => void;
  onSaved: (servers: MCPServerRecord[]) => void;
}

export function McpServerEditorSheet({
  visible,
  editingServer,
  onClose,
  onSaved,
}: McpServerEditorSheetProps) {
  const { colors, radii } = useTheme();
  const isEdit = Boolean(editingServer);

  const [serverId, setServerId] = useState('');
  const [transport, setTransport] = useState<'stdio' | 'streamable_http'>(
    'streamable_http',
  );
  const [enabled, setEnabled] = useState(true);
  const [url, setUrl] = useState('');
  const [headers, setHeaders] = useState<KeyValueEntry[]>([]);
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [cwd, setCwd] = useState('');
  const [envEntries, setEnvEntries] = useState<KeyValueEntry[]>([]);
  const [exposeTo, setExposeTo] = useState<string[]>(['main', 'back']);
  const [imageToolsText, setImageToolsText] = useState('');
  const [readTimeoutText, setReadTimeoutText] = useState('60');
  const [reconnectPolicy, setReconnectPolicy] =
    useState<MCPReconnectPolicy>('auto_disable');
  const [probeIntervalText, setProbeIntervalText] = useState('60');

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!visible) {
      return;
    }
    setErrors({});
    setSubmitError(null);
    const cfg = editingServer?.config;
    setServerId(editingServer?.id ?? '');
    setTransport(cfg?.transport ?? editingServer?.transport ?? 'streamable_http');
    setEnabled(cfg?.enabled ?? editingServer?.enabled ?? true);
    setUrl(cfg?.url ?? '');
    setHeaders(recordToEntries(cfg?.headers));
    setCommand(cfg?.command ?? '');
    setArgsText((cfg?.args ?? []).join('\n'));
    setCwd(cfg?.cwd ?? '');
    setEnvEntries(recordToEntries(cfg?.env));
    setExposeTo(cfg?.expose_to ?? editingServer?.expose_to ?? ['main', 'back']);
    setImageToolsText((cfg?.image_tools ?? []).join(', '));
    setReadTimeoutText(String(cfg?.read_timeout_seconds ?? 60));
    setReconnectPolicy(
      cfg?.reconnect_policy ?? editingServer?.reconnect_policy ?? 'auto_disable',
    );
    setProbeIntervalText(
      String(
        Math.round(
          cfg?.probe_interval_seconds ??
            editingServer?.probe_interval_seconds ??
            60,
        ),
      ),
    );
  }, [visible, editingServer]);

  const toggleRole = (roleId: string) => {
    setExposeTo((prev) =>
      prev.includes(roleId)
        ? prev.filter((item) => item !== roleId)
        : [...prev, roleId],
    );
  };

  const updateListEntry = (
    setter: React.Dispatch<React.SetStateAction<KeyValueEntry[]>>,
    uid: string,
    patch: Partial<Pick<KeyValueEntry, 'key' | 'value'>>,
  ) => {
    setter((prev) =>
      prev.map((item) => (item.uid === uid ? { ...item, ...patch } : item)),
    );
  };

  const removeListEntry = (
    setter: React.Dispatch<React.SetStateAction<KeyValueEntry[]>>,
    uid: string,
  ) => {
    setter((prev) => prev.filter((item) => item.uid !== uid));
  };

  const appendListEntry = (
    setter: React.Dispatch<React.SetStateAction<KeyValueEntry[]>>,
  ) => {
    setter((prev) => [
      ...prev,
      {
        uid: nextKvUid(),
        key: '',
        value: '',
        isMasked: false,
        originalKey: '',
      },
    ]);
  };

  const handleSubmit = async () => {
    const nextErrors: Record<string, string> = {};
    const cleanedId = serverId.trim();

    if (!cleanedId) {
      nextErrors.serverId = '请输入 MCP Server 标识 ID（如 fetch / filesystem）';
    } else if (cleanedId.includes('__') || /[\s/\\]/.test(cleanedId)) {
      nextErrors.serverId = 'Server ID 不能包含空格、斜杠或双下划线（__）';
    }

    if (transport === 'streamable_http') {
      if (!/^https?:\/\/.+/i.test(url.trim())) {
        nextErrors.url = 'Streamable HTTP 必须填写 http:// 或 https:// 地址';
      }
      const headerErr = validateEntries(headers, true, '请求头');
      if (headerErr) {
        nextErrors.headers = headerErr;
      }
    } else {
      if (!command.trim()) {
        nextErrors.command = 'Stdio 协议必须填写启动命令（如 npx / uvx / python）';
      }
      const envErr = validateEntries(envEntries, false, '环境变量');
      if (envErr) {
        nextErrors.env = envErr;
      }
    }

    const timeoutNum = Number.parseInt(readTimeoutText.trim(), 10);
    if (
      !/^\d+$/.test(readTimeoutText.trim()) ||
      Number.isNaN(timeoutNum) ||
      timeoutNum < 5 ||
      timeoutNum > 600
    ) {
      nextErrors.readTimeout = '调用超时必须为 5 ~ 600 之间的整数秒';
    }

    const probeNum = Number.parseInt(probeIntervalText.trim(), 10);
    if (
      reconnectPolicy === 'standby_probe' &&
      (!/^\d+$/.test(probeIntervalText.trim()) ||
        Number.isNaN(probeNum) ||
        probeNum < 10 ||
        probeNum > 600)
    ) {
      nextErrors.probeInterval = '探活间隔必须为 10 ~ 600 之间的整数秒';
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      toast.warn('请检查 MCP 配置校验提示');
      return;
    }

    setErrors({});
    setSubmitError(null);
    setSubmitting(true);

    const existingCfg = editingServer?.config;
    const argsList = argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const imageToolsList = imageToolsText
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean);

    const payload: MCPServerConfigPayload = {
      transport,
      enabled,
      mode: existingCfg?.mode ?? 'auto',
      command: transport === 'stdio' ? command.trim() : null,
      args: transport === 'stdio' ? argsList : [],
      env: transport === 'stdio' ? entriesToRecord(envEntries) : {},
      cwd: transport === 'stdio' && cwd.trim() ? cwd.trim() : null,
      url: transport === 'streamable_http' ? url.trim() : null,
      headers: transport === 'streamable_http' ? entriesToRecord(headers) : {},
      timeout: existingCfg?.timeout ?? 30,
      sse_read_timeout: existingCfg?.sse_read_timeout ?? 300,
      expose_to: exposeTo,
      image_tools: imageToolsList,
      disabled_tools:
        existingCfg?.disabled_tools ?? editingServer?.disabled_tools ?? [],
      read_timeout_seconds: timeoutNum,
      reconnect_policy: reconnectPolicy,
      probe_interval_seconds:
        reconnectPolicy === 'standby_probe' ? probeNum : 60,
    };

    try {
      const res = await upsertMcpServer(cleanedId, payload);
      if (!enabled) {
        toast.success(`已保存 MCP 配置「${cleanedId}」（停用状态）`);
      } else if (res.server.status === 'connected') {
        toast.success(
          `已连接 MCP「${cleanedId}」，发现 ${res.server.tools.length} 个工具`,
        );
      } else {
        toast.warn(
          `已保存 MCP「${cleanedId}」，当前状态：${res.server.status}${res.server.last_error ? `（${res.server.last_error}）` : ''}`,
        );
      }
      onSaved(res.servers);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存并连接 MCP 失败';
      setSubmitError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const renderKeyValueSection = (
    title: string,
    addLabel: string,
    keyPlaceholder: string,
    valPlaceholder: string,
    list: KeyValueEntry[],
    setter: React.Dispatch<React.SetStateAction<KeyValueEntry[]>>,
    errMsg?: string,
  ) => (
    <View style={{ gap: 8 }}>
      <View style={styles.sectionHeader}>
        <Text style={[styles.label, { color: colors.foreground }]}>{title}</Text>
        <Pressable
          onPress={() => appendListEntry(setter)}
          style={[
            styles.addMiniBtn,
            {
              backgroundColor: colors.card,
              borderColor: colors.border,
              borderRadius: radii.md,
            },
          ]}
        >
          <Plus size={13} color={colors.accent} />
          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.foreground }}>
            {addLabel}
          </Text>
        </Pressable>
      </View>

      {list.length === 0 ? (
        <SurfaceCard variant="card">
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            暂无配置项，可点击右上角按钮添加（支持 env:VAR_NAME 引用）。
          </Text>
        </SurfaceCard>
      ) : (
        list.map((entry) => {
          const isUnmodifiedMask =
            entry.isMasked &&
            entry.key.trim() === entry.originalKey &&
            (entry.value.trim() === '' ||
              entry.value.trim() === REDACTED_SECRET_PLACEHOLDER);
          return (
            <SurfaceCard key={entry.uid} variant="card" style={{ gap: 8 }}>
              <View style={styles.kvTopRow}>
                <View style={{ flex: 1 }}>
                  <FormField
                    monospace
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={entry.key}
                    onChangeText={(text) =>
                      updateListEntry(setter, entry.uid, { key: text })
                    }
                    placeholder={keyPlaceholder}
                  />
                </View>
                <Pressable
                  onPress={() => removeListEntry(setter, entry.uid)}
                  accessibilityRole="button"
                  accessibilityLabel="删除该键值对"
                  style={[
                    styles.iconDeleteBtn,
                    {
                      backgroundColor: colors.dangerSoft,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  <Trash2 size={15} color={colors.danger} />
                </Pressable>
              </View>

              <FormField
                monospace
                autoCapitalize="none"
                autoCorrect={false}
                value={entry.value}
                onChangeText={(text) =>
                  updateListEntry(setter, entry.uid, { value: text })
                }
                placeholder={
                  entry.isMasked
                    ? '***（已脱敏，留空保持原密钥不变）'
                    : valPlaceholder
                }
              />

              {isUnmodifiedMask ? (
                <PillBadge
                  label="保留后端原密钥"
                  tone="accent"
                  icon={<Lock size={10} color={colors.accent} />}
                />
              ) : null}
            </SurfaceCard>
          );
        })
      )}

      {errMsg ? (
        <Text style={{ fontSize: 12, color: colors.danger }}>{errMsg}</Text>
      ) : null}
    </View>
  );

  return (
    <BottomSheetModal
      visible={visible}
      onClose={onClose}
      title={isEdit ? `编辑 MCP：${editingServer?.id}` : '新增 MCP Server'}
      subtitle="保存后自动写入 mcp_servers.json 并尝试热连接"
      maxHeightRatio={0.92}
      testID="mcp-editor-sheet"
      footer={
        <View style={styles.footerRow}>
          <PrimaryButton
            label="取消"
            variant="secondary"
            size="md"
            disabled={submitting}
            onPress={onClose}
            style={{ flex: 1 }}
          />
          <PrimaryButton
            testID="mcp-save-btn"
            label={enabled ? '保存并连接' : '仅保存配置'}
            variant="primary"
            size="md"
            loading={submitting}
            icon={<Save size={16} color={colors.primaryFg} />}
            onPress={() => void handleSubmit()}
            style={{ flex: 2 }}
          />
        </View>
      }
    >
      <View style={styles.formBody}>
        <FormField
          testID="mcp-id-input"
          label="Server ID"
          required={!isEdit}
          editable={!isEdit}
          monospace
          autoCapitalize="none"
          autoCorrect={false}
          value={serverId}
          onChangeText={setServerId}
          placeholder="例如 fetch / filesystem / draw-studio"
          error={errors.serverId}
        />

        <View style={{ gap: 6 }}>
          <Text style={[styles.label, { color: colors.foreground }]}>
            传输协议（transport）
          </Text>
          <SegmentedTabs<'streamable_http' | 'stdio'>
            value={transport}
            onChange={(next) => {
              setTransport(next);
              setErrors({});
            }}
            options={[
              { value: 'streamable_http', label: 'Streamable HTTP' },
              { value: 'stdio', label: 'Stdio 本地进程' },
            ]}
          />
        </View>

        {transport === 'streamable_http' ? (
          <>
            <FormField
              label="MCP 服务端地址（URL）"
              required
              monospace
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              value={url}
              onChangeText={setUrl}
              placeholder="http://127.0.0.1:8080/mcp 或 https://example.com/mcp"
              error={errors.url}
            />
            {renderKeyValueSection(
              '自定义请求头（headers）',
              '添加请求头',
              '例如 Authorization',
              '例如 Bearer env:MY_TOKEN',
              headers,
              setHeaders,
              errors.headers,
            )}
          </>
        ) : (
          <>
            <FormField
              label="启动命令（command）"
              required
              monospace
              autoCapitalize="none"
              autoCorrect={false}
              value={command}
              onChangeText={setCommand}
              placeholder="例如 npx / uvx / python"
              error={errors.command}
            />
            <FormField
              label="命令行参数（args，每行一个参数）"
              monospace
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              value={argsText}
              onChangeText={setArgsText}
              placeholder={'-y\n@modelcontextprotocol/server-filesystem\nD:/data'}
            />
            <FormField
              label="工作目录（cwd，可选）"
              monospace
              autoCapitalize="none"
              autoCorrect={false}
              value={cwd}
              onChangeText={setCwd}
              placeholder="留空默认继承后端运行目录"
            />
            {renderKeyValueSection(
              '进程环境变量（env）',
              '添加环境变量',
              '例如 API_KEY',
              '例如 env:MY_MCP_KEY',
              envEntries,
              setEnvEntries,
              errors.env,
            )}
          </>
        )}

        {/* 暴露对象 */}
        <View style={{ gap: 8 }}>
          <Text style={[styles.label, { color: colors.foreground }]}>
            授权暴露给 Agent 角色（expose_to）
          </Text>
          <View style={styles.rolesRow}>
            {EXPOSE_ROLE_OPTIONS.map((opt) => {
              const active = exposeTo.includes(opt.id);
              return (
                <Pressable
                  key={opt.id}
                  onPress={() => toggleRole(opt.id)}
                  style={[
                    styles.rolePill,
                    {
                      backgroundColor: active ? colors.accentSoft : colors.card,
                      borderColor: active ? colors.accent : colors.border,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12.5,
                      fontWeight: active ? '600' : '500',
                      color: active ? colors.accent : colors.foregroundMuted,
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <FormField
          label="异步生图工具名（逗号分隔，可选）"
          monospace
          autoCapitalize="none"
          autoCorrect={false}
          value={imageToolsText}
          onChangeText={setImageToolsText}
          placeholder="例如 generate_image"
        />

        <FormField
          label="调用超时（秒，5 ~ 600）"
          monospace
          keyboardType="number-pad"
          value={readTimeoutText}
          onChangeText={setReadTimeoutText}
          placeholder="60"
          error={errors.readTimeout}
        />

        <View style={{ gap: 6 }}>
          <Text style={[styles.label, { color: colors.foreground }]}>
            断连恢复策略
          </Text>
          <SegmentedTabs<MCPReconnectPolicy>
            value={reconnectPolicy}
            onChange={setReconnectPolicy}
            options={[
              { value: 'auto_disable', label: '失败后禁用' },
              { value: 'standby_probe', label: '间歇待机探活' },
            ]}
          />
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            间歇待机探活适用于本地或按需开关的生图服务：服务关闭时不永久禁用，重启后自动上线。
          </Text>
        </View>

        {reconnectPolicy === 'standby_probe' ? (
          <FormField
            label="待机探活间隔（秒，10 ~ 600）"
            monospace
            keyboardType="number-pad"
            value={probeIntervalText}
            onChangeText={setProbeIntervalText}
            placeholder="60"
            error={errors.probeInterval}
          />
        ) : null}

        <SurfaceCard variant="card" padded={false} style={{ paddingHorizontal: 12 }}>
          <SwitchRow
            title="启用并立即建立常驻连接"
            description="关闭后仅保留配置记录，不拉起进程或网络连接"
            value={enabled}
            onValueChange={setEnabled}
          />
        </SurfaceCard>

        {submitError ? (
          <SurfaceCard variant="danger" style={{ flexDirection: 'row', gap: 8 }}>
            <AlertCircle size={16} color={colors.danger} />
            <Text style={{ flex: 1, fontSize: 12.5, color: colors.danger }}>
              {submitError}
            </Text>
          </SurfaceCard>
        ) : null}
      </View>
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  formBody: {
    gap: 14,
    paddingBottom: 16,
  },
  label: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  addMiniBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  kvTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconDeleteBtn: {
    width: 40,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rolesRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  rolePill: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
  },
});
