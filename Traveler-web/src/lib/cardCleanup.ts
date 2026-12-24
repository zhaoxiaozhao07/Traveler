import type { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/api/endpoints';
import type { CardRecord } from '@/api/types';
import { useStateHighlightStore } from '@/stores/useStateHighlightStore';
import { useStreamStore } from '@/stores/useStreamStore';
import { useUIStore } from '@/stores/useUIStore';

/**
 * 统一清理已删除角色卡在前端的全部缓存与内存/持久化状态：
 * - 从角色卡列表缓存剔除目标卡，并移除该卡独享的对话、状态、文件与模型槽位查询缓存；
 * - 失效受影响的全局列表查询（角色卡列表、画廊关联、媒体库、任务队列、技能与构建师会话）；
 * - 清理流式态、状态变动高亮、输入草稿与未读计数；
 * - 若当前正查看或正在配置被删角色卡，自动切换至剩余首张角色卡或回落为空态。
 */
export function cleanupDeletedCardState(
  queryClient: QueryClient,
  cardId: string,
): CardRecord[] {
  const prevCards = queryClient.getQueryData<CardRecord[]>(queryKeys.cards) ?? [];
  const remainingCards = prevCards.filter((item) => item.id !== cardId);

  queryClient.setQueryData<CardRecord[]>(queryKeys.cards, remainingCards);

  queryClient.removeQueries({ queryKey: queryKeys.card(cardId), exact: true });
  queryClient.removeQueries({ queryKey: queryKeys.turns(cardId) });
  queryClient.removeQueries({ queryKey: queryKeys.cardStatePrefix(cardId) });
  queryClient.removeQueries({ queryKey: ['cards', cardId, 'files'] });
  queryClient.removeQueries({ queryKey: ['cards', cardId, 'fileContent'] });
  queryClient.removeQueries({ queryKey: queryKeys.modelSlots(cardId) });

  void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
  void queryClient.invalidateQueries({ queryKey: queryKeys.galleryCards });
  void queryClient.invalidateQueries({ queryKey: ['media'] });
  void queryClient.invalidateQueries({ queryKey: ['jobs'] });
  void queryClient.invalidateQueries({ queryKey: ['skills'] });
  void queryClient.invalidateQueries({ queryKey: queryKeys.architectSession });
  void queryClient.invalidateQueries({ queryKey: queryKeys.architectFilesPrefix });

  useStreamStore.getState().resetCardStream(cardId);
  useStateHighlightStore.getState().clearCardHighlights(cardId);

  const uiState = useUIStore.getState();
  uiState.clearCardDraft(cardId);
  uiState.clearUnread(cardId);

  if (uiState.cardSettingsCardId === cardId) {
    uiState.closeCardSettings();
  }

  if (uiState.activeCardId === cardId) {
    uiState.setWorkspaceDirty(false);
    if (remainingCards.length > 0) {
      uiState.setActiveCardId(remainingCards[0].id);
    } else {
      uiState.setWorkspaceDrawerOpen(false);
      uiState.setActiveCardId(null);
    }
  }

  return remainingCards;
}
