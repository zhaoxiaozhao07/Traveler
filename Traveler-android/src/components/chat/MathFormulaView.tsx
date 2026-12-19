import React, { memo, useCallback, useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Check, Copy } from 'lucide-react-native';
import { toast } from '@/components/common';
import { useTheme } from '@/theme';

/**
 * 纯 React Native LaTeX 数学公式解析与排版引擎：
 * - 零 WebView 依赖，毫秒级渲染，杜绝长对话列表 OOM 与高度跳动；
 * - 支持希腊字母与常用数学符号映射、\frac{a}{b} 分子分母横线排版、\sqrt{x} 根号排版、
 *   上下标（x^{n} / x_{i}）真实字号缩放偏移、\text{} / \mathbf{} / \mathit{} 与块级居中展示。
 */

const LATEX_SYMBOLS: Record<string, string> = {
  // 希腊字母（小写）
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
  rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  // 希腊字母（大写）
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  // 运算符与关系符
  times: '×', div: '÷', pm: '±', mp: '∓', cdot: '·', ast: '∗', star: '⋆',
  circ: '∘', bullet: '•', oplus: '⊕', otimes: '⊗',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠',
  approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝',
  ll: '≪', gg: '≫', subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇',
  in: '∈', notin: '∉', ni: '∋', cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅',
  forall: '∀', exists: '∃', neg: '¬', lnot: '¬', land: '∧', lor: '∨',
  infty: '∞', partial: '∂', nabla: '∇', hbar: 'ℏ', ell: 'ℓ', aleph: 'ℵ',
  sum: '∑', prod: '∏', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
  rightarrow: '→', to: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⇔', mapsto: '↦',
  uparrow: '↑', downarrow: '↓',
  ldots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱', dots: '…',
  angle: '∠', perp: '⊥', parallel: '∥', triangle: '△', degree: '°',
  prime: '′', quad: '  ', qquad: '    ', ',': ' ', ';': ' ', '!': '',
};

const SUPERSCRIPT_MAP: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  'n': 'ⁿ', 'i': 'ⁱ', 'x': 'ˣ', 'y': 'ʸ', 'k': 'ᵏ', 't': 'ᵗ', 'a': 'ᵃ', 'b': 'ᵇ', 'c': 'ᶜ',
};

const SUBSCRIPT_MAP: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
  'a': 'ₐ', 'e': 'ₑ', 'h': 'ₕ', 'i': 'ᵢ', 'j': 'ⱼ', 'k': 'ₖ', 'l': 'ₗ', 'm': 'ₘ',
  'n': 'ₙ', 'o': 'ₒ', 'p': 'ₚ', 'r': 'ᵣ', 's': 'ₛ', 't': 'ₜ', 'u': 'ᵤ', 'v': 'ᵥ', 'x': 'ₓ',
};

type MathNode =
  | { type: 'text'; value: string; bold?: boolean; italic?: boolean; roman?: boolean }
  | { type: 'frac'; num: MathNode[]; den: MathNode[] }
  | { type: 'sqrt'; body: MathNode[]; index?: MathNode[] }
  | { type: 'script'; base: MathNode; sup?: MathNode[]; sub?: MathNode[] };

function readBracedGroup(src: string, start: number): { content: string; next: number } {
  let i = start;
  while (i < src.length && src[i] === ' ') {
    i += 1;
  }
  if (i >= src.length) {
    return { content: '', next: i };
  }
  if (src[i] !== '{') {
    if (src[i] === '\\') {
      const m = /^\\([A-Za-z]+|.)/.exec(src.slice(i));
      if (m) {
        return { content: m[0], next: i + m[0].length };
      }
    }
    return { content: src[i], next: i + 1 };
  }
  let depth = 0;
  let j = i;
  while (j < src.length) {
    if (src[j] === '\\') {
      j += 2;
      continue;
    }
    if (src[j] === '{') depth += 1;
    else if (src[j] === '}') {
      depth -= 1;
      if (depth === 0) {
        return { content: src.slice(i + 1, j), next: j + 1 };
      }
    }
    j += 1;
  }
  return { content: src.slice(i + 1), next: src.length };
}

