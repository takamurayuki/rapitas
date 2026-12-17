/**
 * screen-mock-frame-answer
 *
 * Decides whether an answer from the mock frame may be believed, and defines the comment
 * shapes that answer feeds. Not responsible for sending the query or for drawing anything.
 */

/** `type` of the reply the frame script sends back. */
export const MOCK_ANSWER_MESSAGE = 'rapitas-mock-answer';

/** Most elements one comment points at; the rest is counted in `more`. */
export const MAX_TARGET_ELEMENTS = 10;

/** One element a comment points at. */
export interface FrameElement {
  path: number[];
  tag: string;
  text: string;
  outer: string;
}

/** The place a comment points at (also the frame's decoded answer). */
export interface CommentTarget {
  rect: { x: number; y: number; w: number; h: number };
  doc: { w: number; h: number };
  partial: boolean;
  more: number;
  elements: FrameElement[];
}

/** One comment; `target: null` means the whole mock. */
export interface MockComment {
  text: string;
  target: CommentTarget | null;
}

type Dict = Record<string, unknown>;
const isObj = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function readElement(raw: unknown): FrameElement | null {
  if (!isObj(raw)) return null;
  const { path, tag, text, outer } = raw;
  if (!Array.isArray(path) || path.length > 40) return null;
  if (!path.every((n) => Number.isInteger(n) && n >= 0)) return null;
  if (typeof tag !== 'string' || !/^[a-z0-9]{1,12}$/.test(tag)) return null;
  if (typeof text !== 'string' || text.length > 120) return null;
  if (typeof outer !== 'string' || outer.length > 400) return null;
  return { path: path as number[], tag, text, outer };
}

/**
 * Read a place (the shape the backend also checks) from untrusted data.
 *
 * @param raw - Untrusted value / 信頼しない値
 * @returns The rebuilt place with only the known fields, or null / 既知の項目だけの値、または null
 */
export function readCommentTarget(raw: unknown): CommentTarget | null {
  if (!isObj(raw) || !isObj(raw.rect) || !isObj(raw.doc)) return null;
  const { rect, doc, elements } = raw;
  if (![rect.x, rect.y, rect.w, rect.h, doc.w, doc.h].every(isNum)) return null;
  if (typeof raw.partial !== 'boolean') return null;
  if (typeof raw.more !== 'number' || !Number.isInteger(raw.more) || raw.more < 0) return null;
  if (!Array.isArray(elements) || elements.length < 1 || elements.length > MAX_TARGET_ELEMENTS) {
    return null;
  }
  const read = elements.map(readElement);
  if (read.some((e) => e === null)) return null;
  return {
    rect: {
      x: rect.x as number,
      y: rect.y as number,
      w: rect.w as number,
      h: rect.h as number,
    },
    doc: { w: doc.w as number, h: doc.h as number },
    partial: raw.partial,
    more: raw.more,
    elements: read as FrameElement[],
  };
}

/**
 * Believe an answer only from the page's own frame, for the query being waited on, and
 * only in the agreed shape.
 *
 * @param event - The message event (source and data) / メッセージイベント
 * @param own - The frame's own window / 自分の枠の window
 * @param expectedId - Id of the query being waited on / 待っている問い合わせの id
 * @returns The place, or null when anything differs / 場所、外れたら null
 */
export function readFrameAnswer(
  event: { source: unknown; data: unknown },
  own: unknown,
  expectedId: number,
): CommentTarget | null {
  if (!own || event.source !== own) return null;
  const data = event.data;
  if (!isObj(data) || data.type !== MOCK_ANSWER_MESSAGE || data.id !== expectedId) return null;
  return readCommentTarget(data);
}

/** A query the page sends to the frame script. */
export type FrameQuery =
  | { kind: 'point'; x: number; y: number }
  | { kind: 'rect'; x: number; y: number; w: number; h: number };

/** What came back for a query. `stale`: a newer query replaced it, so nothing is shown. */
export type AskResult =
  | { status: 'ok'; target: CommentTarget }
  | { status: 'unreadable' }
  | { status: 'stale' };

/** Sends a query and waits for its answer (500ms at most). */
export type AskFrame = (query: FrameQuery) => Promise<AskResult>;
