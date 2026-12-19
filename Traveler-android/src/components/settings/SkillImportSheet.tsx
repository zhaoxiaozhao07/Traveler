/**
 * Skills 技能包导入底部抽屉（SkillImportSheet）。
 * 通过 expo-document-picker 选取 .zip 技能压缩包（直接传 zipFile 给 importSkillsFolder 由其内置 fflate 解压）
 * 或多选技能文件，支持指定全局/单卡作用域、Agent 范围（严格遵守防剧透守卫）与覆盖开关。
 */

import React, { useEffect, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import {
  CheckCircle2,
  FileArchive,
  FolderOpen,
  Trash2,
  Upload,
} from 'lucide-react-native';
import { importSkillsFolder } from '@/api/endpoints';
import type {
  CardRecord,
  ImportSkillsResponse,
  SkillUploadItem,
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
import { formatFileSize } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { useTheme } from '@/theme';

interface PickedZipFile {
  uri: string;
  name: string;
  size?: number;
}

interface PickedRawFile {
  uri: string;
  name: string;
  mimeType?: string;
  size?: number;
}

export interface SkillImportSheetProps {
  visible: boolean;
  cards: CardRecord[];
  defaultScope: 'global' | 'card';
  defaultCardId: string;
  defaultAgent: 'main' | 'back';
  onClose: () => void;
  onImported: (res: ImportSkillsResponse) => void;
}

export function SkillImportSheet({
  visible,
  cards,
  defaultScope,
  defaultCardId,
  defaultAgent,
  onClose,
  onImported,
}: SkillImportSheetProps) {
  const { colors, radii } = useTheme();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);

  const [targetScope, setTargetScope] = useState<'global' | 'card'>(defaultScope);
  const [cardId, setCardId] = useState(defaultCardId);
  const [agent, setAgent] = useState<'main' | 'back' | 'both'>(defaultAgent);
  const [overwrite, setOverwrite] = useState(false);

  const [pickedZip, setPickedZip] = useState<PickedZipFile | null>(null);
  const [pickedFiles, setPickedFiles] = useState<PickedRawFile[]>([]);
  const [skillDirName, setSkillDirName] = useState('');
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    if (!visible) {
      return;
    }
    setTargetScope(defaultScope);
    setCardId(defaultCardId || cards[0]?.id || '');
    setAgent(directorDebugMode ? defaultAgent : 'main');
    setOverwrite(false);
    setPickedZip(null);
    setPickedFiles([]);
    setSkillDirName('');
    setUploadProgress(null);
  }, [visible, defaultScope, defaultCardId, defaultAgent, cards, directorDebugMode]);

  // 防剧透守卫：关闭导演调试视角时锁定 main
  const effectiveAgent: 'main' | 'back' | 'both' = directorDebugMode
    ? agent
    : 'main';

  const handlePickZip = async () => {
    try {
      const res = await DocumentPicker.getDocumentAsync({
        type: ['application/zip', 'application/x-zip-compressed', '*/*'],
        multiple: false,
        copyToCacheDirectory: true,
      });
      if (res.canceled || !res.assets || res.assets.length === 0) {
        return;
      }
      const asset = res.assets[0];
      if (!asset.name.toLowerCase().endsWith('.zip')) {
        toast.error('仅支持选择 .zip 格式的技能压缩包，请重新选择');
        return;
      }
      if (typeof asset.size === 'number' && asset.size > 35 * 1024 * 1024) {
        toast.error('技能压缩包超过 35 MB 限制');
        return;
      }
      setPickedZip({
        uri: asset.uri,
        name: asset.name,
        size: asset.size,
      });
      setPickedFiles([]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '打开系统文件选择器失败');
    }
  };

  const handlePickMultipleFiles = async () => {
    try {
      const res = await DocumentPicker.getDocumentAsync({
        type: '*/*',
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (res.canceled || !res.assets || res.assets.length === 0) {
        return;
      }
      setPickedZip(null);
      setPickedFiles(
        res.assets.map((asset) => ({
          uri: asset.uri,
          name: asset.name,
          mimeType: asset.mimeType,
          size: asset.size,
        })),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '选择技能文件失败');
    }
  };

  const hasSkillMdInPickedFiles = pickedFiles.some(
    (f) => f.name.toLowerCase() === 'skill.md',
  );

  const canSubmit =
    !importing &&
    (targetScope === 'global' || Boolean(cardId)) &&
    (Boolean(pickedZip) || pickedFiles.length > 0);

  const handleImport = async () => {
    if (!canSubmit) {
      return;
    }
    if (pickedFiles.length > 0 && !hasSkillMdInPickedFiles) {
      toast.warn('多选文件导入时，请确保选中列表内包含 SKILL.md 文件');
      return;
    }

    setImporting(true);
    setUploadProgress('正在准备上传技能包...');

    try {
      let res: ImportSkillsResponse;
      if (pickedZip) {
        res = await importSkillsFolder({
          target_scope: targetScope,
          card_id: targetScope === 'card' ? cardId : undefined,
          agent: targetScope === 'card' ? effectiveAgent : undefined,
          overwrite,
          zipFile: { fileUri: pickedZip.uri },
          onProgress: (sent, total) => {
            if (total > 0) {
              const pct = Math.min(100, Math.round((sent / total) * 100));
              setUploadProgress(`正在上传 ${pct}%`);
            }
          },
        });
      } else {
        const rawDir = skillDirName.trim();
        let folderPrefix = `skill-${Date.now()}`;
        if (rawDir) {
          // 严格对齐后端 skill_loader.py 目录命名规范：仅允许小写字母、数字与连字符，不得以 - 开头或结尾
          const normalizedDir = rawDir
            .toLowerCase()
            .replace(/[\\/\s_.]+/g, '-')
            .replace(/[^a-z0-9-]/g, '')
            .replace(/-+/g, '-')
            .replace(/^-+|-+$/g, '');
          if (!normalizedDir) {
            toast.error('技能目录名仅支持小写英文、数字与连字符（例如 my-skill）');
            setImporting(false);
            setUploadProgress(null);
            return;
          }
          folderPrefix = normalizedDir;
        }
        const items: SkillUploadItem[] = pickedFiles.map((file) => ({
          relativePath: `${folderPrefix}/${file.name}`,
          fileName: file.name,
          mimeType: file.mimeType,
          fileUri: file.uri,
        }));
        res = await importSkillsFolder({
          target_scope: targetScope,
          card_id: targetScope === 'card' ? cardId : undefined,
          agent: targetScope === 'card' ? effectiveAgent : undefined,
          overwrite,
          items,
          onProgress: (sent, total) => {
            if (total > 0) {
              const pct = Math.min(100, Math.round((sent / total) * 100));
              setUploadProgress(`正在上传 ${pct}%`);
            }
          },
        });
      }

      const names = res.imported_skills.map((s) => s.name).join('、');
      toast.success(
        `成功导入 ${res.imported_count} 个技能（${names}，共 ${res.total_files} 个文件）`,
      );
      onImported(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导入技能包失败');
    } finally {
      setImporting(false);
      setUploadProgress(null);
    }
  };

  return (
    <BottomSheetModal
      visible={visible}
      onClose={onClose}
      title="导入 Skills 技能包"
      subtitle="支持 .zip 技能压缩包自动解压导入，或直接多选 SKILL.md 及配套文件"
      maxHeightRatio={0.9}
      testID="skill-import-sheet"
      footer={
        <View style={styles.footerRow}>
          <PrimaryButton
            label="取消"
            variant="secondary"
            size="md"
            disabled={importing}
            onPress={onClose}
            style={{ flex: 1 }}
          />
          <PrimaryButton
            testID="skill-import-confirm-btn"
            label={uploadProgress || '确认导入'}
            variant="primary"
            size="md"
            loading={importing}
            disabled={!canSubmit}
            icon={<Upload size={16} color={colors.primaryFg} />}
            onPress={() => void handleImport()}
            style={{ flex: 2 }}
          />
        </View>
      }
    >
      <View style={styles.body}>
        {/* 1. 目标作用域 */}
        <View style={{ gap: 8 }}>
          <Text style={[styles.label, { color: colors.foreground }]}>
            导入目标作用域
          </Text>
          <SegmentedTabs<'global' | 'card'>
            value={targetScope}
            onChange={setTargetScope}
            options={[
              { value: 'global', label: '全局共享' },
              {
                value: 'card',
                label: '角色卡专属',
                disabled: cards.length === 0,
              },
            ]}
          />
        </View>

        {targetScope === 'card' && cards.length > 0 ? (
          <>
            <View style={{ gap: 6 }}>
              <Text style={[styles.label, { color: colors.foreground }]}>
                选择目标角色卡
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 8 }}
              >
                {cards.map((card) => {
                  const active = cardId === card.id;
                  return (
                    <Pressable
                      key={card.id}
                      onPress={() => setCardId(card.id)}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor: active
                            ? colors.accentSoft
                            : colors.card,
                          borderColor: active ? colors.accent : colors.border,
                          borderRadius: radii.pill,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 13,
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
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.label, { color: colors.foreground }]}>
                目标工作区（Agent）
              </Text>
              <View style={styles.wrapRow}>
                <Pressable
                  onPress={() => setAgent('main')}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor:
                        effectiveAgent === 'main'
                          ? colors.accentSoft
                          : colors.card,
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
                      fontSize: 12.5,
                      fontWeight: effectiveAgent === 'main' ? '600' : '500',
                      color:
                        effectiveAgent === 'main'
                          ? colors.accent
                          : colors.foreground,
                    }}
                  >
                    演员工作区（main）
                  </Text>
                </Pressable>

                {directorDebugMode ? (
                  <>
                    <Pressable
                      onPress={() => setAgent('back')}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor:
                            effectiveAgent === 'back'
                              ? colors.warnSoft
                              : colors.card,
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
                          fontSize: 12.5,
                          fontWeight: effectiveAgent === 'back' ? '600' : '500',
                          color:
                            effectiveAgent === 'back'
                              ? colors.directorWarn
                              : colors.foreground,
                        }}
                      >
                        导演工作区（back）
                      </Text>
                    </Pressable>

                    <Pressable
                      onPress={() => setAgent('both')}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor:
                            effectiveAgent === 'both'
                              ? colors.accentSoft
                              : colors.card,
                          borderColor:
                            effectiveAgent === 'both'
                              ? colors.accent
                              : colors.border,
                          borderRadius: radii.pill,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 12.5,
                          fontWeight: effectiveAgent === 'both' ? '600' : '500',
                          color:
                            effectiveAgent === 'both'
                              ? colors.accent
                              : colors.foreground,
                        }}
                      >
                        双侧同时导入
                      </Text>
                    </Pressable>
                  </>
                ) : null}
              </View>
            </View>
          </>
        ) : null}

        {/* 2. 选择压缩包或文件 */}
        <View style={{ gap: 8 }}>
          <Text style={[styles.label, { color: colors.foreground }]}>
            选取技能文件来源
          </Text>
          <View style={styles.pickerBtnsRow}>
            <PrimaryButton
              testID="skill-pick-zip-btn"
              label="选择 .zip 压缩包"
              variant="secondary"
              size="md"
              disabled={importing}
              icon={<FileArchive size={16} color={colors.accent} />}
              onPress={() => void handlePickZip()}
              style={{ flex: 1 }}
            />
            <PrimaryButton
              testID="skill-pick-files-btn"
              label="多选技能文件"
              variant="secondary"
              size="md"
              disabled={importing}
              icon={<FolderOpen size={16} color={colors.accent} />}
              onPress={() => void handlePickMultipleFiles()}
              style={{ flex: 1 }}
            />
          </View>
        </View>

        {/* 已选内容预览 */}
        {pickedZip ? (
          <SurfaceCard variant="accent" style={styles.selectedBox}>
            <View style={styles.selectedTopRow}>
              <View style={{ flex: 1 }}>
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 13.5,
                    fontFamily: 'monospace',
                    fontWeight: '600',
                    color: colors.foreground,
                  }}
                >
                  {pickedZip.name}
                </Text>
                <Text style={{ marginTop: 2, fontSize: 12, color: colors.foregroundMuted }}>
                  {pickedZip.size ? formatFileSize(pickedZip.size) : '已选压缩包'} ·
                  导入时将通过 fflate 自动解压并保留目录结构
                </Text>
              </View>
              <Pressable
                onPress={() => setPickedZip(null)}
                accessibilityLabel="移除已选压缩包"
                style={{ padding: 6 }}
              >
                <Trash2 size={16} color={colors.danger} />
              </Pressable>
            </View>
          </SurfaceCard>
        ) : null}

        {pickedFiles.length > 0 ? (
          <SurfaceCard variant="card" style={{ gap: 10 }}>
            <View style={styles.selectedTopRow}>
              <Text style={{ fontSize: 13, fontWeight: '600', color: colors.foreground }}>
                已选择 {pickedFiles.length} 个文件
              </Text>
              <PillBadge
                label={hasSkillMdInPickedFiles ? '已含 SKILL.md' : '缺少 SKILL.md'}
                tone={hasSkillMdInPickedFiles ? 'online' : 'danger'}
                icon={
                  hasSkillMdInPickedFiles ? (
                    <CheckCircle2 size={11} color={colors.statusDotOnline} />
                  ) : undefined
                }
              />
            </View>

            <FormField
              label="技能目录名称（可选）"
              monospace
              autoCapitalize="none"
              autoCorrect={false}
              value={skillDirName}
              onChangeText={setSkillDirName}
              placeholder="例如 my-custom-skill（留空自动命名）"
            />

            <View style={{ gap: 4 }}>
              {pickedFiles.slice(0, 6).map((f) => (
                <Text
                  key={f.uri}
                  numberOfLines={1}
                  style={{
                    fontSize: 12,
                    fontFamily: 'monospace',
                    color: colors.foregroundMuted,
                  }}
                >
                  · {f.name}
                </Text>
              ))}
              {pickedFiles.length > 6 ? (
                <Text style={{ fontSize: 11.5, color: colors.foregroundExtraMuted }}>
                  等共 {pickedFiles.length} 个文件
                </Text>
              ) : null}
            </View>
          </SurfaceCard>
        ) : null}

        {/* 3. 覆盖同名技能开关 */}
        <SurfaceCard variant="card" padded={false} style={{ paddingHorizontal: 12 }}>
          <SwitchRow
            title="覆盖已存在的同名技能"
            description="若目标目录已存在同名技能，勾选后将直接替换更新"
            value={overwrite}
            onValueChange={setOverwrite}
          />
        </SurfaceCard>
      </View>
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  body: {
    gap: 14,
    paddingBottom: 16,
  },
  label: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  chipBtn: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  pickerBtnsRow: {
    flexDirection: 'row',
    gap: 10,
  },
  selectedBox: {
    gap: 6,
  },
  selectedTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
  },
});
