import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Search } from 'lucide-react-native';
import { searchCardTurns } from '@/api/endpoints';
import type { TurnSearchHit } from '@/api/types';
import {
  BottomSheetModal,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
import { formatTimestamp } from '@/lib/utils';
import { useTheme } from '@/theme';

export interface TurnSearchSheetProps {
  visible: boolean;
  onClose: () => void;
  cardId: string;
  cardName: string;
}

/**
 * 移动端历史对话关键词搜索底部抽屉。
 */
export function TurnSearchSheet({
  visible,
  onClose,
  cardId,
  cardName,
}: TurnSearchSheetProps) {
  const { colors, radii } = useTheme();
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<TurnSearchHit[] | null>(null);

  useEffect(() => {
    if (!visible) {
      setQuery('');
      setError(null);
      setResults(null);
    }
  }, [visible, cardId]);

  const handleSearch = async () => {
    const trimmed = query.trim();
    if (!trimmed) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await searchCardTurns(cardId, trimmed, 60);
      setResults(res.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : '搜索失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <BottomSheetModal
      visible={visible}
      onClose={onClose}
      title={`搜索对话 · ${cardName}`}
      subtitle="按关键词检索全部历史轮次"
    >
      <View style={{ gap: 12 }}>
        <View style={styles.searchRow}>
          <View
            style={[
              styles.inputBox,
              {
                backgroundColor: colors.card,
                borderColor: colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <Search size={15} color={colors.foregroundMuted} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="输入关键词..."
              placeholderTextColor={colors.foregroundExtraMuted}
              returnKeyType="search"
              onSubmitEditing={() => void handleSearch()}
              style={[styles.input, { color: colors.foreground }]}
            />
          </View>
          <PrimaryButton
            label="搜索"
            variant="accent"
            size="sm"
            loading={loading}
            disabled={!query.trim()}
            onPress={() => void handleSearch()}
          />
        </View>

        {loading ? (
          <View style={styles.centerBox}>
            <ActivityIndicator size="small" color={colors.accent} />
          </View>
        ) : error ? (
          <Text style={{ fontSize: 12.5, color: colors.danger }}>{error}</Text>
        ) : results === null ? (
          <Text
            style={{
              fontSize: 12.5,
              color: colors.foregroundMuted,
              textAlign: 'center',
              paddingVertical: 20,
            }}
          >
            输入人名、事件或台词片段即可检索全部历史对话
          </Text>
        ) : results.length === 0 ? (
          <Text
            style={{
              fontSize: 12.5,
              color: colors.foregroundMuted,
              textAlign: 'center',
              paddingVertical: 20,
            }}
          >
            未找到匹配的历史对话
          </Text>
        ) : (
          <ScrollView style={{ maxHeight: 380 }} nestedScrollEnabled>
            <View style={{ gap: 8, paddingBottom: 8 }}>
              <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                共命中 {results.length} 个轮次
              </Text>
              {results.map((hit) => (
                <SurfaceCard key={hit.turn_id} variant="card" style={{ gap: 6 }}>
                  <View style={styles.hitHeader}>
                    <View style={styles.hitBadges}>
                      <PillBadge label={`#${hit.turn_index}`} tone="accent" />
                      <PillBadge
                        label={hit.role === 'user' ? '玩家' : '角色'}
                        tone="neutral"
                      />
                    </View>
                    <Text
                      style={{
                        fontSize: 10.5,
                        fontFamily: 'monospace',
                        color: colors.foregroundMuted,
                      }}
                    >
                      {formatTimestamp(hit.created_at, 'datetime')}
                    </Text>
                  </View>
                  <Text
                    style={{
                      fontSize: 12.5,
                      lineHeight: 19,
                      color: colors.foreground,
                    }}
                  >
                    {hit.snippet}
                  </Text>
                </SurfaceCard>
              ))}
            </View>
          </ScrollView>
        )}
      </View>
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  inputBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    height: 40,
  },
  input: { flex: 1, fontSize: 13.5, paddingVertical: 0 },
  centerBox: { paddingVertical: 24, alignItems: 'center' },
  hitHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  hitBadges: { flexDirection: 'row', alignItems: 'center', gap: 6 },
});
