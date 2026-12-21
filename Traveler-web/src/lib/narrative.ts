import type { CardRecord, TurnRecord } from '@/api/types';

/** 导航显示卡名；剧中消息标出当轮视角，而不是用今天的卡名给旧对白重新署名。 */
export function narratorLabel(card: CardRecord, turn?: TurnRecord): string {
  const contract = turn?.role_snapshot?.contract ?? card.role_contract;
  const mode = contract?.narrative.mode ?? card.narrative_mode;
  if (mode === 'third_person_ensemble') return '群像旁白';
  const focus = contract?.cast.find((m) => m.id === contract.narrative.viewpoint_character_id);
  if (!focus) return card.name;
  return mode === 'third_person_limited' ? `${focus.name} · 限知视角` : focus.name;
}
