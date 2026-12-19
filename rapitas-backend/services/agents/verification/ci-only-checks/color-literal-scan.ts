/**
 * ci-only-checks/color-literal-scan
 *
 * Finds colors written directly in style sheets, scripts and markup (task 2064).
 * Each file is read as a whole and everything that is not a declaration value,
 * a string or an attribute value is blanked, so line numbers stay. Pure: not
 * responsible for reading files or for choosing which lines count.
 */

/** A color written directly. */
export interface ColorLiteral {
  line: number;
  /** Last line, set only when the literal spans several. */
  endLine?: number;
  value: string;
}

const CSS_EXT = /\.(css|scss|sass|less)$/i;
const JS_EXT = /\.[cm]?[jt]sx?$/i;
const MARKUP_EXT = /\.(html?|vue|svelte|astro)$/i;
const SKIPPED_DIR = /(^|\/)(docs|__tests__|tests|e2e)\//i;
const TEST_FILE = /\.(test|spec)\.[^/]*$/i;

const HEX =
  /(?<![&A-Za-z0-9])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})(?![0-9A-Za-z_-])/gi;
// NOTE: A number must follow, so `hsl(var(--x))` is a variable reference, not a literal.
// The arguments may span lines; `;`, braces and the end of a string stop them.
const FUNC = /(?<![A-Za-z0-9_-])(?:rgba?|hsla?)\(\s*[+-]?\.?\d[^);{}]*\)?/gi;
// Tailwind writes a space as `_` inside an arbitrary value or property.
// A bracket ending in `]:` is a variant (a selector), so it is left alone.
const ARBITRARY_VALUE =
  /(?:(?<=[A-Za-z0-9]-)\[|(?<=^|[\s"'`:!])\[(?=-{0,2}[a-z][\w-]*:))(?:\$\{[^{}\n]*\}|\[[^\s[\]`]*\]|\$(?!\{)|[^\s[\]`$])*\](?!(?:\/[\w-]+)?:)/g;
// Tailwind keeps underscores inside `url(…)`, and `\_` is a literal underscore.
const SEPARATOR = /url\([^)]*\)|(?<!\\)_/g;
const REFERENCE_ATTRS = 'href|xlink:href|src|action|id|for|data-target|aria-controls';
// The same text is also an assignment (`const src='…'`), so it counts only when
// an open tag, holding nothing but attributes, precedes it (checked below).
const REFERENCE_BEFORE = new RegExp(`(?<![\\w$.-])(?:${REFERENCE_ATTRS})\\s*=\\s*(?:\\{\\s*)?$`);
const OPEN_TAG = /<[A-Za-z][\w.:-]*(?:\s+[A-Za-z_:@][\w.:-]*(?:\s*=\s*"")?|\s+"")*\s+$/;
const REFERENCE_NAME = new RegExp(`^(?:v-bind:|:)?(?:${REFERENCE_ATTRS})$`, 'i');
// A quote after a word is an apostrophe in JSX text, except after these keywords.
const BEFORE_STRING = /(?:^|[^\w$])(?:return|case|typeof|in|of|from|import|else|yield|throw)$/;

/** Same length as `text`, so match positions stay valid for it. */
function spaceArbitraryValues(source: string, text: string): string {
  const out = text.split('');
  for (const m of source.matchAll(ARBITRARY_VALUE))
    for (const s of m[0].matchAll(SEPARATOR)) if (s[0] === '_') out[m.index + s.index] = ' ';
  return out.join('');
}

/** Output buffer: blank except for the ranges the lexers keep. */
type Mask = string[];

const blank = (source: string): Mask => source.split('').map((c) => (c === '\n' ? '\n' : ' '));

function keep(mask: Mask, source: string, from: number, to: number): void {
  for (let i = from; i < to; i++) mask[i] = source[i]!;
}

/** Index after `close`, or `end` when it never comes. */
function after(source: string, close: string, from: number, end: number): number {
  const at = source.indexOf(close, from);
  return at < 0 || at >= end ? end : at + close.length;
}

/** Index of the quote closing the one at `open` on the same line, or -1. */
function closingQuote(source: string, open: number, end: number): number {
  for (let i = open + 1; i < end && source[i] !== '\n'; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === source[open]) return i;
  }
  return -1;
}

/** Keep the values of declarations; selectors and at-rule preludes are dropped. */
function lexCss(source: string, mask: Mask, start: number, end: number, ext: string): void {
  const lineComments = ext !== 'css';
  const indented = ext === 'sass';
  let from = start;
  let depth = 0;
  let comments: [number, number][] = [];
  const flush = (to: number, isSelector: boolean) => {
    const statement = source
      .slice(from, to)
      .replace(/\/\*[\s\S]*?\*\//g, (c) => ' '.repeat(c.length));
    const property = (
      indented ? /^\s*[-\w$@]+:(?=\s)/ : /^(?:\s|\/\/[^\n]*\n)*[-\w$@#{}]+\s*:/
    ).exec(statement);
    if (!isSelector && property) {
      keep(mask, source, from + property[0].length, to);
      for (const [a, b] of comments)
        for (let i = a; i < b; i++) if (mask[i] !== '\n') mask[i] = ' ';
    }
    from = to + 1;
    comments = [];
  };
  for (let i = start; i < end; i++) {
    const c = source[i]!;
    if (c === '/' && source[i + 1] === '*') {
      const to = after(source, '*/', i + 2, end);
      comments.push([i, to]);
      i = to - 1;
    } else if (lineComments && c === '/' && source[i + 1] === '/' && source[i - 1] !== ':') {
      const at = source.indexOf('\n', i);
      const to = at < 0 || at > end ? end : at;
      comments.push([i, to]);
      i = to - 1;
    } else if (c === '"' || c === "'") {
      const close = closingQuote(source, i, end);
      if (close >= 0) i = close;
    } else if (c === '#' && source[i + 1] === '{') {
      i = after(source, '}', i + 2, end) - 1;
    } else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (c === '{' || c === ';' || c === '}' || (indented && c === '\n'))) {
      flush(i, c === '{');
    }
  }
  flush(end, false);
}

/** Whether the string about to open is the value of a reference attribute. */
function isReferenceValue(before: string): boolean {
  const attribute = REFERENCE_BEFORE.exec(before);
  if (!attribute) return false;
  // Reduce earlier attribute values to `""`: they may hold `>`, `;` or spaces.
  let head = before
    .slice(0, attribute.index)
    .replace(/=\s*(?:"[^"\n]*"|'[^'\n]*')/g, '=""')
    .replace(/\/\*[\s\S]*?\*\/|(?<![:"'])\/\/[^\n]*/g, ' ');
  for (let previous = ''; previous !== head; ) {
    previous = head;
    head = head.replace(/\{[^{}]*\}/g, '""');
  }
  return OPEN_TAG.test(head);
}

/** End a kept range with `;`, so a color function cannot continue into the next one. */
function seal(mask: Mask, at: number): void {
  if (at < mask.length) mask[at] = ';';
}

/** Keep the contents of strings and templates, except reference attribute values. */
function lexJs(source: string, mask: Mask, start: number, end: number): void {
  // One entry per open `${`: the brace depth inside it and whether its template is kept.
  const open: { depth: number; kept: boolean }[] = [];
  const isReference = (at: number) => isReferenceValue(source.slice(Math.max(start, at - 400), at));
  const template = (i: number, kept: boolean): number => {
    for (; i < end; i++) {
      if (source[i] === '`') {
        seal(mask, i);
        return i;
      }
      if (source[i] === '$' && source[i + 1] === '{') {
        open.push({ depth: 0, kept });
        return i + 1;
      }
      const length = source[i] === '\\' ? 2 : 1;
      if (kept) keep(mask, source, i, Math.min(end, i + length));
      i += length - 1;
    }
    return end;
  };
  for (let i = start; i < end; i++) {
    const c = source[i]!;
    const inner = open[open.length - 1];
    if (c === '/' && source[i + 1] === '*') {
      i = after(source, '*/', i + 2, end) - 1;
    } else if (c === '/' && source[i + 1] === '/' && source[i - 1] !== ':') {
      i = after(source, '\n', i, end) - 1;
    } else if (c === '"' || c === "'") {
      const word = source.slice(Math.max(start, i - 8), i);
      if (/[\w$]$/.test(word) && !BEFORE_STRING.test(word)) continue;
      const close = closingQuote(source, i, end);
      if (close < 0) continue;
      if (!isReference(i)) keep(mask, source, i + 1, close);
      seal(mask, close);
      i = close;
    } else if (c === '`') {
      i = template(i + 1, !isReference(i));
    } else if (inner && c === '{') inner.depth++;
    else if (inner && c === '}') {
      if (inner.depth > 0) inner.depth--;
      else {
        open.pop();
        i = template(i + 1, inner.kept);
      }
    }
  }
}

/** Read one tag from `<`, keeping quoted attribute values. Returns the index after `>`. */
function lexTag(source: string, mask: Mask, start: number): number {
  let name = '';
  for (let i = start + 1; i < source.length; i++) {
    const c = source[i]!;
    if (c === '>') return i + 1;
    if (c === '"' || c === "'") {
      const close = source.indexOf(c, i + 1);
      if (close < 0) return source.length;
      if (!REFERENCE_NAME.test(name)) keep(mask, source, i + 1, close);
      seal(mask, close);
      i = close;
      name = '';
    } else if (/[^\s=/{}]/.test(c)) {
      name = /[\s/{}]/.test(source[i - 1]!) ? c : name + c;
    }
  }
  return source.length;
}

/** `<style>` is CSS, `<script>` and Astro frontmatter are JS, other tags give attributes. */
function lexMarkup(source: string, mask: Mask, ext: string): void {
  const lower = source.toLowerCase();
  let i = 0;
  if (ext === 'astro' && source.startsWith('---')) {
    const close = source.indexOf('\n---', 3);
    i = close < 0 ? source.length : close;
    lexJs(source, mask, 3, i);
  }
  for (; i < source.length; i++) {
    if (source[i] !== '<') continue;
    if (lower.startsWith('<!--', i)) {
      i = after(source, '-->', i + 4, source.length) - 1;
      continue;
    }
    if (!/[a-z]/.test(lower[i + 1] ?? '')) continue;
    const block = ['style', 'script'].find((tag) => lower.startsWith(`<${tag}`, i));
    const body = lexTag(source, mask, i);
    if (block) {
      const at = lower.indexOf(`</${block}`, body);
      const end = at < 0 ? source.length : at;
      if (block === 'style') lexCss(source, mask, body, end, 'scss');
      else lexJs(source, mask, body, end);
      i = end - 1;
    } else i = body - 1;
  }
}

/**
 * Whether a path is a file kind the search reads.
 *
 * @param path - Repo-relative path / リポジトリ相対パス
 * @returns False for documents, tests and other file kinds / 対象外は false
 */
export function isColorScanTarget(path: string): boolean {
  if (SKIPPED_DIR.test(path) || TEST_FILE.test(path)) return false;
  return [CSS_EXT, JS_EXT, MARKUP_EXT].some((ext) => ext.test(path));
}

/**
 * Find the colors written directly in a file.
 *
 * @param path - Repo-relative path, which decides how the file is read / リポジトリ相対パス
 * @param content - Whole file content / ファイル全体
 * @returns Literals in order of appearance; none for skipped or other files / 出現順の直書き
 */
export function findColorLiterals(path: string, content: string): ColorLiteral[] {
  const css = CSS_EXT.exec(path)?.[1]?.toLowerCase();
  const markup = MARKUP_EXT.exec(path)?.[1]?.toLowerCase();
  if (!isColorScanTarget(path)) return [];
  const source = content.replace(/\r\n/g, '\n');
  const mask = blank(source);
  if (css) lexCss(source, mask, 0, source.length, css);
  else if (markup) lexMarkup(source, mask, markup);
  else lexJs(source, mask, 0, source.length);
  const urls = css ? /url\([^)\n]*\)/gi : /url\(\s*["']?#[^)\n]*\)/gi;
  const text = mask.join('').replace(urls, (u) => ' '.repeat(u.length));
  // Matching reads `spaced`; the reported value is still cut from what was written.
  const spaced = css ? text : spaceArbitraryValues(source, text);
  let line = 1;
  let counted = 0;
  return [...spaced.matchAll(HEX), ...spaced.matchAll(FUNC)]
    .sort((a, b) => a.index - b.index)
    .map((m) => {
      line += text.slice(counted, m.index).split('\n').length - 1;
      counted = m.index;
      const written = text.slice(m.index, m.index + m[0].length);
      const value = written.replace(/\s+/g, ' ').trim();
      const spanned = m[0].trimEnd().split('\n').length - 1;
      return spanned > 0 ? { line, endLine: line + spanned, value } : { line, value };
    });
}
