/**
 * screen-mock-validate
 *
 * Allow-list check of the html a model wrote for a screen mock (#1913), and the
 * reader of the model's output fence. The html is shown to a person in an
 * iframe, so anything not listed is refused rather than cleaned. Not
 * responsible for the iframe's own sandbox, which the chooser screen sets.
 */
import { MOCK_HTML_MAX_BYTES, MOCK_SUMMARY_MAX } from './screen-mock-question';
import { MOCK_FIT_MAX, oneSentence } from './screen-mock-usage-context';

/** The verdict on one html. */
export type MockHtmlVerdict = { ok: true } | { ok: false; reason: string };

const ELEMENTS = new Set(
  (
    'html head body title style meta div span section header footer main nav aside article ' +
    'h1 h2 h3 h4 h5 h6 p ul ol li a button input label select option textarea table thead tbody ' +
    'tfoot tr th td img strong em small br hr ' +
    // NOTE: Inert text and structure: none loads, runs or submits anything. Two of three real
    // mocks were refused for one <kbd> (task 1938), so the list follows what a mock uses.
    'kbd code pre b i u s mark sub sup abbr time blockquote figure figcaption dl dt dd ' +
    'details summary fieldset legend caption progress'
  ).split(' '),
);
// NOTE: lang, for, name, tabindex and the like load and run nothing. A model writes them by
// default (`<html lang="ja">`), and refusing them failed every real generation (task 1938).
const ATTRS = new Set(
  (
    'class id style title alt type placeholder value disabled checked selected colspan rowspan role ' +
    'lang dir for name tabindex hidden readonly required multiple rows cols min max step maxlength ' +
    'width height scope open'
  ).split(' '),
);
// NOTE: A fixed list, never a pattern: inside a style attribute an entity is decoded, so
// `url&lpar;` would spell the `url(` that FORBIDDEN refuses.
const ENTITIES = new Set(
  (
    'amp lt gt quot apos nbsp times copy reg trade hellip middot bull mdash ndash laquo raquo ' +
    'larr rarr uarr darr check'
  )
    .split(' ')
    .map((n) => `&${n};`),
);
/** What a viewport meta's content may hold; no scheme, slash or colon fits. */
const VIEWPORT = /^[a-z0-9=,.\- ]*$/i;
// NOTE: The body may hold no < or > and no "--": `<!-->`, `<!--->` and `--!>` close a comment
// early in a browser, and what follows would be live markup this check never read.
const COMMENT = /^<!--(?!-)(?:(?!--)[^<>])*-->/;
const IMG_SRC = /^data:image\/(png|gif|jpeg|webp);base64,[A-Za-z0-9+/=]*$/i;
// Refused wherever they appear: each can load or run something.
// NOTE: image-set(), image(), src() and the like take a plain string URL, which url() checks miss.
const FORBIDDEN =
  /url\s*\(|@import|@font-face|@namespace|expression\s*\(|javascript\s*:|&#|image-set|cross-fade|-webkit-image|\bimage\s*\(|\bsrc\s*\(|\belement\s*\(|\bpaint\s*\(|:\/\//i;
const TAG =
  /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>=`]+))?)*)\s*(\/?)>/;
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+)))?/g;

const fail = (reason: string): MockHtmlVerdict => ({ ok: false, reason });

function badEntity(text: string): boolean {
  return (text.match(/&[^\s;&]{0,12};?/g) ?? []).some((e) => !ENTITIES.has(e.toLowerCase()));
}

function badAttrs(tag: string, raw: string): string | null {
  for (const m of raw.matchAll(ATTR)) {
    const name = m[1].toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    if (badEntity(value) || FORBIDDEN.test(value)) return `unsafe value in ${name}`;
    const open = ATTRS.has(name) || name.startsWith('aria-') || name.startsWith('data-');
    const special =
      (tag === 'meta' && name === 'charset') ||
      (tag === 'meta' && name === 'content' && VIEWPORT.test(value)) ||
      (tag === 'img' && name === 'src' && IMG_SRC.test(value));
    if (!open && !special) return `attribute ${name} on ${tag} is not allowed`;
    if (tag === 'meta' && name === 'name' && value.toLowerCase() !== 'viewport')
      return 'meta name other than viewport';
    if (name === 'style' && value.includes('\\')) return 'backslash in style';
  }
  return null;
}

/**
 * Check one mock html against the allow-list.
 *
 * @param html - The html a model wrote / モデルが書いた HTML
 * @returns ok, or the first reason it was refused / 可否と最初の拒否理由
 */
export function validateMockHtml(html: string): MockHtmlVerdict {
  if (typeof html !== 'string' || html.trim() === '') return fail('empty');
  if (Buffer.byteLength(html, 'utf-8') > MOCK_HTML_MAX_BYTES) return fail('too_large');
  if (html.includes('\0')) return fail('nul');
  let i = 0;
  let tags = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    const text = html.slice(i, lt === -1 ? html.length : lt);
    if (badEntity(text) || /&#/i.test(text)) return fail('entity');
    if (lt === -1) break;
    const rest = html.slice(lt);
    if (/^<!doctype html>/i.test(rest)) {
      i = lt + rest.indexOf('>') + 1;
      continue;
    }
    const comment = COMMENT.exec(rest);
    if (comment) {
      i = lt + comment[0].length;
      continue;
    }
    const m = TAG.exec(rest);
    if (!m) return fail('unreadable_tag');
    const name = m[2].toLowerCase();
    if (!ELEMENTS.has(name)) return fail(`element ${name} is not allowed`);
    if (!m[1]) {
      const bad = badAttrs(name, m[3]);
      if (bad) return fail(bad);
      if (name === 'a' && /\bhref\b/i.test(m[3])) return fail('href');
    }
    tags++;
    i = lt + m[0].length;
    if (name === 'style' && !m[1]) {
      const close = html.slice(i).search(/<\/style\s*>/i);
      if (close === -1) return fail('unclosed_style');
      const end = i + close;
      const css = html.slice(i, end);
      if (FORBIDDEN.test(css) || css.includes('\\') || css.includes('<')) return fail('unsafe css');
      i = end;
    }
  }
  if (tags === 0) return fail('no_tags');
  return { ok: true };
}

const FENCE = /```json[ \t]+screen-mock[^\n]*\n([\s\S]*?)```/gi;

/**
 * Read one mock from a model's answer.
 *
 * @param text - The model's output / モデルの出力
 * @returns The mock, or null when unreadable or refused / 読めた案。読めない・拒否は null
 */
export function parseGeneratedMock(text: string): ReadMock | null {
  const read = explainGeneratedMock(text);
  return read.ok ? read.mock : null;
}

/** What a model's answer holds for one mock; an unusable `fit` is dropped, not refused. */
export interface ReadMock {
  summary: string;
  html: string;
  fit?: string;
}

/** One mock read from a model's answer, or why it was refused. */
export type GeneratedMockRead = { ok: true; mock: ReadMock } | { ok: false; reason: string };

/**
 * Read one mock from a model's answer and keep the reason when it is refused.
 *
 * @param text - The model's output / モデルの出力
 * @returns The mock, or the first reason it was refused / 読めた案、または最初の拒否理由
 */
export function explainGeneratedMock(text: string): GeneratedMockRead {
  const body = [...(text ?? '').matchAll(FENCE)].pop()?.[1];
  if (!body) return { ok: false, reason: 'no_fence' };
  let raw: { summary?: unknown; html?: unknown; fit?: unknown } | null;
  try {
    raw = JSON.parse(body) as { summary?: unknown; html?: unknown; fit?: unknown } | null;
  } catch {
    return { ok: false, reason: 'bad_json' };
  }
  if (!raw || typeof raw.summary !== 'string' || typeof raw.html !== 'string')
    return { ok: false, reason: 'bad_shape' };
  const summary = raw.summary.replace(/\s+/g, ' ').trim();
  if (!summary || summary.length > MOCK_SUMMARY_MAX) return { ok: false, reason: 'bad_summary' };
  const verdict = validateMockHtml(raw.html);
  if (!verdict.ok) return { ok: false, reason: `html: ${verdict.reason}` };
  const fit = oneSentence(raw.fit, MOCK_FIT_MAX);
  return { ok: true, mock: { summary, html: raw.html, ...(fit ? { fit } : {}) } };
}
