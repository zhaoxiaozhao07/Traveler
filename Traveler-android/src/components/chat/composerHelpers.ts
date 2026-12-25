/**
 * 聊天输入框（Composer）玩家视角代笔骰子按钮纯函数逻辑。
 * 抽离无运行时依赖的状态判定函数，便于 Vitest 单元测试稳定覆盖。
 */

export type PlayerAssistActionMode = 'predict' | 'expand' | 'reroll';

export interface PlayerAssistActionDecision {
  /** 本次点击将触发的后端预测子模式 */
  mode: PlayerAssistActionMode;
  /** 骰子按钮上显示的紧凑中文文案 */
  label: '帮写' | '扩写' | '换一句';
  /** 传给后端的草稿意图（仅 expand 模式非空） */
  draftHint: string | null;
  /** 传给后端的待规避上一条建议（仅 reroll 模式非空） */
  excludePrevious: string | null;
  /** 是否在覆盖输入框前备份用户原本手写的草稿，供一键撤回 */
  shouldBackupDraft: boolean;
}

/**
 * 根据当前输入框文本与上一次骰子刚生成的结果，判定本次点击骰子的动作模式：
 * - 输入框为空 -> predict（帮写）：空框灵感代笔；
 * - 输入框内容与上次刚摇出的结果完全一致 -> reroll（换一句）：规避上一条换新方向重摇；
 * - 输入框有用户自己手写的文本 -> expand（扩写）：按用户意图润色扩写，并备份原草稿支持撤回。
 */
export function resolvePlayerAssistAction(input: {
  currentText: string;
  lastPredictedText: string | null;
}): PlayerAssistActionDecision {
  const trimmed = input.currentText.trim();
  const lastTrimmed = input.lastPredictedText?.trim() ?? '';

  if (!trimmed) {
    return {
      mode: 'predict',
      label: '帮写',
      draftHint: null,
      excludePrevious: null,
      shouldBackupDraft: false,
    };
  }

  if (lastTrimmed.length > 0 && trimmed === lastTrimmed) {
    return {
      mode: 'reroll',
      label: '换一句',
      draftHint: null,
      excludePrevious: trimmed,
      shouldBackupDraft: false,
    };
  }

  return {
    mode: 'expand',
    label: '扩写',
    draftHint: trimmed,
    excludePrevious: null,
    shouldBackupDraft: true,
  };
}
