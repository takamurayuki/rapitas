/**
 * screen-mock-payload
 *
 * Pure reader for the `json:screen-mocks` block that the backend puts in a
 * screen-mock question.md (rapitas-backend screen-mock-question.ts). Not
 * responsible for rendering or for sending the answer.
 */
import { parseOptionsBlock } from './workflow-question-utils';
import { readCommentTarget, type MockComment } from './screen-mock-frame-answer';

const SCREEN_MOCKS_BLOCK_RE = /```json:screen-mocks\s*\n([\s\S]*?)```/;

// NOTE: A truncated question.md can lose the closing fence. The opening fence alone still
// marks a screen-mock question, so it must stop with an error instead of looking ordinary.
const SCREEN_MOCKS_OPEN_RE = /```json:screen-mocks/;

// The comments of every earlier round, written next to a re-drawn single mock (#1965).
const COMMENTS_BLOCK_RE = /```json:screen-mock-comments\s*\n([\s\S]*?)```/;
const COMMENTS_OPEN_RE = /```json:screen-mock-comments/;

const MOCK_ID_RE = /^mock-\d+$/;

/** Mocks shown per round; anything else cannot be chosen from. */
export const SCREEN_MOCK_COUNT = 3;

/** One decoded mock. */
export interface ScreenMockItem {
  id: string;
  summary: string;
  html: string;
}

/** The decoded payload of one round. */
export interface ScreenMockPayload {
  round: number;
  /** `screen-mock-r<round>` — the id the backend expects in `selections`. */
  questionId: string;
  mocks: ScreenMockItem[];
  /** True for the check of one re-drawn mock; false for the three-mock choice. */
  single: boolean;
  /** Comments of the earlier rounds (single only); never overlaid on the new mock. */
  priorComments: MockComment[];
}

/** Why a payload cannot be chosen from. */
export type ScreenMockBlockReason =
  | 'missing'
  | 'invalid_json'
  | 'count'
  | 'decode'
  | 'empty_html'
  | 'round_mismatch';

export type ScreenMockParseResult =
  | { ok: true; payload: ScreenMockPayload }
  | { ok: false; reason: ScreenMockBlockReason };

/**
 * Whether the question.md carries a `json:screen-mocks` block.
 *
 * @param md - question.md body / question.md 本文
 * @returns True when the block exists / ブロックがあれば true
 */
export function hasScreenMocksBlock(md: string): boolean {
  return SCREEN_MOCKS_OPEN_RE.test(md ?? '');
}

/**
 * Remove the `json:screen-mocks` block so its base64 is never shown as prose.
 *
 * @param md - question.md body / question.md 本文
 * @returns The body without the block, trimmed / ブロック除去後の本文
 */
export function stripScreenMocksBlock(md: string): string {
  const dropBlock = (text: string, closedRe: RegExp, openRe: RegExp) => {
    const closed = text.replace(closedRe, '');
    // An unclosed fence runs to the end of the text; drop it all so no base64 is shown.
    const open = closed.search(openRe);
    return open === -1 ? closed : closed.slice(0, open);
  };
  const noMocks = dropBlock(md ?? '', SCREEN_MOCKS_BLOCK_RE, SCREEN_MOCKS_OPEN_RE);
  return dropBlock(noMocks, COMMENTS_BLOCK_RE, COMMENTS_OPEN_RE).trim();
}

/** Read the `json:screen-mock-comments` block; null when it is absent or unreadable. */
function readPriorComments(md: string): MockComment[] | null {
  const match = md.match(COMMENTS_BLOCK_RE);
  if (!match) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(match[1]);
  } catch {
    return null;
  }
  const list = (raw as { comments?: unknown } | null)?.comments;
  if (!Array.isArray(list)) return null;
  const out: MockComment[] = [];
  for (const c of list as Record<string, unknown>[]) {
    if (!c || typeof c !== 'object' || typeof c.text !== 'string') return null;
    if (c.target === null) {
      out.push({ text: c.text, target: null });
      continue;
    }
    const target = readCommentTarget(c.target);
    if (!target) return null;
    out.push({ text: c.text, target });
  }
  return out;
}

/**
 * Whether anything remains once comments, script and style are removed: any element
 * other than the html/body/head wrappers, or any text. Whether what remains is VISIBLE
 * is deliberately not judged (out of scope).
 */
function hasContent(html: string): boolean {
  // NOTE: regex stripping mis-handled unterminated input and `<script-demo>`/`<!-->`; the browser parser
  // is the same one the sandboxed iframe uses, so it agrees with what will be rendered.
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.body.querySelectorAll('script, style').forEach((el) => el.remove());
  return doc.body.children.length > 0 || doc.body.textContent.trim().length > 0;
}

function decodeBase64Utf8(b64: unknown): string | null {
  if (typeof b64 !== 'string') return null;
  try {
    // NOTE: atob alone yields Latin-1 bytes; a fatal TextDecoder restores UTF-8 and rejects garbage.
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Read and decode the screen-mock payload. Never throws; every unusable
 * input yields a reason so the caller can refuse to offer a choice.
 *
 * @param md - question.md body / question.md 本文
 * @returns The decoded payload or the reason it is unusable / 復号結果または失敗理由
 */
export function parseScreenMocks(md: string): ScreenMockParseResult {
  const match = (md ?? '').match(SCREEN_MOCKS_BLOCK_RE);
  if (!match) {
    return { ok: false, reason: SCREEN_MOCKS_OPEN_RE.test(md ?? '') ? 'invalid_json' : 'missing' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(match[1]);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  const obj = raw as { round?: unknown; mocks?: unknown } | null;
  if (
    !obj ||
    typeof obj !== 'object' ||
    !Number.isInteger(obj.round) ||
    (obj.round as number) < 1 ||
    !Array.isArray(obj.mocks)
  ) {
    return { ok: false, reason: 'invalid_json' };
  }
  // One mock is the check of a re-drawn mock, and only with the earlier comments beside it:
  // without them the question is not one this page knows how to show.
  const prior = obj.mocks.length === 1 ? readPriorComments(md) : null;
  const single = prior !== null;
  if (obj.mocks.length !== (single ? 1 : SCREEN_MOCK_COUNT)) return { ok: false, reason: 'count' };
  const mocks: ScreenMockItem[] = [];
  for (const m of obj.mocks as Record<string, unknown>[]) {
    // NOTE: the backend only accepts `mock-N` keys, and a repeated id would make two cards one choice.
    if (
      !m ||
      typeof m !== 'object' ||
      typeof m.id !== 'string' ||
      !MOCK_ID_RE.test(m.id) ||
      mocks.some((x) => x.id === m.id)
    ) {
      return { ok: false, reason: 'invalid_json' };
    }
    const html = decodeBase64Utf8(m.htmlBase64);
    if (html === null) return { ok: false, reason: 'decode' };
    if (!hasContent(html)) return { ok: false, reason: 'empty_html' };
    mocks.push({ id: m.id, summary: typeof m.summary === 'string' ? m.summary : '', html });
  }
  const round = obj.round as number;
  const questionId = `screen-mock-r${round}`;
  const first = parseOptionsBlock(md)?.questions[0]?.id;
  if (first !== questionId) return { ok: false, reason: 'round_mismatch' };
  return { ok: true, payload: { round, questionId, mocks, single, priorComments: prior ?? [] } };
}