function parseMathAst(raw: string): MathNode[] {
  const nodes: MathNode[] = [];
  const src = raw.trim();
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    // 上下标挂载到前一个节点
    if (ch === '^' || ch === '_') {
      const isSup = ch === '^';
      const grp = readBracedGroup(src, i + 1);
      const parsedGrp = parseMathAst(grp.content);
      const prev = nodes[nodes.length - 1];
      if (prev) {
        if (prev.type === 'script') {
          if (isSup) prev.sup = parsedGrp;
          else prev.sub = parsedGrp;
        } else {
          nodes[nodes.length - 1] = {
            type: 'script',
            base: prev,
            sup: isSup ? parsedGrp : undefined,
            sub: !isSup ? parsedGrp : undefined,
          };
        }
      } else {
        nodes.push({
          type: 'script',
          base: { type: 'text', value: '' },
          sup: isSup ? parsedGrp : undefined,
          sub: !isSup ? parsedGrp : undefined,
        });
      }
      i = grp.next;
      continue;
    }

    // 反斜杠命令
    if (ch === '\\') {
      const cmdMatch = /^\\([A-Za-z]+|[^A-Za-z\s])/.exec(src.slice(i));
      if (!cmdMatch) {
        i += 1;
        continue;
      }
      const cmd = cmdMatch[1];
      i += cmdMatch[0].length;

      if (cmd === 'left' || cmd === 'right') {
        while (i < src.length && src[i] === ' ') i += 1;
        if (i < src.length) {
          if (src[i] === '.') {
            i += 1;
          } else if (src[i] === '\\' && (src[i + 1] === '{' || src[i + 1] === '}')) {
            nodes.push({ type: 'text', value: src[i + 1], roman: true });
            i += 2;
          } else {
            nodes.push({ type: 'text', value: src[i], roman: true });
            i += 1;
          }
        }
        continue;
      }

      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const num = readBracedGroup(src, i);
        const den = readBracedGroup(src, num.next);
        nodes.push({
          type: 'frac',
          num: parseMathAst(num.content),
          den: parseMathAst(den.content),
        });
        i = den.next;
        continue;
      }

      if (cmd === 'sqrt') {
        let indexNodes: MathNode[] | undefined;
        let cursor = i;
        while (cursor < src.length && src[cursor] === ' ') cursor += 1;
        if (src[cursor] === '[') {
          const closeBracket = src.indexOf(']', cursor + 1);
          if (closeBracket !== -1) {
            indexNodes = parseMathAst(src.slice(cursor + 1, closeBracket));
            cursor = closeBracket + 1;
          }
        }
        const body = readBracedGroup(src, cursor);
        nodes.push({
          type: 'sqrt',
          index: indexNodes,
          body: parseMathAst(body.content),
        });
        i = body.next;
        continue;
      }

      if (cmd === 'text' || cmd === 'mathrm' || cmd === 'operatorname') {
        const grp = readBracedGroup(src, i);
        nodes.push({ type: 'text', value: grp.content, roman: true });
        i = grp.next;
        continue;
      }

      if (cmd === 'mathbf' || cmd === 'boldsymbol' || cmd === 'mathbb') {
        const grp = readBracedGroup(src, i);
        nodes.push({ type: 'text', value: grp.content, bold: true, roman: true });
        i = grp.next;
        continue;
      }

      if (cmd === 'mathit') {
        const grp = readBracedGroup(src, i);
        nodes.push({ type: 'text', value: grp.content, italic: true });
        i = grp.next;
        continue;
      }

      if (cmd in LATEX_SYMBOLS) {
        nodes.push({ type: 'text', value: LATEX_SYMBOLS[cmd], roman: true });
        continue;
      }

      if (cmd === '{' || cmd === '}' || cmd === '%' || cmd === '_' || cmd === '&' || cmd === '$') {
        nodes.push({ type: 'text', value: cmd, roman: true });
        continue;
      }

      // 已知函数名保持正体（sin/cos/log/lim/exp/max/min 等）
      nodes.push({ type: 'text', value: cmd, roman: true });
      continue;
    }

    // 独立花括号组直接展开
    if (ch === '{') {
      const grp = readBracedGroup(src, i);
      nodes.push(...parseMathAst(grp.content));
      i = grp.next;
      continue;
    }

    // 普通变量 / 数字 / 运算符
    if (/[A-Za-z]/.test(ch)) {
      nodes.push({ type: 'text', value: ch, italic: true });
      i += 1;
      continue;
    }

    if (ch === ' ') {
      if (nodes.length > 0) {
        const last = nodes[nodes.length - 1];
        if (!(last.type === 'text' && last.value.endsWith(' '))) {
          nodes.push({ type: 'text', value: ' ', roman: true });
        }
      }
      i += 1;
      continue;
    }

    nodes.push({ type: 'text', value: ch, roman: true });
    i += 1;
  }

  return nodes;
}

