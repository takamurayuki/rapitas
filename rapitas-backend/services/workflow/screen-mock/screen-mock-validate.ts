/**
 * screen-mock-validate
 *
 * Allow-list check of the html a model wrote for a screen mock (#1913), and the
 * reader of the model's output fence. The html is shown to a person in an
 * iframe, so anything not listed is refused rather than cleaned. Not
 * responsible for the iframe's own sandbox, which the chooser screen sets.
 */
import { MOCK_HTML_MAX_BYTES, MOCK_SUMMARY_MAX } from './screen-mock-question';

/** The verdict on one html. */
export type MockHtmlVerdict = { ok: true } | { ok: false; reason: string };

const ELEMENTS = new Set(
  (
    'html head body title style meta div span section header footer main nav aside article ' +
    'h1 h2 h3 h4 h5 h6 p ul ol li a button input label select option textarea table thead tbody ' +
    'tfoot tr th td img strong em small br hr'
  ).split(' '),
);
const ATTRS = new Set(
  'class id style title alt type placeholder value disabled checked selected colspan rowspan role'.split(
    ' ',
  ),
);
const ENTITIES = new Set(['&amp;', '&lt;', '&gt;', '&quot;', '&apos;', '&nbsp;']);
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
      (tag === 'img' && name === 'src' && IMG_SRC.test(value));
    if (!open && !special) return `attribute ${name} on ${tag} is not allowed`;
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
export function parseGeneratedMock(text: string): { summary: string; html: string } | null {
  const body = [...(text ?? '').matchAll(FENCE)].pop()?.[1];
  if (!body) return null;
  try {
    const raw = JSON.parse(body) as { summary?: unknown; html?: unknown };
    if (typeof raw.summary !== 'string' || typeof raw.html !== 'string') return null;
    const summary = raw.summary.replace(/\s+/g, ' ').trim();
    if (!summary || summary.length > MOCK_SUMMARY_MAX) return null;
    return validateMockHtml(raw.html).ok ? { summary, html: raw.html } : null;
  } catch {
    return null;
  }
}
