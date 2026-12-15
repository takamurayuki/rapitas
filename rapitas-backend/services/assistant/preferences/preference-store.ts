/**
 * preference-store
 *
 * The only writer of learned preferences: stores candidates without duplicates,
 * records the user's confirm / correct / remove, and reads the confirmed ones.
 * Not responsible for producing candidates or for the HTTP routes.
 */
import { prisma } from '../../../config/database';
import { maskStringValue } from '../../observability/decision-trace/mask';
import { createContentHash, parseTagsAsStrings } from '../../memory/utils';
import {
  bigramSimilarity,
  NEARDUP_CONTENT_SIM,
  normalizeForMatch,
} from '../../memory/text-similarity';
import {
  confirmationMarker,
  isLearnedPreference,
  isUserConfirmed,
  PREFERENCE_SOURCE_REF_PREFIX,
  PREFERENCE_TAG,
  seenTag,
  USER_CONFIRMED_PREFIX,
} from './preference-guard';

const MAX_CONTENT_CHARS = 200;
const MAX_SOURCE_REFS = 10;
const MAX_TITLE_CHARS = 60;
/** Confirmed rows fetched per prompt; far more than the prompt budget can hold. */
const MAX_CONFIRMED_ROWS = 20;
// A source must stay machine readable so the confirmation screen can show it.
const SOURCE_REF_RE = /^[a-z_]+:\d+$/;

/** Client and test hooks shared by the writers. */
export interface PreferenceOptions {
  db?: Pick<typeof prisma, 'knowledgeEntry' | '$transaction'>;
  /** Runs between the read and the write; tests use it to interleave. */
  afterRead?: () => Promise<void>;
  /** The text the user was looking at; confirm / correct are `stale` if it differs. */
  expectedContent?: string;
}

/** Outcome of storing one candidate. */
export type CreatePreferenceResult =
  | { status: 'created'; id: number }
  | { status: 'duplicate'; id: number }
  | { status: 'invalid'; reason: string };

/** Outcome of a user operation; `stale` means the text changed in between. */
export type PreferenceWriteResult =
  | { status: 'ok' | 'not_found' | 'stale' }
  | { status: 'invalid'; reason: string };

const titleOf = (content: string) => Array.from(content).slice(0, MAX_TITLE_CHARS).join('');

function contentError(content: string): string | null {
  if (!content || content.length > MAX_CONTENT_CHARS) {
    return `content must be 1-${MAX_CONTENT_CHARS} chars`;
  }
  // Punctuation-only texts all normalize to '' and would collide with each other.
  if (!normalizeForMatch(content)) return 'content has no text to compare';
  if (maskStringValue(content).count > 0) return 'looks like it contains a secret';
  return null;
}

// NOTE: KnowledgeEntry has no unique constraint that could stop two inserts of
// the same text, so creations in this process run one at a time.
let creationChain: Promise<unknown> = Promise.resolve();

/** Retry a write conflict in a new transaction, re-reading everything. */
async function serializableWrite<T>(
  db: NonNullable<PreferenceOptions['db']>,
  write: (tx: Pick<typeof prisma, 'knowledgeEntry'>) => Promise<T>,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await db.$transaction(write, { isolationLevel: 'Serializable' });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (retry >= 2 || (code !== 'P2034' && code !== 'P1008' && code !== 'P2028')) throw error;
    }
  }
}

/**
 * Store a preference candidate unless the same one was ever stored, including
 * rows the user removed. An existing row is never changed.
 *
 * @param input - Candidate text and the actions it came from (`table:id`) / 本文と元の行動の参照
 * @param opts - Client and test hook / クライアントとテスト用フック
 * @returns created, duplicate (existing id) or invalid / 作成・重複・不正のいずれか
 * @throws When the database cannot be read or written / DB の読み書きに失敗した場合
 */
export function createPreferenceCandidate(
  input: { content: string; sourceRefs: string[] },
  opts: PreferenceOptions = {},
): Promise<CreatePreferenceResult> {
  const content = input.content.trim();
  const refs = input.sourceRefs;
  const reason =
    contentError(content) ??
    (refs.length < 1 || refs.length > MAX_SOURCE_REFS
      ? `sourceRefs must be 1-${MAX_SOURCE_REFS} items`
      : refs.some((ref) => !SOURCE_REF_RE.test(ref))
        ? 'sourceRefs must look like table_name:123'
        : null);
  if (reason) return Promise.resolve({ status: 'invalid', reason });

  const write = () =>
    serializableWrite(opts.db ?? prisma, async (tx): Promise<CreatePreferenceResult> => {
      // No status or stage filter: a removed candidate must not come back.
      const rows = await tx.knowledgeEntry.findMany({
        where: { sourceRef: { startsWith: PREFERENCE_SOURCE_REF_PREFIX } },
        select: { id: true, content: true, tags: true },
        orderBy: { id: 'asc' },
      });
      await opts.afterRead?.();
      const seen = seenTag(content);
      const normalized = normalizeForMatch(content);
      const same = rows.find(
        (row) =>
          parseTagsAsStrings(row.tags).includes(seen) ||
          normalizeForMatch(row.content) === normalized ||
          bigramSimilarity(row.content, content) >= NEARDUP_CONTENT_SIM,
      );
      if (same) return { status: 'duplicate', id: same.id };
      // NOTE: written directly, not through createKnowledgeEntry — that would
      // fold it into a similar row and queue automatic validation.
      const row = await tx.knowledgeEntry.create({
        data: {
          sourceType: 'user_learning',
          category: 'preference',
          title: titleOf(content),
          content,
          contentHash: createContentHash(content),
          tags: JSON.stringify([PREFERENCE_TAG, seen]),
          sourceRef: `${PREFERENCE_SOURCE_REF_PREFIX}${refs.join(',')}`,
          validationStatus: 'pending',
        },
      });
      return { status: 'created', id: row.id };
    });

  const result = creationChain.then(write);
  // A failed creation must not block the ones queued behind it.
  creationChain = result.catch(() => {});
  return result;
}