/**
 * 将行内 LaTeX 公式转换为美观的 Unicode 数学排版文本（可在 <Text> 内无缝混排，不破坏中文行高）。
 */
export function formatInlineLatex(raw: string): string {
  const nodes = parseMathAst(raw);
  const renderPlain = (list: MathNode[]): string =>
    list
      .map((node) => {
        switch (node.type) {
          case 'text':
            return node.value;
          case 'frac':
            return `(${renderPlain(node.num)}/${renderPlain(node.den)})`;
          case 'sqrt': {
            const idxText = node.index ? toScript(renderPlain(node.index), SUPERSCRIPT_MAP) : '';
            return `${idxText}√(${renderPlain(node.body)})`;
          }
          case 'script': {
            const base = renderPlain([node.base]);
            const sub = node.sub ? toScript(renderPlain(node.sub), SUBSCRIPT_MAP) : '';
            const sup = node.sup ? toScript(renderPlain(node.sup), SUPERSCRIPT_MAP) : '';
            return `${base}${sub}${sup}`;
          }
          default:
            return '';
        }
      })
      .join('');
  return renderPlain(nodes).replace(/\s+/g, ' ').trim() || raw.trim();
}

function toScript(text: string, table: Record<string, string>): string {
  let allMapped = true;
  let out = '';
  for (const ch of text) {
    if (ch in table) {
      out += table[ch];
    } else {
      allMapped = false;
      break;
    }
  }
  if (allMapped && out) {
    return out;
  }
  return text.length > 1 ? `(${text})` : text;
}

const MathNodeList = memo(function MathNodeList({
  nodes,
  fontSize,
  color,
  borderColor,
}: {
  nodes: MathNode[];
  fontSize: number;
  color: string;
  borderColor: string;
}) {
  return (
    <View style={styles.nodeRow}>
      {nodes.map((node, idx) => (
        <MathNodeView
          key={`mn-${idx}`}
          node={node}
          fontSize={fontSize}
          color={color}
          borderColor={borderColor}
        />
      ))}
    </View>
  );
});

const MathNodeView = memo(function MathNodeView({
  node,
  fontSize,
  color,
  borderColor,
}: {
  node: MathNode;
  fontSize: number;
  color: string;
  borderColor: string;
}) {
  switch (node.type) {
    case 'text':
      return (
        <Text
          style={{
            fontSize,
            lineHeight: Math.round(fontSize * 1.35),
            color,
            fontStyle: node.italic && !node.roman ? 'italic' : 'normal',
            fontWeight: node.bold ? '700' : '400',
            fontFamily: node.roman ? undefined : 'serif',
          }}
        >
          {node.value}
        </Text>
      );

    case 'frac': {
      const childSize = Math.max(11, Math.round(fontSize * 0.82));
      return (
        <View style={styles.fracBox}>
          <View style={styles.fracPart}>
            <MathNodeList
              nodes={node.num}
              fontSize={childSize}
              color={color}
              borderColor={borderColor}
            />
          </View>
          <View style={[styles.fracBar, { backgroundColor: color }]} />
          <View style={styles.fracPart}>
            <MathNodeList
              nodes={node.den}
              fontSize={childSize}
              color={color}
              borderColor={borderColor}
            />
          </View>
        </View>
      );
    }

    case 'sqrt': {
      const childSize = Math.max(12, Math.round(fontSize * 0.94));
      return (
        <View style={styles.sqrtRow}>
          {node.index ? (
            <View style={styles.sqrtIndex}>
              <MathNodeList
                nodes={node.index}
                fontSize={Math.max(9, Math.round(fontSize * 0.62))}
                color={color}
                borderColor={borderColor}
              />
            </View>
          ) : null}
          <Text
            style={{
              fontSize: Math.round(fontSize * 1.15),
              lineHeight: Math.round(fontSize * 1.25),
              color,
              fontWeight: '400',
            }}
          >
            √
          </Text>
          <View style={[styles.sqrtBody, { borderTopColor: color }]}>
            <MathNodeList
              nodes={node.body}
              fontSize={childSize}
              color={color}
              borderColor={borderColor}
            />
          </View>
        </View>
      );
    }

    case 'script': {
      const scriptSize = Math.max(10, Math.round(fontSize * 0.72));
      return (
        <View style={styles.scriptRow}>
          <MathNodeView
            node={node.base}
            fontSize={fontSize}
            color={color}
            borderColor={borderColor}
          />
          <View style={styles.scriptStack}>
            {node.sup ? (
              <View style={styles.supWrap}>
                <MathNodeList
                  nodes={node.sup}
                  fontSize={scriptSize}
                  color={color}
                  borderColor={borderColor}
                />
              </View>
            ) : null}
            {node.sub ? (
              <View style={styles.subWrap}>
                <MathNodeList
                  nodes={node.sub}
                  fontSize={scriptSize}
                  color={color}
                  borderColor={borderColor}
                />
              </View>
            ) : null}
          </View>
        </View>
      );
    }

    default:
      return null;
  }
});

