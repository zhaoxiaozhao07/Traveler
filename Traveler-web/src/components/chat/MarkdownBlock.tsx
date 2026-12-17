import {
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { Check, Copy } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useUIStore, type ResolvedTheme } from '@/stores/useUIStore';

// =============================================================================
// Shiki 异步单例高亮引擎与内存缓存
// =============================================================================

type ShikiModule = typeof import('shiki');
type ShikiHighlighter = Awaited<ReturnType<ShikiModule['createHighlighter']>>;

const SHIKI_THEMES: Record<ResolvedTheme, 'github-light' | 'github-dark-default'> = {
  light: 'github-light',
  dark: 'github-dark-default',
};

const MAX_HIGHLIGHT_CACHE_SIZE = 400;
const highlightHtmlCache = new Map<string, string>();
const loadedLanguagesSet = new Set<string>();
const pendingLanguageLoads = new Map<string, Promise<boolean>>();

let shikiModulePromise: Promise<ShikiModule> | null = null;
let highlighterPromise: Promise<ShikiHighlighter> | null = null;

function loadShikiModule(): Promise<ShikiModule> {
  if (!shikiModulePromise) {
    shikiModulePromise = import('shiki');
  }
  return shikiModulePromise;
}

function getShikiHighlighter(): Promise<ShikiHighlighter> {
  if (!highlighterPromise) {
    highlighterPromise = loadShikiModule().then((shiki) =>
      shiki.createHighlighter({
        themes: ['github-light', 'github-dark-default'],
        langs: [],
      }),
    );
  }
  return highlighterPromise;
}

function cacheHighlightResult(key: string, html: string): void {
  if (highlightHtmlCache.size >= MAX_HIGHLIGHT_CACHE_SIZE) {
    const oldestKey = highlightHtmlCache.keys().next().value;
    if (oldestKey !== undefined) {
      highlightHtmlCache.delete(oldestKey);
    }
  }
  highlightHtmlCache.set(key, html);
}

/**
 * 规范化代码块语言标识，映射常见简称并过滤不支持的非法语言名。
 */
function normalizeLanguage(rawLang: string): string {
  const cleaned = rawLang.trim().toLowerCase().replace(/^language-/, '');
  if (!cleaned) {
    return 'text';
  }
  const aliasMap: Record<string, string> = {
    js: 'javascript',
    ts: 'typescript',
    py: 'python',
    sh: 'bash',
    shell: 'bash',
    zsh: 'bash',
    yml: 'yaml',
    md: 'markdown',
    plaintext: 'text',
    plain: 'text',
    txt: 'text',
    'c++': 'cpp',
    'c#': 'csharp',
  };
  return aliasMap[cleaned] ?? cleaned;
}

async function ensureLanguageLoaded(
  highlighter: ShikiHighlighter,
  shiki: ShikiModule,
  lang: string,
): Promise<boolean> {
  if (lang === 'text') {
    return false;
  }
  if (loadedLanguagesSet.has(lang)) {
    return true;
  }

  const isBundled =
    lang in shiki.bundledLanguages || lang in shiki.bundledLanguagesAlias;
  if (!isBundled) {
    return false;
  }

  const existingLoad = pendingLanguageLoads.get(lang);
  if (existingLoad) {
    return existingLoad;
  }

  const loadPromise = highlighter
    .loadLanguage(lang as Parameters<ShikiHighlighter['loadLanguage']>[0])
    .then(() => {
      loadedLanguagesSet.add(lang);
      return true;
    })
    .catch(() => false)
    .finally(() => {
      pendingLanguageLoads.delete(lang);
    });

  pendingLanguageLoads.set(lang, loadPromise);
  return loadPromise;
}

async function highlightCodeWithShiki(
  code: string,
  lang: string,
  theme: ResolvedTheme,
): Promise<string | null> {
  const shikiTheme = SHIKI_THEMES[theme];
  const cacheKey = `${shikiTheme}:${lang}:${code}`;
  const cached = highlightHtmlCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const [shiki, highlighter] = await Promise.all([
      loadShikiModule(),
      getShikiHighlighter(),
    ]);
    const canHighlight = await ensureLanguageLoaded(highlighter, shiki, lang);
    if (!canHighlight) {
      return null;
    }

    const html = highlighter.codeToHtml(code, {
      lang,
      theme: shikiTheme,
    });
    cacheHighlightResult(cacheKey, html);
    return html;
  } catch {
    return null;
  }
}

// =============================================================================
// 顶层 Markdown 安全分块切分器
// =============================================================================

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const LIST_ITEM_START_RE = /^[ ]{0,3}(?:[-*+]|\d+[.)])\s+/;
const REF_LINK_DEF_RE = /^[ ]{0,3}\[[^\]]+\]:\s+\S+/m;

