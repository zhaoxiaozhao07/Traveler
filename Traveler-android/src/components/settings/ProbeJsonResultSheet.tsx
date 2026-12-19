/**
 * 模型 JSON 结构化输出预检结果展示抽屉（ProbeJsonResultSheet）。
 * 清晰呈现 probe-json 探测的推荐模式、综合结论以及每一种模式（json_schema / tool_forcing / json_object / prompt）的通过状态、耗时、错误与原始预览。
 */

import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react-native';
import type { ProbeJsonResponse } from '@/api/types';
import { LoadingSpinner } from '@/components/common';
import {
  BottomSheetModal,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
import { useTheme } from '@/theme';
import { JSON_OUTPUT_BADGE_META } from './ModelEditorSheet';

export interface ProbeJsonResultSheetProps {
  visible: boolean;
  loading: boolean;
  modelName?: string;
  result: ProbeJsonResponse | null;
  error: string | null;
  onRetry?: () => void;
  onClose: () => void;
}

export function ProbeJsonResultSheet({
  visible,
  loading,
  modelName,
  result,
  error,
  onRetry,
  onClose,
}: ProbeJsonResultSheetProps) {
  const { colors, radii } = useTheme();

  return (
    <BottomSheetModal
      visible={visible}
      onClose={onClose}
      title="JSON 结构化输出预检"
      subtitle={modelName ? `目标模型：${modelName}` : undefined}
      maxHeightRatio={0.86}
      testID="probe-json-result-sheet"
      footer={
        <View style={styles.footerRow}>
          {onRetry ? (
            <PrimaryButton
              label="重新检测"
              variant="secondary"
              size="md"
              disabled={loading}
              icon={<RefreshCw size={15} color={colors.foreground} />}
              onPress={onRetry}
              style={{ flex: 1 }}
            />
          ) : null}
          <PrimaryButton
            label="完成"
            variant="primary"
            size="md"
            onPress={onClose}
            style={{ flex: 1 }}
          />
        </View>
      }
    >
      {loading ? (
        <LoadingSpinner
          size="large"
          label="正在向上游依次实测结构化 JSON 输出模式，请稍候..."
          style={{ paddingVertical: 40 }}
        />
      ) : error ? (
        <SurfaceCard variant="danger" style={styles.errorBox}>
          <View style={styles.statusRow}>
            <AlertTriangle size={18} color={colors.danger} />
            <Text style={[styles.errorTitle, { color: colors.danger }]}>
              JSON 预检失败
            </Text>
          </View>
          <Text style={[styles.errorDesc, { color: colors.foreground }]}>
            {error}
          </Text>
        </SurfaceCard>
      ) : result ? (
        <View style={styles.content}>
          {/* 综合结果总览卡片 */}
          <SurfaceCard
            variant={result.ok ? 'accent' : 'warn'}
            style={styles.summaryCard}
          >
            <View style={styles.summaryTopRow}>
              <View style={styles.statusRow}>
                {result.ok ? (
                  <CheckCircle2 size={18} color={colors.statusDotOnline} />
                ) : (
                  <AlertTriangle size={18} color={colors.directorWarn} />
                )}
                <Text
                  style={{
                    fontSize: 15,
                    fontWeight: '600',
                    color: colors.foreground,
                  }}
                >
                  {result.ok ? '探测通过' : '未找到原生结构化模式'}
                </Text>
              </View>
              {result.applied ? (
                <PillBadge label="已自动应用" tone="online" />
              ) : null}
            </View>

            <Text
              style={{
                fontSize: 13,
                lineHeight: 19,
                color: colors.foreground,
              }}
            >
              {result.summary}
            </Text>

            <View style={styles.metaBadges}>
              {result.recommended_mode ? (
                <PillBadge
                  label={`推荐：${JSON_OUTPUT_BADGE_META[result.recommended_mode]?.label ?? result.recommended_mode}`}
                  tone={
                    JSON_OUTPUT_BADGE_META[result.recommended_mode]?.tone ??
                    'accent'
                  }
                  icon={<ShieldCheck size={11} color={colors.accent} />}
                />
              ) : null}
              <PillBadge label={result.api_type} tone="neutral" />
              {result.supports_strict_json ? (
                <PillBadge label="支持严格 Schema" tone="online" />
              ) : null}
              {result.supports_native_json ? (
                <PillBadge label="支持原生 JSON" tone="accent" />
              ) : null}
            </View>
          </SurfaceCard>

          {/* 逐项模式测试轨迹 */}
          <Text
            style={[
              styles.sectionTitle,
              { color: colors.foregroundMuted },
            ]}
          >
            各模式实测明细（共 {result.attempts.length} 项）
          </Text>

          {result.attempts.map((attempt, idx) => {
            const isRecommended = result.recommended_mode === attempt.mode;
            const badgeMeta = JSON_OUTPUT_BADGE_META[attempt.mode];
            return (
              <SurfaceCard
                key={`${attempt.mode}-${idx}`}
                variant="card"
                style={[
                  styles.attemptCard,
                  isRecommended && { borderColor: colors.accent },
                ]}
              >
                <View style={styles.attemptHeader}>
                  <View style={styles.statusRow}>
                    {attempt.passed ? (
                      <CheckCircle2 size={16} color={colors.statusDotOnline} />
                    ) : (
                      <XCircle size={16} color={colors.danger} />
                    )}
                    <Text
                      style={{
                        fontSize: 13.5,
                        fontFamily: 'monospace',
                        fontWeight: '600',
                        color: colors.foreground,
                      }}
                    >
                      {attempt.mode}
                    </Text>
                    {badgeMeta ? (
                      <PillBadge label={badgeMeta.label} tone={badgeMeta.tone} />
                    ) : null}
                  </View>

                  <View style={styles.elapsedRow}>
                    <Clock size={12} color={colors.foregroundMuted} />
                    <Text
                      style={{
                        fontSize: 11.5,
                        fontFamily: 'monospace',
                        color: colors.foregroundMuted,
                      }}
                    >
                      {attempt.elapsed_ms} ms
                    </Text>
                  </View>
                </View>

                <View style={styles.attemptStatusRow}>
                  <PillBadge
                    label={attempt.passed ? '通过' : '未通过'}
                    tone={attempt.passed ? 'online' : 'danger'}
                  />
                  {isRecommended ? (
                    <PillBadge label="推荐模式" tone="accent" />
                  ) : null}
                </View>

                {attempt.error ? (
                  <View
                    style={[
                      styles.codeBlock,
                      {
                        backgroundColor: colors.dangerSoft,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11.5,
                        fontFamily: 'monospace',
                        lineHeight: 17,
                        color: colors.danger,
                      }}
                    >
                      {attempt.error}
                    </Text>
                  </View>
                ) : null}

                {attempt.raw_preview ? (
                  <View
                    style={[
                      styles.codeBlock,
                      {
                        backgroundColor: colors.sidebar,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontFamily: 'monospace',
                        lineHeight: 16,
                        color: colors.foregroundMuted,
                      }}
                    >
                      {attempt.raw_preview}
                    </Text>
                  </View>
                ) : null}
              </SurfaceCard>
            );
          })}
        </View>
      ) : null}
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  content: {
    gap: 12,
    paddingBottom: 14,
  },
  summaryCard: {
    gap: 10,
  },
  summaryTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  metaBadges: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  sectionTitle: {
    fontSize: 12.5,
    fontWeight: '600',
    marginTop: 4,
  },
  attemptCard: {
    gap: 8,
  },
  attemptHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  elapsedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  attemptStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  codeBlock: {
    padding: 8,
  },
  errorBox: {
    gap: 8,
  },
  errorTitle: {
    fontSize: 14.5,
    fontWeight: '600',
  },
  errorDesc: {
    fontSize: 13,
    lineHeight: 19,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
  },
});
