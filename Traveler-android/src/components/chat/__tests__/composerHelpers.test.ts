import { describe, expect, it } from 'vitest';
import { resolvePlayerAssistAction } from '../composerHelpers';

describe('Composer 玩家视角代笔骰子按钮三态判定', () => {
  it('输入框为空或纯空白时进入空框灵感代笔（帮写）模式', () => {
    expect(
      resolvePlayerAssistAction({
        currentText: '',
        lastPredictedText: null,
      }),
    ).toEqual({
      mode: 'predict',
      label: '帮写',
      draftHint: null,
      excludePrevious: null,
      shouldBackupDraft: false,
    });

    expect(
      resolvePlayerAssistAction({
        currentText: '   \n\t  ',
        lastPredictedText: '上一条建议',
      }),
    ).toEqual({
      mode: 'predict',
      label: '帮写',
      draftHint: null,
      excludePrevious: null,
      shouldBackupDraft: false,
    });
  });

  it('用户输入简短草稿时进入意图扩写（扩写）模式并标记需要备份原草稿', () => {
    expect(
      resolvePlayerAssistAction({
        currentText: '  婉拒她，说今晚要加班  ',
        lastPredictedText: null,
      }),
    ).toEqual({
      mode: 'expand',
      label: '扩写',
      draftHint: '婉拒她，说今晚要加班',
      excludePrevious: null,
      shouldBackupDraft: true,
    });

    // 用户对上一次摇出的文本做过手动改写后，再点骰子应按最新手改意图扩写
    expect(
      resolvePlayerAssistAction({
        currentText: '我低声拒绝了她，转身去收拾背包',
        lastPredictedText: '我点头答应了她的提议',
      }),
    ).toEqual({
      mode: 'expand',
      label: '扩写',
      draftHint: '我低声拒绝了她，转身去收拾背包',
      excludePrevious: null,
      shouldBackupDraft: true,
    });
  });

  it('输入框内容与刚摇出的建议一致时进入重摇（换一句）模式并规避上一条', () => {
    expect(
      resolvePlayerAssistAction({
        currentText: '我把茶杯推过去：“先说说你打算怎么收场。”',
        lastPredictedText: '我把茶杯推过去：“先说说你打算怎么收场。”',
      }),
    ).toEqual({
      mode: 'reroll',
      label: '换一句',
      draftHint: null,
      excludePrevious: '我把茶杯推过去：“先说说你打算怎么收场。”',
      shouldBackupDraft: false,
    });
  });
});