/** The row, only when this feature owns it. */
async function readOwned(db: NonNullable<PreferenceOptions['db']>, id: number) {
  const row = await db.knowledgeEntry.findUnique({ where: { id } });
  return row && isLearnedPreference(row) ? row : null;
}

// An archived row is never injected, so reporting success would be false; a
// removed one must never be brought back by a late confirm or correct.
const isGone = (row: { forgettingStage: string; validationStatus: string }) =>
  row.forgettingStage === 'archived' || row.validationStatus === 'rejected';

const isOutdated = (row: { content: string }, opts: PreferenceOptions) =>
  opts.expectedContent !== undefined && opts.expectedContent !== row.content;

// NOTE: repeats isGone in the write itself — a removal can land after the read.
const stillAsRead = (id: number, content: string) => ({
  id,
  content,
  forgettingStage: { not: 'archived' },
  validationStatus: { not: 'rejected' },
});

/**
 * Record that the user agreed with the text as it is now.
 *
 * @param id - Preference row id / 好みの行 id
 * @param opts - Client and test hook / クライアントとテスト用フック
 * @returns ok, not_found (also removed or archived), or stale when the text changed / 結果
 * @throws When the database cannot be read or written / DB の読み書きに失敗した場合
 */
export async function confirmPreference(
  id: number,
  opts: PreferenceOptions = {},
): Promise<PreferenceWriteResult> {
  const db = opts.db ?? prisma;
  const row = await readOwned(db, id);
  if (!row || isGone(row)) return { status: 'not_found' };
  if (isOutdated(row, opts)) return { status: 'stale' };
  await opts.afterRead?.();
  const { count } = await db.knowledgeEntry.updateMany({
    where: stillAsRead(id, row.content),
    data: {
      validationStatus: 'validated',
      validationMethod: confirmationMarker(row.content),
      validatedAt: new Date(),
    },
  });
  return { status: count === 1 ? 'ok' : 'stale' };
}

/**
 * Replace the text with the user's own wording and confirm it.
 *
 * @param id - Preference row id / 好みの行 id
 * @param content - The user's wording / 利用者が直した本文
 * @param opts - Client and test hook / クライアントとテスト用フック
 * @returns ok, not_found, stale or invalid / 結果
 * @throws When the database cannot be read or written / DB の読み書きに失敗した場合
 */
export async function correctPreference(
  id: number,
  content: string,
  opts: PreferenceOptions = {},
): Promise<PreferenceWriteResult> {
  const db = opts.db ?? prisma;
  const next = content.trim();
  const reason = contentError(next);
  if (reason) return { status: 'invalid', reason };
  const row = await readOwned(db, id);
  if (!row || isGone(row)) return { status: 'not_found' };
  if (isOutdated(row, opts)) return { status: 'stale' };
  await opts.afterRead?.();
  const { count } = await db.knowledgeEntry.updateMany({
    where: stillAsRead(id, row.content),
    data: {
      title: titleOf(next),
      content: next,
      contentHash: createContentHash(next),
      entryVersion: row.entryVersion + 1,
      // Older `seen:` tags stay so the corrected-away wording is not re-proposed.
      tags: JSON.stringify([...new Set([...parseTagsAsStrings(row.tags), seenTag(next)])]),
      validationStatus: 'validated',
      validationMethod: confirmationMarker(next),
      validatedAt: new Date(),
    },
  });
  return { status: count === 1 ? 'ok' : 'stale' };
}

/**
 * Remove a preference at the user's request. The row is kept as rejected so the
 * same candidate is never proposed again.
 *
 * @param id - Preference row id / 好みの行 id
 * @param opts - Client and test hook / クライアントとテスト用フック
 * @returns ok or not_found / 結果
 * @throws When the database cannot be read or written / DB の読み書きに失敗した場合
 */
export async function rejectPreference(
  id: number,
  opts: PreferenceOptions = {},
): Promise<PreferenceWriteResult> {
  const db = opts.db ?? prisma;
  if (!(await readOwned(db, id))) return { status: 'not_found' };
  await opts.afterRead?.();
  await db.knowledgeEntry.update({
    where: { id },
    data: {
      validationStatus: 'rejected',
      validationMethod: 'user_rejected',
      validatedAt: new Date(),
    },
  });
  return { status: 'ok' };
}

/**
 * Texts the user confirmed and that have not changed since.
 *
 * @param db - Client to read with; defaults to the live one / 読み取りに使うクライアント
 * @returns Texts, most recently confirmed first / 確認の新しい順の本文
 * @throws When the database cannot be read / DB を読めない場合
 */
export async function readConfirmedPreferences(
  db: Pick<typeof prisma, 'knowledgeEntry'> = prisma,
): Promise<string[]> {
  const rows = await db.knowledgeEntry.findMany({
    where: {
      sourceRef: { startsWith: PREFERENCE_SOURCE_REF_PREFIX },
      category: 'preference',
      validationStatus: 'validated',
      forgettingStage: { not: 'archived' },
      validationMethod: { startsWith: USER_CONFIRMED_PREFIX },
    },
    orderBy: [{ validatedAt: 'desc' }, { id: 'desc' }],
    take: MAX_CONFIRMED_ROWS,
  });
  return rows.filter(isUserConfirmed).map((row) => row.content);
}
