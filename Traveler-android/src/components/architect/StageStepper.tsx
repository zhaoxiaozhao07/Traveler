/**
 * 角色卡构建师四阶段紧凑步进器组件（StageStepper）。
 * 展示 1.蓝图 -> 2.核心与状态 -> 3.世界书 -> 4.审核落盘，
 * 清晰区分已完成、当前、待进行三种状态，并支持点击直接切换或回退阶段。
 */

import React from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { Check } from 'lucide-react-native';
import type { ArchitectStage } from '@/api/types';
import { useTheme } from '@/theme';
import { ARCHITECT_STAGES } from './architectUtils';

export interface StageStepperProps {
  currentStage: ArchitectStage;
  disabled?: boolean;
  onSelectStage: (stage: ArchitectStage) => void;
}

/**
 * 四阶段可交互步进器。
 */
export function StageStepper({
  currentStage,
  disabled = false,
  onSelectStage,
}: StageStepperProps) {
  const { colors, radii } = useTheme();

  const handlePress = (stage: ArchitectStage) => {
    if (disabled || stage === currentStage) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    onSelectStage(stage);
  };

  return (
    <View
      style={[
        styles.wrapper,
        {
          backgroundColor: colors.card,
          borderBottomColor: colors.border,
        },
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        {ARCHITECT_STAGES.map((item, idx) => {
          const isCurrent = currentStage === item.stage;
          const isPassed = currentStage > item.stage;

          const pillBg = isCurrent
            ? colors.primary
            : isPassed
              ? colors.accentSoft
              : colors.background;

          const pillBorder = isCurrent
            ? colors.primary
            : isPassed
              ? colors.accent
              : colors.border;

          const labelColor = isCurrent
            ? colors.primaryFg
            : isPassed
              ? colors.accent
              : colors.foregroundMuted;

          const circleBg = isCurrent
            ? colors.accent
            : isPassed
              ? colors.accent
              : colors.sidebar;

          const circleFg = isCurrent || isPassed ? '#FFFFFF' : colors.foregroundMuted;

          return (
            <View key={item.stage} style={styles.stepGroup}>
              <Pressable
                testID={`architect-stage-${item.stage}`}
                accessibilityRole="button"
                accessibilityLabel={`阶段 ${item.stage}：${item.title}`}
                accessibilityState={{
                  selected: isCurrent,
                  disabled,
                }}
                disabled={disabled}
                onPress={() => handlePress(item.stage)}
                style={({ pressed }) => [
                  styles.stepPill,
                  {
                    backgroundColor: pillBg,
                    borderColor: pillBorder,
                    borderRadius: radii.pill,
                    opacity: disabled ? 0.55 : pressed && !isCurrent ? 0.78 : 1,
                  },
                ]}
              >
                <View
                  style={[
                    styles.indexCircle,
                    {
                      backgroundColor: circleBg,
                    },
                  ]}
                >
                  {isPassed ? (
                    <Check size={10} color={circleFg} strokeWidth={3} />
                  ) : (
                    <Text style={[styles.indexText, { color: circleFg }]}>
                      {item.stage}
                    </Text>
                  )}
                </View>

                <Text
                  numberOfLines={1}
                  style={[
                    styles.stepLabel,
                    {
                      color: labelColor,
                      fontWeight: isCurrent ? '700' : '600',
                    },
                  ]}
                >
                  {item.shortTitle}
                </Text>
              </Pressable>

              {idx < ARCHITECT_STAGES.length - 1 ? (
                <View
                  style={[
                    styles.connector,
                    {
                      backgroundColor:
                        currentStage > item.stage ? colors.accent : colors.border,
                    },
                  ]}
                />
              ) : null}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  scrollContent: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    minWidth: '100%',
    justifyContent: 'space-between',
  },
  stepGroup: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  stepPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 6,
    minHeight: 34,
    borderWidth: 1,
  },
  indexCircle: {
    width: 17,
    height: 17,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  indexText: {
    fontSize: 10.5,
    fontWeight: '700',
  },
  stepLabel: {
    fontSize: 12,
    lineHeight: 16,
  },
  connector: {
    width: 10,
    height: 1.5,
    marginHorizontal: 3,
    borderRadius: 1,
  },
});
