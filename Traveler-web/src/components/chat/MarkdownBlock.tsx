import {
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { Check, Copy } from 'lucide-react';
import { AuthImage } from '@/components/common/AuthImage';
import { toast } from '@/components/common/Toast';
import { copyToClipboard } from '@/lib/clipboard';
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
const STREAM_HIGHLIGHT_THROTTLE_MS = 150;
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
  skipCache = false,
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
    if (!skipCache) {
      cacheHighlightResult(cacheKey, html);
    }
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
const REF_LINK_DEF_LINE_RE = /^[ ]{0,3}\[[^\]]+\]:\s+\S+/;

/**
 * 仅在非围栏代码块行中检测引用式链接定义，防止代码块内的 [key]: value 误触发整篇退化为单块。
 */
function hasTopLevelRefLinkDef(lines: string[]): boolean {
  let inFence = false;
  let fenceChar = '';
  let fenceLength = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (inFence) {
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

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0];
      const rest = line.slice(fenceMatch[0].length);
      if (char === '~' || !rest.includes('`')) {
        inFence = true;
        fenceChar = char;
        fenceLength = marker.length;
        continue;
      }
    }

    if (REF_LINK_DEF_LINE_RE.test(line)) {
      return true;
    }
  }

  return false;
}

/**
 * 将完整 Markdown 安全切分为顶层独立块，以便历史稳定块被 React.memo 精准缓存。
 * 规则：
 * 1. 严禁在未闭合的围栏代码块（``` / ~~~）中间切断；
 * 2. 严禁在未闭合的多行块级数学公式（$$ ... $$）中间切断；
 * 3. 表格块与连续列表缩进续行保持完整不拆碎；
 * 4. 仅在非代码块行包含引用式链接定义（[ref]: url）时退回整体单块以防跨块丢引用。
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    return [];
  }

  const lines = normalized.split('\n');

  // 仅在非围栏代码块行存在引用式链接定义时退回单块
  if (hasTopLevelRefLinkDef(lines)) {
    return [normalized];
  }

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
// 同源受鉴权媒体地址解析（供 Markdown 内嵌图片自动转交 AuthImage）
// =============================================================================

const LOCAL_MEDIA_URL_RE = /^\/api\/v1\/media\/([^/?#]+)$/;

function parseLocalAuthMedia(
  rawSrc?: string,
): { mediaId?: string; localSrc: string } | null {
  if (!rawSrc) {
    return null;
  }
  const trimmed = rawSrc.trim();
  if (!trimmed) {
    return null;
  }

  let pathname = trimmed;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    if (typeof window === 'undefined') {
      return null;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.origin !== window.location.origin) {
        return null;
      }
      pathname = parsed.pathname;
    } catch {
      return null;
    }
  }

  if (!pathname.startsWith('/api/v1/media/')) {
    return null;
  }

  const match = LOCAL_MEDIA_URL_RE.exec(pathname);
  if (match && match[1]) {
    try {
      return {
        mediaId: decodeURIComponent(match[1]),
        localSrc: pathname,
      };
    } catch {
      return {
        mediaId: match[1],
        localSrc: pathname,
      };
    }
  }

  return { localSrc: pathname };
}

// =============================================================================
// 代码块组件（Shiki 双主题节流高亮 + 保留上一帧防闪烁 + 局域网兼容复制）
// =============================================================================

interface ShikiCodeBlockProps {
  code: string;
  language: string;
  isStreaming?: boolean;
}

interface HighlightFrameState {
  theme: ResolvedTheme;
  lang: string;
  key: string;
  code: string;
  html: string;
}

const ShikiCodeBlock = memo(function ShikiCodeBlock({
  code,
  language,
  isStreaming = false,
}: ShikiCodeBlockProps) {
  const resolvedTheme = useUIStore((s) => s.resolvedTheme);
  const normalizedLang = useMemo(() => normalizeLanguage(language), [language]);
  const displayLang = language.trim() || 'text';

  const shikiTheme = SHIKI_THEMES[resolvedTheme];
  const cacheKey = `${shikiTheme}:${normalizedLang}:${code}`;

  const [highlightState, setHighlightState] =
    useState<HighlightFrameState | null>(() => {
      const cached = highlightHtmlCache.get(cacheKey);
      return cached !== undefined
        ? {
            theme: resolvedTheme,
            lang: normalizedLang,
            key: cacheKey,
            code,
            html: cached,
          }
        : null;
    });
  const [copied, setCopied] = useState(false);

  const lastHighlightRunRef = useRef<number>(0);
  const throttleTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (throttleTimerRef.current !== null) {
      window.clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }

    const cached = highlightHtmlCache.get(cacheKey);
    if (cached !== undefined) {
      setHighlightState({
        theme: resolvedTheme,
        lang: normalizedLang,
        key: cacheKey,
        code,
        html: cached,
      });
      lastHighlightRunRef.current = Date.now();
      return;
    }

    if (normalizedLang === 'text') {
      setHighlightState(null);
      return;
    }

    let cancelled = false;
    const runHighlight = () => {
      lastHighlightRunRef.current = Date.now();
      void highlightCodeWithShiki(
        code,
        normalizedLang,
        resolvedTheme,
        isStreaming,
      ).then((html) => {
        if (!cancelled && html) {
          setHighlightState({
            theme: resolvedTheme,
            lang: normalizedLang,
            key: cacheKey,
            code,
            html,
          });
        }
      });
    };

    if (!isStreaming) {
      // 非流式态或流式刚结束时立即无延迟完成最终高亮并写入缓存
      runHighlight();
    } else {
      // 流式活跃代码块采用 150ms 节流高亮，避免 60fps 持续阻塞主线程
      const elapsed = Date.now() - lastHighlightRunRef.current;
      const delay =
        elapsed >= STREAM_HIGHLIGHT_THROTTLE_MS
          ? 0
          : STREAM_HIGHLIGHT_THROTTLE_MS - elapsed;
      if (delay === 0) {
        runHighlight();
      } else {
        throttleTimerRef.current = window.setTimeout(() => {
          throttleTimerRef.current = null;
          runHighlight();
        }, delay);
      }
    }

    return () => {
      cancelled = true;
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
    };
  }, [cacheKey, code, isStreaming, normalizedLang, resolvedTheme]);

  // 重算期间只要主题/语言一致且当前代码是上一帧的流式延续，即保留上一帧 highlightedHtml 彻底消除闪烁
  const highlightedHtml =
    highlightState &&
    highlightState.theme === resolvedTheme &&
    highlightState.lang === normalizedLang &&
    (highlightState.key === cacheKey || code.startsWith(highlightState.code))
      ? highlightState.html
      : null;

  const handleCopy = useCallback(async () => {
    const ok = await copyToClipboard(code);
    if (ok) {
      setCopied(true);
      toast.success('已复制代码内容');
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      toast.error('复制失败，请检查浏览器剪贴板权限或手动复制');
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

function createMarkdownComponents(isStreamingChunk: boolean): Components {
  return {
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
            isStreaming={isStreamingChunk}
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
      const localAuthMedia = parseLocalAuthMedia(src);
      if (localAuthMedia) {
        // 同源受鉴权保护的 /api/v1/media/ 图片自动转交 AuthImage 加载，防止 401 裂图并居中展示
        return (
          <AuthImage
            mediaId={localAuthMedia.mediaId}
            src={localAuthMedia.mediaId ? undefined : localAuthMedia.localSrc}
            alt={alt ?? '插图'}
            zoomable
            className="mx-auto my-2.5 block w-fit max-w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]"
            imgClassName="mx-auto block max-h-[420px] w-auto max-w-full object-contain"
          />
        );
      }

      return (
        <img
          src={src}
          alt={alt ?? '插图'}
          loading="lazy"
          className="mx-auto my-2.5 block max-h-[420px] max-w-full rounded-xl border border-[var(--border-subtle)] object-contain"
          {...props}
        />
      );
    },
  };
}

// 静态与流式两套稳定引用的组件映射表，保证 ReactMarkdown 无需在每次渲染时重建子树
const STATIC_MARKDOWN_COMPONENTS = createMarkdownComponents(false);
const STREAMING_MARKDOWN_COMPONENTS = createMarkdownComponents(true);

interface MarkdownChunkProps {
  chunk: string;
  isStreaming: boolean;
}

const MarkdownChunk = memo(function MarkdownChunk({
  chunk,
  isStreaming,
}: MarkdownChunkProps) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={
        isStreaming ? STREAMING_MARKDOWN_COMPONENTS : STATIC_MARKDOWN_COMPONENTS
      }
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
 * - 活跃流式代码块采用 150ms 节流高亮并保留上一帧 HTML 杜绝闪烁；
 * - 集成 GFM 表格（横滑防撑破）、KaTeX 数学公式、同源受鉴权图片转交 AuthImage 与局域网兼容复制。
 */
export const MarkdownBlock = memo(function MarkdownBlock({
  content,
  isStreaming = false,
  className,
}: MarkdownBlockProps) {
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content]);

  if (blocks.length === 0) {
    return null;
  }

  const lastIndex = blocks.length - 1;

  return (
    <div className={cn('traveler-prose min-w-0', className)}>
      {blocks.map((chunk, index) => (
        <div key={`block-${index}`} className="min-w-0">
          <MarkdownChunk
            chunk={chunk}
            isStreaming={isStreaming && index === lastIndex}
          />
        </div>
      ))}
    </div>
  );
});