export interface MathFormulaBlockProps {
  formula: string;
}

/**
 * 块级数学公式卡片（$$ ... $$）：
 * 居中结构化排版，支持多行公式、横向滚动与一键复制 LaTeX 源码。
 */
export const MathFormulaBlock = memo(function MathFormulaBlock({
  formula,
}: MathFormulaBlockProps) {
  const { colors, radii, touchTarget } = useTheme();
  const [copied, setCopied] = useState(false);

  const lines = useMemo(
    () =>
      formula
        .split(/\\\\|\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    [formula],
  );

  const parsedLines = useMemo(
    () => lines.map((line) => parseMathAst(line)),
    [lines],
  );

  const handleCopy = useCallback(async () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      await Clipboard.setStringAsync(formula);
      setCopied(true);
      toast.success('已复制 LaTeX 公式');
      setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error('复制公式失败');
    }
  }, [formula]);

  return (
    <View
      style={[
        styles.blockCard,
        {
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderRadius: radii.card,
        },
      ]}
    >
      <View style={styles.blockTopBar}>
        <Text style={[styles.mathTag, { color: colors.foregroundExtraMuted }]}>
          MATH
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="复制数学公式"
          hitSlop={touchTarget.hitSlop}
          onPress={() => void handleCopy()}
          style={({ pressed }) => [styles.copyBtn, pressed && { opacity: 0.7 }]}
        >
          {copied ? (
            <Check size={12} color={colors.statusDotOnline} />
          ) : (
            <Copy size={12} color={colors.foregroundMuted} />
          )}
          <Text
            style={{
              fontSize: 11,
              color: copied ? colors.statusDotOnline : colors.foregroundMuted,
            }}
          >
            {copied ? '已复制' : '复制'}
          </Text>
        </Pressable>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollCenter}
      >
        <View style={styles.linesColumn}>
          {parsedLines.map((ast, idx) => (
            <MathNodeList
              key={`mline-${idx}`}
              nodes={ast}
              fontSize={16.5}
              color={colors.foreground}
              borderColor={colors.border}
            />
          ))}
        </View>
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  blockCard: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 12,
    paddingTop: 6,
    paddingBottom: 12,
    marginVertical: 2,
  },
  blockTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  mathTag: {
    fontSize: 10,
    fontWeight: '600',
    letterSpacing: 0.6,
  },
  copyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 2,
    paddingHorizontal: 6,
  },
  scrollCenter: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingVertical: 4,
  },
  linesColumn: {
    alignItems: 'center',
    gap: 8,
  },
  nodeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'nowrap',
  },
  fracBox: {
    alignItems: 'center',
    justifyContent: 'center',
    marginHorizontal: 3,
  },
  fracPart: {
    paddingHorizontal: 3,
    paddingVertical: 1,
  },
  fracBar: {
    width: '100%',
    minWidth: 14,
    height: 1.2,
    marginVertical: 1.5,
  },
  sqrtRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 2,
  },
  sqrtIndex: {
    marginRight: -3,
    marginBottom: 8,
  },
  sqrtBody: {
    borderTopWidth: 1.2,
    paddingHorizontal: 3,
    paddingTop: 1,
  },
  scriptRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  scriptStack: {
    justifyContent: 'space-between',
    marginLeft: 1,
  },
  supWrap: {
    marginBottom: 4,
  },
  subWrap: {
    marginTop: 4,
  },
});
