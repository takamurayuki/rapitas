/**
 * page-text-extractor
 *
 * Turns an HTML document into its title, description and main text.
 * A single forward scan: a regex over the whole page goes quadratic on many
 * unclosed tags, and the page is chosen by whoever wrote the link.
 * Not responsible for fetching, size limits or character sets.
 */

/** Below this many characters a page counts as only partly readable. */
export const MIN_BODY_CHARS = 300;

/** A short body carrying a "needs JavaScript" notice is the notice, not the page. */
const JS_NOTICE_MAX_CHARS = 1000;
const JS_NOTICE =
  /javascript is not available|(?:enable|requires?|turn on) javascript|javascript (?:is )?(?:disabled|required)|javascript\s*を\s*(?:有効|オン)/i;

/** Elements whose content is not text at all; their end tag is searched directly. */
const RAW_ELEMENTS = new Set(['script', 'style']);
const SKIPPED_ELEMENTS = new Set([
  'noscript',
  'template',
  'svg',
  'iframe',
  'nav',
  'header',
  'footer',
  'aside',
  'form',
]);
const MAIN_ELEMENTS = new Set(['article', 'main']);
const BLOCK_ELEMENTS = new Set(
  'p div br li ul ol h1 h2 h3 h4 h5 h6 tr table section article main pre blockquote'.split(' '),
);

/** What was read out of a document. */
export interface ExtractedPage {
  title: string | null;
  description: string | null;
  body: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== '#') return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    const hex = name[1] === 'x' || name[1] === 'X';
    const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function tidy(text: string): string {
  return decodeEntities(text)
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\v ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** Index of the `>` closing the tag that starts at `from`, honouring quotes. */
function findTagEnd(html: string, from: number): number {
  let quote = '';
  for (let i = from; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if ((ch === '"' || ch === "'") && html[i - 1] === '=') quote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

/** Where the end tag of `name` starts, or the end of the document. */
function findClose(html: string, name: string, from: number): number {
  const close = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
  close.lastIndex = from;
  return close.exec(html)?.index ?? html.length;
}

function attributesOf(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const pattern = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  for (const m of tag.matchAll(pattern)) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return out;
}

/**
 * Read the title, description and main text out of a document.
 *
 * @param html - The decoded document / 復号済みの HTML
 * @returns The page's text; an unclosed skipped element drops the rest / 抽出結果
 */
export function extractPageText(html: string): ExtractedPage {
  const all: string[] = [];
  const main: string[] = [];
  const skipped: string[] = [];
  const meta: Record<string, string> = {};
  let title = '';
  let mainDepth = 0;
  let pos = 0;

  const push = (text: string) => {
    if (skipped.length > 0) return;
    all.push(text);
    if (mainDepth > 0) main.push(text);
  };
  const tagName = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/y;

  while (pos < html.length) {
    const open = html.indexOf('<', pos);
    if (open === -1) {
      push(html.slice(pos));
      break;
    }
    push(html.slice(pos, open));
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      pos = end === -1 ? html.length : end + 3;
      continue;
    }
    tagName.lastIndex = open;
    const match = tagName.exec(html);
    if (!match && html[open + 1] !== '!' && html[open + 1] !== '?') {
      push('<');
      pos = open + 1;
      continue;
    }
    const end = findTagEnd(html, open + 1);
    if (end === -1) break;
    pos = end + 1;
    if (!match) continue;

    const closing = match[1] === '/';
    const name = match[2].toLowerCase();
    if (BLOCK_ELEMENTS.has(name)) push('\n');
    if (closing) {
      const at = skipped.lastIndexOf(name);
      if (at !== -1) skipped.length = at;
      else if (MAIN_ELEMENTS.has(name) && mainDepth > 0) mainDepth -= 1;
    } else if (RAW_ELEMENTS.has(name)) {
      pos = findClose(html, name, pos);
    } else if (name === 'title') {
      const stop = findClose(html, name, pos);
      if (!title && skipped.length === 0) title = html.slice(pos, stop);
      pos = stop;
    } else if (SKIPPED_ELEMENTS.has(name)) {
      if (!(name === 'svg' && html[end - 1] === '/')) skipped.push(name);
    } else if (MAIN_ELEMENTS.has(name)) {
      mainDepth += 1;
    } else if (name === 'meta' && skipped.length === 0) {
      const attrs = attributesOf(html.slice(open + 5, end));
      const key = (attrs.property || attrs.name || '').toLowerCase();
      if (key && attrs.content) meta[key] ??= attrs.content;
    }
  }

  const mainText = tidy(main.join(''));
  let body = mainText.length >= MIN_BODY_CHARS ? mainText : tidy(all.join(''));
  if (body.length < JS_NOTICE_MAX_CHARS && JS_NOTICE.test(body)) body = '';
  const oneLine = (value: string | undefined) => tidy(value ?? '').replace(/\n/g, ' ') || null;

  return {
    title: oneLine(meta['og:title'] || title),
    description: oneLine(meta['og:description'] || meta.description),
    body,
  };
}

/**
 * Whether the extracted text is enough to speak about the page.
 *
 * @param body - Extracted main text / 抽出した本文
 * @returns true when it reaches {@link MIN_BODY_CHARS} / 本文が足りれば true
 */
export function isFullBody(body: string): boolean {
  return body.length >= MIN_BODY_CHARS;
}
