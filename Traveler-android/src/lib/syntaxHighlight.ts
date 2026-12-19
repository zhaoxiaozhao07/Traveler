/**
 * 轻量级纯 TypeScript 语法高亮分词器（零原生与外部依赖，毫秒级运行于 Hermes）。
 * 支持常见编程语言（TS/JS/Python/JSON/YAML/Go/Bash/SQL/HTML/CSS/Diff/Rust/C/Java 等），
 * 提供明亮模式与深色模式两套高对比度语义高亮色板。
 */

export type SyntaxTokenKind =
  | 'plain'
  | 'keyword'
  | 'type'
  | 'string'
  | 'number'
  | 'comment'
  | 'function'
  | 'property'
  | 'operator'
  | 'punctuation'
  | 'diffAdd'
  | 'diffDel'
  | 'diffHunk';

export interface SyntaxToken {
  kind: SyntaxTokenKind;
  text: string;
}

export interface SyntaxPalette {
  plain: string;
  keyword: string;
  type: string;
  string: string;
  number: string;
  comment: string;
  function: string;
  property: string;
  operator: string;
  punctuation: string;
  diffAdd: string;
  diffDel: string;
  diffHunk: string;
}

const LIGHT_SYNTAX_PALETTE: SyntaxPalette = {
  plain: '#18181B',
  keyword: '#7C3AED',
  type: '#0369A1',
  string: '#15803D',
  number: '#C2410C',
  comment: '#71717A',
  function: '#2563EB',
  property: '#0F766E',
  operator: '#B45309',
  punctuation: '#52525B',
  diffAdd: '#15803D',
  diffDel: '#B91C1C',
  diffHunk: '#2563EB',
};

const DARK_SYNTAX_PALETTE: SyntaxPalette = {
  plain: '#F4F4F5',
  keyword: '#C084FC',
  type: '#38BDF8',
  string: '#4ADE80',
  number: '#FB923C',
  comment: '#71717A',
  function: '#60A5FA',
  property: '#2DD4BF',
  operator: '#FBBF24',
  punctuation: '#A1A1AA',
  diffAdd: '#4ADE80',
  diffDel: '#F87171',
  diffHunk: '#60A5FA',
};

export function getSyntaxPalette(isDark: boolean): SyntaxPalette {
  return isDark ? DARK_SYNTAX_PALETTE : LIGHT_SYNTAX_PALETTE;
}

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends',
  'false', 'finally', 'for', 'from', 'function', 'if', 'implements', 'import',
  'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'package',
  'private', 'protected', 'public', 'readonly', 'return', 'static', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined',
  'var', 'void', 'while', 'with', 'yield', 'as', 'satisfies',
]);

const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
  'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
  'match', 'case',
]);

const GO_KEYWORDS = new Set([
  'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else',
  'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface',
  'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type',
  'var', 'true', 'false', 'nil', 'iota',
]);

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET',
  'DELETE', 'CREATE', 'TABLE', 'INDEX', 'DROP', 'ALTER', 'JOIN', 'LEFT',
  'RIGHT', 'INNER', 'OUTER', 'ON', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS',
  'IN', 'LIKE', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'ASC',
  'DESC', 'DISTINCT', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'DEFAULT',
  'BEGIN', 'COMMIT', 'ROLLBACK', 'PRAGMA', 'WITH', 'UNION', 'ALL', 'CASE',
  'WHEN', 'THEN', 'ELSE', 'END',
]);

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while',
  'case', 'esac', 'function', 'return', 'local', 'export', 'unset', 'exit',
  'echo', 'cd', 'pwd', 'ls', 'cat', 'grep', 'sed', 'awk', 'curl', 'git',
  'npm', 'npx', 'uv', 'docker', 'go', 'python', 'pip', 'adb', 'true', 'false',
]);

const C_LIKE_KEYWORDS = new Set([
  'auto', 'bool', 'break', 'case', 'catch', 'char', 'class', 'const',
  'continue', 'default', 'do', 'double', 'else', 'enum', 'extern', 'false',
  'final', 'float', 'fn', 'for', 'fun', 'if', 'impl', 'import', 'in', 'int',
  'interface', 'let', 'long', 'match', 'mod', 'mut', 'namespace', 'new',
  'null', 'override', 'package', 'private', 'protected', 'pub', 'public',
  'return', 'self', 'short', 'signed', 'sizeof', 'static', 'struct', 'super',
  'switch', 'template', 'this', 'throw', 'trait', 'true', 'try', 'typedef',
  'typename', 'unsigned', 'use', 'using', 'val', 'var', 'virtual', 'void',
  'volatile', 'where', 'while',
]);

