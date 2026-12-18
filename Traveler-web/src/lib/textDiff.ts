/**
 * 轻量级纯前端行级 Diff 引擎（零外部依赖）：
 * - 统一换行符并忽略文件末尾换行差异；
 * - 前后缀快速收缩 + Myers 最短编辑脚本（SES）算法；
 * - 超大差异自动降级保护，杜绝阻塞主线程；
 * - 自动保留变更前后上下文并折叠大段未改动区域。
 */

export type DiffLineKind = 'context' | 'added' | 'removed';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

export type DiffDisplayBlock =
  | {
      type: 'line';
      id: string;
      line: DiffLine;
    }
  | {
      type: 'collapsed';
      id: string;
      hiddenCount: number;
      lines: DiffLine[];
    };

export interface LineDiffResult {
  hasChanges: boolean;
  addedCount: number;
  removedCount: number;
  lines: DiffLine[];
  blocks: DiffDisplayBlock[];
}

// 防止超巨型文本在极端场景下消耗过多内存或阻塞 UI
const MAX_MYERS_COMBINED_LINES = 4000;
const MAX_MYERS_EDIT_DISTANCE = 1400;

/**
 * 规范化待对比文本：
 * - 将 CRLF 与 CR 统一转换为 LF；
 * - 忽略文件末尾换行数量差异，避免因尾随换行差异产生伪变更。
 */
export function normalizeTextForDiff(raw: string | null | undefined): string[] {
  if (!raw) {
    return [];
  }
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/, '');
  if (!normalized) {
    return [];
  }
  return normalized.split('\n');
}

interface EditOp {
  kind: DiffLineKind;
  oldIdx: number | null;
  newIdx: number | null;
}

/**
 * Myers O(ND) 行级最短编辑脚本算法实现。
 */
function runMyersDiff(oldSlice: string[], newSlice: string[]): EditOp[] | null {
  const n = oldSlice.length;
  const m = newSlice.length;
  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE);
  const offset = maxD;

  let v = new Int32Array(2 * maxD + 1);
  v.fill(-1);
  v[offset + 1] = 0;

  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(new Int32Array(v));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (
        k === -d ||
        (k !== d && v[offset + k - 1] < v[offset + k + 1])
      ) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;

      while (x < n && y < m && oldSlice[x] === newSlice[y]) {
        x += 1;
        y += 1;
      }

      v[offset + k] = x;

      if (x >= n && y >= m) {
        // 反向回溯构造最短编辑脚本
        const reversed: EditOp[] = [];
        let curX = n;
        let curY = m;

        for (let step = d; step > 0; step -= 1) {
          const prevV = trace[step];
          const curK = curX - curY;
          let prevK: number;
          if (
            curK === -step ||
            (curK !== step &&
              prevV[offset + curK - 1] < prevV[offset + curK + 1])
          ) {
            prevK = curK + 1;
          } else {
            prevK = curK - 1;
          }

          const prevX = prevV[offset + prevK];
          const prevY = prevX - prevK;

          while (curX > prevX && curY > prevY) {
            curX -= 1;
            curY -= 1;
            reversed.push({ kind: 'context', oldIdx: curX, newIdx: curY });
          }

          if (curX === prevX) {
            curY -= 1;
            reversed.push({ kind: 'added', oldIdx: null, newIdx: curY });
          } else {
            curX -= 1;
            reversed.push({ kind: 'removed', oldIdx: curX, newIdx: null });
          }
        }

        while (curX > 0 && curY > 0) {
          curX -= 1;
          curY -= 1;
          reversed.push({ kind: 'context', oldIdx: curX, newIdx: curY });
        }

        reversed.reverse();
        return reversed;
      }
    }
  }

  return null;
}

/**
 * 按前后上下文行数折叠连续未改动行，产出可直接渲染的块列表。
 */
function buildDisplayBlocks(
  lines: DiffLine[],
  contextLines: number,
): DiffDisplayBlock[] {
  if (lines.length === 0) {
    return [];
  }

  const visible = new Uint8Array(lines.length);
  let hasAnyChange = false;

  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].kind !== 'context') {
      hasAnyChange = true;
      const start = Math.max(0, i - contextLines);
      const end = Math.min(lines.length - 1, i + contextLines);
      for (let j = start; j <= end; j += 1) {
        visible[j] = 1;
      }
    }
  }

  if (!hasAnyChange) {
    return lines.map((line, index) => ({
      type: 'line',
      id: `line-${index}`,
      line,
    }));
  }

  const blocks: DiffDisplayBlock[] = [];
  let i = 0;
  let collapseSeq = 0;

  while (i < lines.length) {
    if (visible[i] === 1) {
      blocks.push({
        type: 'line',
        id: `line-${i}`,
        line: lines[i],
      });
      i += 1;
      continue;
    }

    const start = i;
    while (i < lines.length && visible[i] === 0) {
      i += 1;
    }
    const hiddenLines = lines.slice(start, i);

    // 仅 1 行隐藏时不折叠，减少多余交互条
    if (hiddenLines.length <= 1) {
      for (let k = start; k < i; k += 1) {
        blocks.push({
          type: 'line',
          id: `line-${k}`,
          line: lines[k],
        });
      }
    } else {
      collapseSeq += 1;
      blocks.push({
        type: 'collapsed',
        id: `collapsed-${collapseSeq}-${start}`,
        hiddenCount: hiddenLines.length,
        lines: hiddenLines,
      });
    }
  }

  return blocks;
}

