/**
 * screen-mock-result-payload
 *
 * Pure reader for the `json:screen-result` block that the backend puts in the result question
 * (rapitas-backend screen-mock-result-view.ts), with a chosen mock or without one (#2056).
 * Not responsible for rendering or for sending
 * the answer.
 */
import { parseOptionsBlock } from './workflow-question-utils';

const RESULT_BLOCK_RE = /```json:screen-result\s*\n([\s\S]*?)```/;
const OPTIONS_BLOCK_RE = /```json:options\s*\n[\s\S]*?```/;

// NOTE: A truncated question can lose the closing fence. The opening fence alone still marks a
// result question, so it must stop with an error instead of falling through to the generic flow
// (which would hide the reason field and print base64 as prose).
const RESULT_OPEN_RE = /```json:screen-result/;

/** Image URLs are paths of the backend's own window; anything else is not loaded. */
const IMAGE_PATH_RE = /^\/workflow\/tasks\/\d+\/screen-result\/result(-dark)?(\?[\w=&]*)?$/;

const DIFF_PATH_RE = /^\/workflow\/tasks\/\d+\/screen-result-diff(\?[\w=&]*)?$/;

/** What the screen needs to check the finished screen, against the chosen mock if there is one. */
export interface ScreenResultView {
  round: number;
  /** `screen-result-r<round>` — the id the backend expects in `selections`. */
  questionId: string;
  /** The chosen mock's HTML, decoded; null when no mock was chosen. */
  html: string | null;
  /** Backend-relative path of the light image; null with `diffUrl`, or without mock and image. */
  imageUrl: string | null;
  /** Backend-relative path of the dark image; null when none was taken. */
  darkImageUrl: string | null;
  /** Backend-relative path of the code diff shown instead of the image (#2311). */
  diffUrl?: string;
}

/** Why a result block cannot be shown. */
export type ScreenResultBlockReason = 'invalid_json' | 'decode' | 'round_mismatch';

export type ScreenResultParse =
  | { ok: true; view: ScreenResultView; rest: string }
  | { ok: false; reason: ScreenResultBlockReason; rest: string };

/** Remove the block (closed, or unclosed up to the end) so its base64 is never shown as prose. */
function stripBlock(md: string): string {
  const closed = md.replace(RESULT_BLOCK_RE, '');
  const open = closed.search(RESULT_OPEN_RE);
  return (open === -1 ? closed : closed.slice(0, open)).trim();
}

function decodeBase64Utf8(b64: unknown): string | null {
  if (typeof b64 !== 'string') return null;
  try {
    // NOTE: atob alone yields Latin-1 bytes; a fatal TextDecoder restores UTF-8 and rejects garbage.
    const bin = atob(b64);
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(bin, (c) => c.charCodeAt(0)),
    );
  } catch {
    return null;
  }
}

function isImagePath(v: unknown): v is string {
  return typeof v === 'string' && IMAGE_PATH_RE.test(v);
}

/**
 * Read and decode the result block of a question.
 *
 * @param md - question.md body / question.md 本文
 * @returns null when there is no block (an ordinary question); otherwise the decoded view or the
 *   reason it is unusable, plus the prose with the blocks removed / ブロック無しは null
 */
export function parseScreenResult(md: string): ScreenResultParse | null {
  const text = md ?? '';
  if (!RESULT_OPEN_RE.test(text)) return null;
  const rest = stripBlock(text.replace(OPTIONS_BLOCK_RE, ''));
  const fail = (reason: ScreenResultBlockReason): ScreenResultParse => ({
    ok: false,
    reason,
    rest,
  });
  const match = text.match(RESULT_BLOCK_RE);
  if (!match) return fail('invalid_json');
  let raw: unknown;
  try {
    raw = JSON.parse(match[1]);
  } catch {
    return fail('invalid_json');
  }
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || !Number.isInteger(o.round) || (o.round as number) < 1) {
    return fail('invalid_json');
  }
  const { imageUrl, darkImageUrl, diffUrl } = o;
  if (diffUrl !== undefined && !(typeof diffUrl === 'string' && DIFF_PATH_RE.test(diffUrl))) {
    return fail('invalid_json');
  }
  // Only an explicit null means "no mock"; there may be no image only then, or with a code diff.
  const noMock = o.htmlBase64 === null;
  const mayLackImage = noMock || diffUrl !== undefined;
  if (!isImagePath(imageUrl) && !(mayLackImage && imageUrl === null)) return fail('invalid_json');
  if (darkImageUrl !== null && darkImageUrl !== undefined && !isImagePath(darkImageUrl)) {
    return fail('invalid_json');
  }
  const html = noMock ? null : decodeBase64Utf8(o.htmlBase64);
  if (!noMock && (html === null || html.trim() === '')) return fail('decode');
  const round = o.round as number;
  const questionId = `screen-result-r${round}`;
  // A mismatch means the options belong to another round: answering would be refused as stale.
  if (parseOptionsBlock(text)?.questions[0]?.id !== questionId) return fail('round_mismatch');
  return {
    ok: true,
    view: {
      round,
      questionId,
      html,
      imageUrl: imageUrl as string | null,
      darkImageUrl: (darkImageUrl as string) ?? null,
      ...(typeof diffUrl === 'string' ? { diffUrl } : {}),
    },
    rest,
  };
}