function normalizeLang(lang: string): string {
  const lower = (lang || '').trim().toLowerCase();
  if (lower === 'ts' || lower === 'tsx' || lower === 'typescript') return 'ts';
  if (lower === 'js' || lower === 'jsx' || lower === 'javascript' || lower === 'mjs' || lower === 'cjs') return 'js';
  if (lower === 'py' || lower === 'python' || lower === 'python3') return 'py';
  if (lower === 'json' || lower === 'jsonc' || lower === 'json5') return 'json';
  if (lower === 'yaml' || lower === 'yml') return 'yaml';
  if (lower === 'go' || lower === 'golang') return 'go';
  if (lower === 'sh' || lower === 'bash' || lower === 'zsh' || lower === 'shell' || lower === 'pwsh' || lower === 'powershell') return 'sh';
  if (lower === 'sql' || lower === 'sqlite' || lower === 'postgres' || lower === 'mysql') return 'sql';
  if (lower === 'diff' || lower === 'patch') return 'diff';
  if (lower === 'html' || lower === 'xml' || lower === 'svg') return 'xml';
  if (lower === 'css' || lower === 'scss' || lower === 'less') return 'css';
  if (lower === 'rust' || lower === 'rs' || lower === 'c' || lower === 'cpp' || lower === 'c++' || lower === 'java' || lower === 'kt' || lower === 'kotlin' || lower === 'swift') return 'clike';
  return lower || 'text';
}

function getKeywordSet(normLang: string): Set<string> | null {
  switch (normLang) {
    case 'ts':
    case 'js':
      return JS_KEYWORDS;
    case 'py':
      return PY_KEYWORDS;
    case 'go':
      return GO_KEYWORDS;
    case 'sql':
      return SQL_KEYWORDS;
    case 'sh':
      return SHELL_KEYWORDS;
    case 'clike':
      return C_LIKE_KEYWORDS;
    default:
      return null;
  }
}

function tokenizeDiff(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const suffix = i < lines.length - 1 ? '\n' : '';
    let kind: SyntaxTokenKind = 'plain';
    if (line.startsWith('@@') || line.startsWith('diff ') || line.startsWith('index ')) {
      kind = 'diffHunk';
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      kind = 'diffAdd';
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      kind = 'diffDel';
    } else if (line.startsWith('+++') || line.startsWith('---')) {
      kind = 'keyword';
    }
    tokens.push({ kind, text: line + suffix });
  }
  return tokens;
}

function tokenizeYaml(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const nl = i < lines.length - 1 ? '\n' : '';
    const commentOnly = /^\s*#.*$/.exec(line);
    if (commentOnly) {
      tokens.push({ kind: 'comment', text: line + nl });
      continue;
    }
    const kv = /^(\s*(?:-\s+)?)([\w.-]+)(\s*:\s*)(.*)$/.exec(line);
    if (kv) {
      if (kv[1]) tokens.push({ kind: 'punctuation', text: kv[1] });
      tokens.push({ kind: 'property', text: kv[2] });
      tokens.push({ kind: 'punctuation', text: kv[3] });
      const val = kv[4];
      if (val) {
        const trimmedVal = val.trim();
        if (trimmedVal.startsWith('#')) {
          tokens.push({ kind: 'comment', text: val + nl });
        } else if (/^(true|false|null|~)$/i.test(trimmedVal)) {
          tokens.push({ kind: 'keyword', text: val + nl });
        } else if (/^-?\d+(?:\.\d+)?$/.test(trimmedVal)) {
          tokens.push({ kind: 'number', text: val + nl });
        } else if (/^["'].*["']$/.test(trimmedVal)) {
          tokens.push({ kind: 'string', text: val + nl });
        } else {
          tokens.push({ kind: 'plain', text: val + nl });
        }
      } else if (nl) {
        tokens.push({ kind: 'plain', text: nl });
      }
      continue;
    }
    tokens.push({ kind: 'plain', text: line + nl });
  }
  return tokens;
}

function tokenizeJson(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const re =
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\],:]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(code)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'plain', text: code.slice(lastIndex, match.index) });
    }
    if (match[1] !== undefined) {
      if (match[2]) {
        tokens.push({ kind: 'property', text: match[1] });
        tokens.push({ kind: 'punctuation', text: match[2] });
      } else {
        tokens.push({ kind: 'string', text: match[1] });
      }
    } else if (match[3] !== undefined) {
      tokens.push({ kind: 'keyword', text: match[3] });
    } else if (/^[{}\[\],:]$/.test(match[0])) {
      tokens.push({ kind: 'punctuation', text: match[0] });
    } else {
      tokens.push({ kind: 'number', text: match[0] });
    }
    lastIndex = re.lastIndex;
  }
  if (lastIndex < code.length) {
    tokens.push({ kind: 'plain', text: code.slice(lastIndex) });
  }
  return tokens;
}