/**
 * 计算两段文本之间的行级红绿差异。
 * @param baseText 原始基准文本（左侧 / 旧版本）
 * @param nextText 当前草稿文本（右侧 / 新版本）
 * @param contextLines 变更行前后保留的未改动上下文行数，默认 2 行
 */
export function computeLineDiff(
  baseText: string | null | undefined,
  nextText: string | null | undefined,
  contextLines = 2,
): LineDiffResult {
  const oldLines = normalizeTextForDiff(baseText);
  const newLines = normalizeTextForDiff(nextText);

  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] ===
      newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const oldMid = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const newMid = newLines.slice(prefixLen, newLines.length - suffixLen);

  const lines: DiffLine[] = [];

  // 1. 相同前缀
  for (let i = 0; i < prefixLen; i += 1) {
    lines.push({
      kind: 'context',
      text: oldLines[i],
      oldLineNumber: i + 1,
      newLineNumber: i + 1,
    });
  }

  let addedCount = 0;
  let removedCount = 0;

  // 2. 中间差异区域
  if (oldMid.length === 0 && newMid.length > 0) {
    for (let i = 0; i < newMid.length; i += 1) {
      addedCount += 1;
      lines.push({
        kind: 'added',
        text: newMid[i],
        oldLineNumber: null,
        newLineNumber: prefixLen + i + 1,
      });
    }
  } else if (newMid.length === 0 && oldMid.length > 0) {
    for (let i = 0; i < oldMid.length; i += 1) {
      removedCount += 1;
      lines.push({
        kind: 'removed',
        text: oldMid[i],
        oldLineNumber: prefixLen + i + 1,
        newLineNumber: null,
      });
    }
  } else if (oldMid.length > 0 && newMid.length > 0) {
    const canRunMyers =
      oldMid.length + newMid.length <= MAX_MYERS_COMBINED_LINES;
    const ops = canRunMyers ? runMyersDiff(oldMid, newMid) : null;

    if (ops) {
      for (const op of ops) {
        if (op.kind === 'context' && op.oldIdx !== null && op.newIdx !== null) {
          lines.push({
            kind: 'context',
            text: oldMid[op.oldIdx],
            oldLineNumber: prefixLen + op.oldIdx + 1,
            newLineNumber: prefixLen + op.newIdx + 1,
          });
        } else if (op.kind === 'removed' && op.oldIdx !== null) {
          removedCount += 1;
          lines.push({
            kind: 'removed',
            text: oldMid[op.oldIdx],
            oldLineNumber: prefixLen + op.oldIdx + 1,
            newLineNumber: null,
          });
        } else if (op.kind === 'added' && op.newIdx !== null) {
          addedCount += 1;
          lines.push({
            kind: 'added',
            text: newMid[op.newIdx],
            oldLineNumber: null,
            newLineNumber: prefixLen + op.newIdx + 1,
          });
        }
      }
    } else {
      // 超大文本差异保护降级：先展示旧块删除，再展示新块新增
      for (let i = 0; i < oldMid.length; i += 1) {
        removedCount += 1;
        lines.push({
          kind: 'removed',
          text: oldMid[i],
          oldLineNumber: prefixLen + i + 1,
          newLineNumber: null,
        });
      }
      for (let i = 0; i < newMid.length; i += 1) {
        addedCount += 1;
        lines.push({
          kind: 'added',
          text: newMid[i],
          oldLineNumber: null,
          newLineNumber: prefixLen + i + 1,
        });
      }
    }
  }

  // 3. 相同后缀
  const oldSuffixStart = oldLines.length - suffixLen;
  const newSuffixStart = newLines.length - suffixLen;
  for (let i = 0; i < suffixLen; i += 1) {
    lines.push({
      kind: 'context',
      text: oldLines[oldSuffixStart + i],
      oldLineNumber: oldSuffixStart + i + 1,
      newLineNumber: newSuffixStart + i + 1,
    });
  }

  const hasChanges = addedCount > 0 || removedCount > 0;
  const blocks = buildDisplayBlocks(lines, contextLines);

  return {
    hasChanges,
    addedCount,
    removedCount,
    lines,
    blocks,
  };
}
