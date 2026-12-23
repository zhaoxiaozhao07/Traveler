import { beforeEach, describe, expect, it } from 'vitest';
import { kvStorage } from '@/lib/storage';
import { useUIStore } from '@/stores/useUIStore';

describe('useUIStore 交互体验增强', () => {
  beforeEach(() => {
    kvStorage.clearAll();
    useUIStore.setState({
      draftsByCard: {},
      lightbox: null,
      sidebarSortMode: 'smart',
      architectEntryPreset: null,
    });
  });

  it('按 cardId 严格隔离并持久化输入草稿与推进剧情开关', () => {
    const store = useUIStore.getState();

    store.setCardDraft('card-a', { text: '你好，爱丽丝' });
    store.setCardDraft('card-a', { forceDirector: true });
    store.setCardDraft('card-b', { text: '晚安，鲍勃' });

    expect(useUIStore.getState().draftsByCard['card-a']).toEqual({
      text: '你好，爱丽丝',
      forceDirector: true,
    });
    expect(useUIStore.getState().draftsByCard['card-b']).toEqual({
      text: '晚安，鲍勃',
      forceDirector: false,
    });

    // 清空内存后通过 hydrate 从 kvStorage 完整恢复
    useUIStore.setState({ draftsByCard: {} });
    useUIStore.getState().hydrate();
    expect(useUIStore.getState().draftsByCard['card-a']).toEqual({
      text: '你好，爱丽丝',
      forceDirector: true,
    });
    expect(useUIStore.getState().draftsByCard['card-b']).toEqual({
      text: '晚安，鲍勃',
      forceDirector: false,
    });

    // 文本清空且开关关闭时自动从 map 移除，避免残余空草稿标
    useUIStore.getState().setCardDraft('card-b', { text: '   ' });
    expect(useUIStore.getState().draftsByCard['card-b']).toBeUndefined();

    // 显式 clearCardDraft 仅影响目标卡
    useUIStore.getState().clearCardDraft('card-a');
    expect(useUIStore.getState().draftsByCard['card-a']).toBeUndefined();
  });

  it('多图灯箱向后兼容单图打开并支持循环前后切换', () => {
    const store = useUIStore.getState();

    // 单图打开向后兼容
    store.openLightbox({ uri: 'file:///single.png', title: '单图' });
    expect(useUIStore.getState().lightbox).toEqual({
      items: [{ uri: 'file:///single.png', title: '单图' }],
      currentIndex: 0,
    });

    // 多图打开并越界钳位
    store.openLightbox({
      items: [
        { uri: 'file:///1.png', mediaId: 'm1', cardId: 'card-1' },
        { uri: 'file:///2.png', mediaId: 'm2', cardId: 'card-2' },
        { uri: 'file:///3.png', mediaId: 'm3', cardId: 'card-3' },
      ],
      initialIndex: 10,
    });
    expect(useUIStore.getState().lightbox?.currentIndex).toBe(2);

    // 向后循环回到第 0 张
    useUIStore.getState().stepLightbox(1);
    expect(useUIStore.getState().lightbox?.currentIndex).toBe(0);

    // 向前循环回到最后一张
    useUIStore.getState().stepLightbox(-1);
    expect(useUIStore.getState().lightbox?.currentIndex).toBe(2);

    // 关闭灯箱
    useUIStore.getState().closeLightbox();
    expect(useUIStore.getState().lightbox).toBeNull();
  });

  it('侧边栏排序偏好持久化并支持 hydrate 恢复', () => {
    useUIStore.getState().setSidebarSortMode('name');
    expect(useUIStore.getState().sidebarSortMode).toBe('name');

    useUIStore.setState({ sidebarSortMode: 'smart' });
    useUIStore.getState().hydrate();
    expect(useUIStore.getState().sidebarSortMode).toBe('name');
  });

  it('支持画廊一键导入原卡的 architectEntryPreset.importFile', () => {
    const presetFile = {
      fileUri: 'file:///cache/card.png',
      fileName: 'alice.png',
      mimeType: 'image/png',
      sizeBytes: 204800,
    };
    useUIStore.getState().setArchitectEntryPreset({
      mode: 'import_st',
      importFile: presetFile,
    });

    expect(useUIStore.getState().architectEntryPreset).toEqual({
      mode: 'import_st',
      importFile: presetFile,
    });

    useUIStore.getState().setArchitectEntryPreset(null);
    expect(useUIStore.getState().architectEntryPreset).toBeNull();
  });
});
