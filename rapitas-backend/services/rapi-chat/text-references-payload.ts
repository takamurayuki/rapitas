/**
 * TextReferencesPayload
 *
 * The one payload a text row of a conversation space may carry (nav78 design
 * §2.5): the notes passed for that reply,
 *   {"v":1,"kind":"text","text":{"references":[{"noteId","title","updatedAt"?}]}}
 * checked field by field so the server stores nothing else on a text row.
 * The envelope and size checks shared with cards stay in snapshot-limits.ts.
 * Not responsible for card payloads.
 */

/** References one text row may carry (the app keeps at most this many). */
export const MAX_TEXT_REFERENCES = 10;

/** A reference title's length limit, in code points (the app cuts at the same length). */
export const MAX_REFERENCE_TITLE_CODE_POINTS = 100;

const TOP_KEYS = new Set(['v', 'kind', 'text']);
const TEXT_KEYS = new Set(['references']);
const REFERENCE_KEYS = new Set(['noteId', 'title', 'updatedAt']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function onlyKeys(obj: Record<string, unknown>, allowed: Set<string>): boolean {
  return Object.keys(obj).every((k) => allowed.has(k));
}

function isReference(value: unknown): boolean {
  if (!isRecord(value) || !onlyKeys(value, REFERENCE_KEYS)) return false;
  const { noteId, title, updatedAt } = value;
  if (typeof noteId !== 'string' || noteId.length === 0) return false;
  // Code points, not UTF-16 units: a title of emoji is not cut short by the count.
  if (typeof title !== 'string' || Array.from(title).length > MAX_REFERENCE_TITLE_CODE_POINTS) {
    return false;
  }
  return updatedAt === undefined || typeof updatedAt === 'string';
}

/**
 * Whether a text row's payload (already through the envelope check) is
 * exactly the references form.
 *
 * @param payload - The payload string; valid JSON with `kind` "text" / 封筒の検査を通った payload
 * @returns true when it is the references payload of version 1 / 出典の payload（版1）なら true
 */
export function isTextReferencesPayload(payload: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || !onlyKeys(parsed, TOP_KEYS)) return false;
  if (parsed.v !== 1 || parsed.kind !== 'text') return false;
  const body = parsed.text;
  if (!isRecord(body) || !onlyKeys(body, TEXT_KEYS)) return false;
  const refs = body.references;
  return Array.isArray(refs) && refs.length <= MAX_TEXT_REFERENCES && refs.every(isReference);
}