function tokenizeXml(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const re = /(<!--[\s\S]*?-->)|(<\/?[A-Za-z_][\w:.-]*)|(\/?>)|([A-Za-z_:][\w:.-]*)(?==)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(code)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'plain', text: code.slice(lastIndex, match.index) });
    }
    if (match[1]) {
      tokens.push({ kind: 'comment', text: match[1] });
    } else if (match[2]) {
      tokens.push({ kind: 'keyword', text: match[2] });
    } else if (match[3]) {
      tokens.push({ kind: 'punctuation', text: match[3] });
    } else if (match[4]) {
      tokens.push({ kind: 'property', text: match[4] });
    } else if (match[5]) {
      tokens.push({ kind: 'string', text: match[5] });
    }
    lastIndex = re.lastIndex;
  }
  if (lastIndex < code.length) {
    tokens.push({ kind: 'plain', text: code.slice(lastIndex) });
  }
  return tokens;
}

/**
 * 将代码文本解析为带语义类别的 Token 列表（带超大代码长度保护，避免极端大块拖慢主线程）。
 */
export function highlightCode(code: string, language = ''): SyntaxToken[] {
  if (!code) {
    return [];
  }
  // 超过 24,000 字符的超长代码块回退为纯文本，保障移动端滚动 60fps
  if (code.length > 24_000) {
    return [{ kind: 'plain', text: code }];
  }

  const normLang = normalizeLang(language);
  if (normLang === 'diff') {
    return tokenizeDiff(code);
  }
  if (normLang === 'yaml') {
    return tokenizeYaml(code);
  }
  if (normLang === 'json') {
    return tokenizeJson(code);
  }
  if (normLang === 'xml') {
    return tokenizeXml(code);
  }

  const keywords = getKeywordSet(normLang);
  const supportsHashComment = normLang === 'py' || normLang === 'sh' || normLang === 'text';
  const supportsSlashComment = normLang !== 'py' && normLang !== 'sh';
  const supportsSqlComment = normLang === 'sql';

  const tokens: SyntaxToken[] = [];
  const push = (kind: SyntaxTokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i];
    const next = i + 1 < len ? code[i + 1] : '';

    // 1. 注释
    if (supportsSlashComment && ch === '/' && next === '/') {
      const nl = code.indexOf('\n', i);
      const end = nl === -1 ? len : nl;
      push('comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (supportsSlashComment && ch === '/' && next === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? len : close + 2;
      push('comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (supportsHashComment && ch === '#') {
      const nl = code.indexOf('\n', i);
      const end = nl === -1 ? len : nl;
      push('comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (supportsSqlComment && ch === '-' && next === '-') {
      const nl = code.indexOf('\n', i);
      const end = nl === -1 ? len : nl;
      push('comment', code.slice(i, end));
      i = end;
      continue;
    }

    // 2. 字符串字面量（含三引号/模板字符串/单双引号）
    if (ch === '"' || ch === "'" || ch === '`') {
      const isTriple =
        normLang === 'py' &&
        (ch === '"' || ch === "'") &&
        code.slice(i, i + 3) === ch.repeat(3);
      if (isTriple) {
        const close = code.indexOf(ch.repeat(3), i + 3);
        const end = close === -1 ? len : close + 3;
        push('string', code.slice(i, end));
        i = end;
        continue;
      }
      let j = i + 1;
      while (j < len) {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === ch) {
          j += 1;
          break;
        }
        if (ch !== '`' && code[j] === '\n') {
          break;
        }
        j += 1;
      }
      push('string', code.slice(i, j));
      i = j;
      continue;
    }

    // 3. 数字（十六进制 / 二进制 / 浮点 / 科学计数法）
    if (
      (ch >= '0' && ch <= '9') ||
      (ch === '.' && next >= '0' && next <= '9')
    ) {
      const numMatch = /^(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/.exec(
        code.slice(i),
      );
      if (numMatch) {
        push('number', numMatch[0]);
        i += numMatch[0].length;
        continue;
      }
    }

    // 4. 标识符 / 关键字 / 类型 / 函数名
    if (/[A-Za-z_$@]/.test(ch)) {
      const idMatch = /^[A-Za-z_$@][A-Za-z0-9_$-]*/.exec(code.slice(i));
      if (idMatch) {
        const word = idMatch[0];
        const afterWord = code.slice(i + word.length);
        const isCall = /^\s*\(/.test(afterWord);
        if (word.startsWith('@')) {
          push('type', word);
        } else if (
          keywords &&
          (keywords.has(word) ||
            (normLang === 'sql' && keywords.has(word.toUpperCase())))
        ) {
          push('keyword', word);
        } else if (isCall) {
          push('function', word);
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
          push('type', word);
        } else {
          push('plain', word);
        }
        i += word.length;
        continue;
      }
    }

    // 5. 运算符与标点
    if ('+-*/%=!<>&|^~?:'.includes(ch)) {
      push('operator', ch);
      i += 1;
      continue;
    }
    if ('()[]{},;.'.includes(ch)) {
      push('punctuation', ch);
      i += 1;
      continue;
    }

    push('plain', ch);
    i += 1;
  }

  return tokens;
}