/**
 * 将完整 Markdown 安全切分为顶层独立块，以便历史稳定块被 React.memo 精准缓存。
 * 规则：
 * 1. 严禁在未闭合的围栏代码块（``` / ~~~）中间切断；
 * 2. 严禁在未闭合的多行块级数学公式（$$ ... $$）中间切断；
 * 3. 表格块与连续列表缩进续行保持完整不拆碎；
 * 4. 若文档包含引用式链接定义（[ref]: url），退回整体单块以防跨块丢引用。
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    return [];
  }

  // 包含引用式链接定义时，整体作为单块确保链接解析完整
  if (REF_LINK_DEF_RE.test(normalized)) {
    return [normalized];
  }

  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let currentLines: string[] = [];

  let inFence = false;
  let fenceChar = '';
  let fenceLength = 0;
  let inDisplayMath = false;

  const flushCurrent = () => {
    if (currentLines.length === 0) {
      return;
    }
    const text = currentLines.join('\n').trimEnd();
    if (text.trim().length > 0) {
      blocks.push(text);
    }
    currentLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    // 1. 围栏代码块状态处理
    if (inFence) {
      currentLines.push(line);
      const closeRe = new RegExp(
        `^[ ]{0,3}${fenceChar}{${fenceLength},}[ \\t]*$`,
      );
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLength = 0;
      }
      continue;
    }

    // 2. 多行块级数学公式状态处理
    if (inDisplayMath) {
      currentLines.push(line);
      if (trimmed.endsWith('$$')) {
        inDisplayMath = false;
      }
      continue;
    }

    // 3. 检测进入围栏代码块
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0];
      const rest = line.slice(fenceMatch[0].length);
      // CommonMark 规则：反引号围栏的 info string 不能包含反引号
      if (char === '~' || !rest.includes('`')) {
        inFence = true;
        fenceChar = char;
        fenceLength = marker.length;
        currentLines.push(line);
        continue;
      }
    }

    // 4. 检测进入多行块级公式（单行 $$...$$ 无需进入多行态）
    if (trimmed.startsWith('$$')) {
      const afterOpen = trimmed.slice(2);
      if (!afterOpen.includes('$$')) {
        inDisplayMath = true;
      }
      currentLines.push(line);
      continue;
    }

    // 5. 空行作为候选顶层块边界
    if (trimmed === '') {
      // 查看下一个非空行，若属于当前列表的缩进续行或下一列表项，则不切分以保持列表序号连续
      let nextNonEmptyIdx = i + 1;
      while (nextNonEmptyIdx < lines.length && lines[nextNonEmptyIdx].trim() === '') {
        nextNonEmptyIdx += 1;
      }

      if (currentLines.length > 0 && nextNonEmptyIdx < lines.length) {
        const nextLine = lines[nextNonEmptyIdx];
        const prevBlockStartsWithList = LIST_ITEM_START_RE.test(currentLines[0]);
        const nextIsIndentedContinuation = /^(?: {2,}|\t)\S/.test(nextLine);
        const nextIsListItem = LIST_ITEM_START_RE.test(nextLine);
        if (prevBlockStartsWithList && (nextIsIndentedContinuation || nextIsListItem)) {
          currentLines.push(line);
          continue;
        }
      }

      flushCurrent();
      continue;
    }

    currentLines.push(line);
  }

  flushCurrent();
  return blocks;
}

// =============================================================================
// 代码块组件（Shiki 双主题高亮 + 一键复制）
// =============================================================================

interface ShikiCodeBlockProps {
  code: string;
  language: string;
}

const ShikiCodeBlock = memo(function ShikiCodeBlock({
  code,
  language,
}: ShikiCodeBlockProps) {
  const resolvedTheme = useUIStore((s) => s.resolvedTheme);
  const normalizedLang = useMemo(() => normalizeLanguage(language), [language]);
  const displayLang = language.trim() || 'text';

  const shikiTheme = SHIKI_THEMES[resolvedTheme];
  const cacheKey = `${shikiTheme}:${normalizedLang}:${code}`;

  const [highlightState, setHighlightState] = useState<{
    key: string;
    html: string;
  } | null>(() => {
    const cached = highlightHtmlCache.get(cacheKey);
    return cached !== undefined ? { key: cacheKey, html: cached } : null;
  });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const cached = highlightHtmlCache.get(cacheKey);
    if (cached !== undefined) {
      setHighlightState({ key: cacheKey, html: cached });
      return;
    }

    if (normalizedLang === 'text') {
      return;
    }

    let cancelled = false;
    void highlightCodeWithShiki(code, normalizedLang, resolvedTheme).then(
      (html) => {
        if (!cancelled && html) {
          setHighlightState({ key: cacheKey, html });
        }
      },
    );

    return () => {
      cancelled = true;
    };
  }, [cacheKey, code, normalizedLang, resolvedTheme]);

  const highlightedHtml =
    highlightState && highlightState.key === cacheKey
      ? highlightState.html
      : null;

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // 剪贴板不可用时静默降级
    }
  }, [code]);

  return (
    <div className="my-3.5 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]">
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3.5 py-1.5 text-xs text-[var(--text-secondary)]">
        <span className="font-mono text-[11px] font-medium tracking-wide uppercase">
          {displayLang}
        </span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label="复制代码"
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          {copied ? (
            <>
              <Check className="h-3.5 w-3.5 text-[var(--success)]" />
              <span className="text-[var(--success)]">已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" />
              <span>复制</span>
            </>
          )}
        </button>
      </div>

      {highlightedHtml ? (
        <div
          className="overflow-x-auto p-3.5 text-[0.84rem] leading-[1.6] [&_code]:!bg-transparent [&_code]:!font-mono [&_pre]:!m-0 [&_pre]:!border-0 [&_pre]:!bg-transparent [&_pre]:!p-0"
          dangerouslySetInnerHTML={{ __html: highlightedHtml }}
        />
      ) : (
        <pre className="!m-0 overflow-x-auto !border-0 !bg-transparent p-3.5">
          <code className="block font-mono text-[0.84rem] leading-[1.6] text-[var(--text-primary)]">
            {code}
          </code>
        </pre>
      )}
    </div>
  );
});

// =============================================================================
// 单个 Markdown 块渲染器（Memo 缓存）
// =============================================================================

function extractTextFromChildren(children: ReactNode): string {
  if (typeof children === 'string') {
    return children;
  }
  if (typeof children === 'number') {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map(extractTextFromChildren).join('');
  }
  if (isValidElement<{ children?: ReactNode }>(children)) {
    return extractTextFromChildren(children.props.children);
  }
  return '';
}

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];

const MARKDOWN_COMPONENTS: Components = {
  pre({ children }) {
    // 提取围栏代码块内的 language 与纯代码文本，转交 ShikiCodeBlock 渲染
    if (
      isValidElement<{ className?: string; children?: ReactNode }>(children)
    ) {
      const className = children.props.className ?? '';
      const langMatch = /language-([^\s]+)/.exec(className);
      const rawCode = extractTextFromChildren(children.props.children).replace(
        /\n$/,
        '',
      );
      return (
        <ShikiCodeBlock
          code={rawCode}
          language={langMatch ? langMatch[1] : 'text'}
        />
      );
    }
    return <pre>{children}</pre>;
  },

  table({ children, ...props }) {
    return (
      <div className="table-scroll-wrapper overflow-x-auto">
        <table {...props}>{children}</table>
      </div>
    );
  },

  a({ children, href, ...props }) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        {...props}
      >
        {children}
      </a>
    );
  },

  img({ alt, src, ...props }) {
    return (
      <img
        src={src}
        alt={alt ?? '插图'}
        loading="lazy"
        className="my-2 max-h-[420px] max-w-full rounded-xl border border-[var(--border-subtle)] object-contain"
        {...props}
      />
    );
  },
};

interface MarkdownChunkProps {
  chunk: string;
}

const MarkdownChunk = memo(function MarkdownChunk({ chunk }: MarkdownChunkProps) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={MARKDOWN_COMPONENTS}
    >
      {chunk}
    </ReactMarkdown>
  );
});

// =============================================================================
// 对外导出的高性能块级 Memo 富文本引擎
// =============================================================================

export interface MarkdownBlockProps {
  /** 完整 Markdown 源文本 */
  content: string;
  /** 是否正处于流式增量生成中 */
  isStreaming?: boolean;
  /** 可选附加样式类 */
  className?: string;
}

/**
 * 高性能块级 Memo 富文本渲染引擎：
 * - 顶层安全分块，历史稳定块通过 React.memo 零重渲染，流式仅刷新末尾活跃块；
 * - 集成 GFM 表格（横滑防撑破）、KaTeX 数学公式与 Shiki 双主题懒加载代码高亮。
 */
export const MarkdownBlock = memo(function MarkdownBlock({
  content,
  isStreaming: _isStreaming = false,
  className,
}: MarkdownBlockProps) {
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content]);

  if (blocks.length === 0) {
    return null;
  }

  return (
    <div className={cn('traveler-prose min-w-0', className)}>
      {blocks.map((chunk, index) => (
        <div key={`block-${index}`} className="min-w-0">
          <MarkdownChunk chunk={chunk} />
        </div>
      ))}
    </div>
  );
});
