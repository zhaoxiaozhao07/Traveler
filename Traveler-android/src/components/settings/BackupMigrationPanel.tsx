import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import { Archive, Download, Upload } from 'lucide-react-native';
import {
  downloadFullBackupToFile,
  importCardBackup,
  importFullBackup,
  queryKeys,
} from '@/api/endpoints';
import type {
  ImportCardBackupResponse,
  ImportFullBackupResponse,
} from '@/api/types';
import { ConfirmDialog, toast } from '@/components/common';
import { PrimaryButton, SurfaceCard, SwitchRow } from '@/components/ui';
import { saveDownloadedFileToUserStorage } from '@/lib/fileSave';
import { useTheme } from '@/theme';

interface PickedZipFile {
  uri: string;
  name: string;
  size?: number;
  mimeType?: string;
}

/**
 * 移动端全局设置 -> 全量备份与跨机迁移页签：
 * 1. 全量导出（含供应商/密钥、模型与槽位、提示词、MCP、全局技能、全部角色卡/对话/媒体与画廊）；
 * 2. 全量导入（合并 / 全量覆盖还原）；
 * 3. 单卡整包备份导入（自动重命名副本 / 覆盖原卡）。
 */
export function BackupMigrationPanel() {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();

  const [includeSecrets, setIncludeSecrets] = useState(true);
  const [exportingFull, setExportingFull] = useState(false);

  const [fullImportFile, setFullImportFile] = useState<PickedZipFile | null>(
    null,
  );
  const [fullImportMode, setFullImportMode] = useState<'merge' | 'replace'>(
    'merge',
  );
  const [replaceConfirmOpen, setReplaceConfirmOpen] = useState(false);
  const [fullResult, setFullResult] =
    useState<ImportFullBackupResponse | null>(null);

  const [cardImportFile, setCardImportFile] = useState<PickedZipFile | null>(
    null,
  );
  const [cardConflict, setCardConflict] = useState<'rename' | 'overwrite'>(
    'rename',
  );
  const [cardResult, setCardResult] =
    useState<ImportCardBackupResponse | null>(null);

  const pickZipFile = async (): Promise<PickedZipFile | null> => {
    const res = await DocumentPicker.getDocumentAsync({
      type: ['application/zip', 'application/octet-stream', '*/*'],
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (res.canceled || !res.assets || res.assets.length === 0) {
      return null;
    }
    const asset = res.assets[0];
    return {
      uri: asset.uri,
      name: asset.name || 'backup.zip',
      size: asset.size,
      mimeType: asset.mimeType || 'application/zip',
    };
  };

  const handleExportFull = async () => {
    if (exportingFull) {
      return;
    }
    setExportingFull(true);
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const fileName = `traveler-full-backup-${stamp}.zip`;
      const baseDir =
        FileSystem.cacheDirectory ?? FileSystem.documentDirectory ?? '';
      const localUri = `${baseDir}${fileName}`;
      await downloadFullBackupToFile(localUri, includeSecrets);
      const msg = await saveDownloadedFileToUserStorage({
        localUri,
        fileName,
        mimeType: 'application/zip',
      });
      toast.success(msg);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '全量导出失败');
    } finally {
      setExportingFull(false);
    }
  };

  const fullImportMutation = useMutation({
    mutationFn: ({
      file,
      mode,
    }: {
      file: PickedZipFile;
      mode: 'merge' | 'replace';
    }) =>
      importFullBackup(
        {
          fileUri: file.uri,
          fileName: file.name,
          mimeType: file.mimeType || 'application/zip',
          sizeBytes: file.size,
        },
        mode,
      ),
    onSuccess: (res) => {
      setReplaceConfirmOpen(false);
      setFullImportFile(null);
      setFullResult(res);
      void queryClient.invalidateQueries();
      toast.success(
        `全量还原完成：供应商 ${res.counts.providers}、模型 ${res.counts.models}、角色卡 ${res.counts.cards_imported}`,
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '全量备份导入失败');
    },
  });

  const cardImportMutation = useMutation({
    mutationFn: ({
      file,
      strategy,
    }: {
      file: PickedZipFile;
      strategy: 'rename' | 'overwrite';
    }) =>
      importCardBackup(
        {
          fileUri: file.uri,
          fileName: file.name,
          mimeType: file.mimeType || 'application/zip',
          sizeBytes: file.size,
        },
        strategy,
      ),
    onSuccess: (res) => {
      setCardImportFile(null);
      setCardResult(res);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: ['media'] });
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      toast.success(`已导入角色卡「${res.card_name}」`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '单卡导入失败');
    },
  });

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View style={styles.titleRow}>
          <Archive size={16} color={colors.accent} />
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            全量系统导出（.zip）
          </Text>
        </View>
        <Text style={[styles.desc, { color: colors.foregroundMuted }]}>
          打包导出供应商与密钥、全部已配置模型与槽位、置顶提示词、运行策略、MCP 服务、全局 Skills、全部角色卡（工作区、Git 快照、对话、状态与媒体）及酒馆画廊原卡。
        </Text>
        <SwitchRow
          title="包含供应商 API Key 与敏感凭据"
          description="开启后可在全新环境自动重加密恢复，无需重填 API Key"
          value={includeSecrets}
          onValueChange={setIncludeSecrets}
        />
        <PrimaryButton
          label={exportingFull ? '正在打包导出...' : '立即全量导出'}
          variant="primary"
          loading={exportingFull}
          fullWidth
          icon={<Download size={15} color={colors.primaryFg} />}
          onPress={() => void handleExportFull()}
        />
      </SurfaceCard>

      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
          全量系统导入（.zip）
        </Text>
        <PrimaryButton
          label={
            fullImportFile ? `已选：${fullImportFile.name}` : '选择全量备份 .zip'
          }
          variant="secondary"
          fullWidth
          onPress={() => {
            void pickZipFile().then((f) => {
              if (f) {
                setFullImportFile(f);
                setFullResult(null);
              }
            });
          }}
        />
        <View style={styles.twoCol}>
          <Pressable
            onPress={() => setFullImportMode('merge')}
            style={[
              styles.modeBtn,
              {
                borderColor:
                  fullImportMode === 'merge' ? colors.accent : colors.border,
                backgroundColor:
                  fullImportMode === 'merge'
                    ? colors.accentSoft
                    : colors.background,
                borderRadius: radii.md,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 12.5,
                fontWeight: '600',
                color:
                  fullImportMode === 'merge' ? colors.accent : colors.foreground,
              }}
            >
              合并导入（推荐）
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setFullImportMode('replace')}
            style={[
              styles.modeBtn,
              {
                borderColor:
                  fullImportMode === 'replace' ? colors.danger : colors.border,
                backgroundColor:
                  fullImportMode === 'replace'
                    ? colors.dangerSoft
                    : colors.background,
                borderRadius: radii.md,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 12.5,
                fontWeight: '600',
                color:
                  fullImportMode === 'replace'
                    ? colors.danger
                    : colors.foreground,
              }}
            >
              全量覆盖还原
            </Text>
          </Pressable>
        </View>
        <PrimaryButton
          label={
            fullImportMode === 'replace' ? '执行全量覆盖还原' : '开始合并导入'
          }
          variant={fullImportMode === 'replace' ? 'danger' : 'accent'}
          fullWidth
          disabled={!fullImportFile}
          loading={fullImportMutation.isPending}
          icon={<Upload size={15} color="#FFFFFF" />}
          onPress={() => {
            if (!fullImportFile) {
              return;
            }
            if (fullImportMode === 'replace') {
              setReplaceConfirmOpen(true);
            } else {
              fullImportMutation.mutate({ file: fullImportFile, mode: 'merge' });
            }
          }}
        />
        {fullResult ? (
          <Text style={{ fontSize: 12, color: colors.statusDotOnline }}>
            已导入：供应商 {fullResult.counts.providers} · 模型{' '}
            {fullResult.counts.models} · 角色卡 {fullResult.counts.cards_imported} ·
            对话 {fullResult.counts.turns} 轮
          </Text>
        ) : null}
      </SurfaceCard>

      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
          导入单张角色卡备份包（.zip）
        </Text>
        <PrimaryButton
          label={
            cardImportFile ? `已选：${cardImportFile.name}` : '选择单卡备份 .zip'
          }
          variant="secondary"
          fullWidth
          onPress={() => {
            void pickZipFile().then((f) => {
              if (f) {
                setCardImportFile(f);
                setCardResult(null);
              }
            });
          }}
        />
        <View style={styles.twoCol}>
          <Pressable
            onPress={() => setCardConflict('rename')}
            style={[
              styles.modeBtn,
              {
                borderColor:
                  cardConflict === 'rename' ? colors.accent : colors.border,
                backgroundColor:
                  cardConflict === 'rename'
                    ? colors.accentSoft
                    : colors.background,
                borderRadius: radii.md,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 12,
                fontWeight: '600',
                color:
                  cardConflict === 'rename' ? colors.accent : colors.foreground,
              }}
            >
              同名自动重命名
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setCardConflict('overwrite')}
            style={[
              styles.modeBtn,
              {
                borderColor:
                  cardConflict === 'overwrite' ? colors.danger : colors.border,
                backgroundColor:
                  cardConflict === 'overwrite'
                    ? colors.dangerSoft
                    : colors.background,
                borderRadius: radii.md,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 12,
                fontWeight: '600',
                color:
                  cardConflict === 'overwrite'
                    ? colors.danger
                    : colors.foreground,
              }}
            >
              同名覆盖原卡
            </Text>
          </Pressable>
        </View>
        <PrimaryButton
          label="导入角色卡"
          variant="accent"
          fullWidth
          disabled={!cardImportFile}
          loading={cardImportMutation.isPending}
          onPress={() => {
            if (cardImportFile) {
              cardImportMutation.mutate({
                file: cardImportFile,
                strategy: cardConflict,
              });
            }
          }}
        />
        {cardResult ? (
          <Text style={{ fontSize: 12, color: colors.statusDotOnline }}>
            已导入「{cardResult.card_name}」（恢复 {cardResult.turns_count} 轮对话）
          </Text>
        ) : null}
      </SurfaceCard>

      <ConfirmDialog
        visible={replaceConfirmOpen}
        destructive
        title="确认执行全量覆盖还原？"
        description="全量覆盖模式将永久清空当前服务端的全部供应商、模型配置、技能、媒体与角色卡数据，并完全替换为备份包快照。此操作不可撤销。"
        confirmLabel="确认覆盖还原"
        cancelLabel="取消"
        loading={fullImportMutation.isPending}
        onCancel={() => {
          if (!fullImportMutation.isPending) {
            setReplaceConfirmOpen(false);
          }
        }}
        onConfirm={() => {
          if (fullImportFile) {
            fullImportMutation.mutate({ file: fullImportFile, mode: 'replace' });
          }
        }}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { padding: 16, paddingBottom: 36, gap: 14 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  sectionTitle: { fontSize: 14.5, fontWeight: '600' },
  desc: { fontSize: 12, lineHeight: 18 },
  twoCol: { flexDirection: 'row', gap: 10 },
  modeBtn: {
    flex: 1,
    borderWidth: 1,
    paddingVertical: 10,
    alignItems: 'center',
  },
});
