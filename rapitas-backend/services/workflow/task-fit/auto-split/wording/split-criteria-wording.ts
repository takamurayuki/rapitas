/**
 * split-criteria-wording
 *
 * Puts the criteria of a split's parts in the wording the task has now
 * (#1891). The parts are copied at research time; the answer to a criteria
 * question may then rewrite the task's criteria, or keep them while the parts
 * copied the proposal. Not responsible for criteria no part claims
 * (`assignLeftoverCriteria`) or for filing the parts.
 */
import { scopeTestCriteria } from '../../../../intake/criteria-autofix';
import { CRITERIA_REVIEWED_CAUSE } from '../../../criteria-review';
import type { SplitPart } from '../task-fit-split-parts';

/** The two wordings of a proposed rewrite and how they pair up. */
export interface CriteriaRewrite {
  original: string[];
  proposed: string[];
  /** replaces[j]: numbers in `original` that proposed[j] takes the place of. */
  replaces: number[][];
}

/** The slice of Prisma the review record is read through. */
interface RewriteDb {
  workflowTransition: {
    findFirst(args: {
      where: { taskId: number; cause: string };
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }];
      select: { metadata: true };
    }): PromiseLike<{ metadata?: string | null } | null>;
  };
}

const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === 'string');

// Scoped as a criteria write scopes it, so a reworded save is the same sentence.
const keyOf = (text: string) => scopeTestCriteria([text])[0]!.replace(/\s+/g, '');

// Neither side has a sentence the other lacks (reordering, whitespace).
const sameSentences = (a: string[], b: string[]) =>
  a.every((k) => b.includes(k)) && b.every((k) => a.includes(k));

/**
 * The rewrite the latest criteria review proposed. A proposal made of the same
 * sentences as the original is none (decided 2026-12-10): no sentence can be
 * stale, and the record cannot say which side a part copied.
 *
 * @param db - Prisma client or transaction / 読み取り先
 * @param taskId - Task being split / 分割するタスク
 * @returns The rewrite, or null when the latest review proposed none / 書き直し
 * @throws Whatever the read throws: a split must not guess the wording. / 読み取り失敗
 */
export async function readCriteriaRewrite(
  db: RewriteDb,
  taskId: number,
): Promise<CriteriaRewrite | null> {
  const row = await db.workflowTransition.findFirst({
    where: { taskId, cause: CRITERIA_REVIEWED_CAUSE },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metadata: true },
  });
  let meta: Record<string, unknown> | null;
  try {
    meta = JSON.parse(row?.metadata ?? 'null');
  } catch {
    return null;
  }
  if (meta?.verdict !== 'revise' || !strings(meta.original) || !strings(meta.proposed)) return null;
  if (sameSentences(meta.original.map(keyOf), meta.proposed.map(keyOf))) return null;
  const replaces = Array.isArray(meta.replaces) ? meta.replaces : [];
  return {
    original: meta.original,
    proposed: meta.proposed,
    replaces: meta.proposed.map((_, j) => (Array.isArray(replaces[j]) ? replaces[j] : [])),
  };
}

type Wording = 'original' | 'proposed';

// The one wording that has a sentence of its own among the keys; null when
// neither or both do.
function wordingOf(keys: string[], original: string[], proposed: string[]): Wording | null {
  const own = (list: string[], other: string[]) =>
    keys.some((k) => list.includes(k) && !other.includes(k));
  const isOriginal = own(original, proposed);
  return isOriginal === own(proposed, original) ? null : isOriginal ? 'original' : 'proposed';
}

// A task whose criteria are exactly one wording settled on it, even when the
// other wording contains all of them.
function settledWording(now: string[], original: string[], proposed: string[]): Wording | null {
  const isOriginal = sameSentences(now, original);
  if (isOriginal !== sameSentences(now, proposed)) return isOriginal ? 'original' : 'proposed';
  return wordingOf(now, original, proposed);
}

/**
 * Each part's criteria as the task words them now. A sentence copied from the
 * wording the task did not settle on becomes its counterparts; any other stays.
 * A sentence both wordings have is read as the wording its part, else the whole
 * split, was copied from. Sentences of neither wording stay as they are.
 *
 * @param parts - Parts of a purpose split / 部
 * @param current - The task's criteria now / 現在の完了条件
 * @param rewrite - The proposed rewrite, or null / 書き直し
 * @returns The parts; unchanged without a rewrite / そろえた部
 */
export function alignPartsToWording(
  parts: SplitPart[],
  current: string[],
  rewrite: CriteriaRewrite | null,
): SplitPart[] {
  if (!rewrite) return parts;
  const now = new Map(current.map((c) => [keyOf(c), c]));
  const original = rewrite.original.map(keyOf);
  const proposed = rewrite.proposed.map(keyOf);
  const settled = settledWording([...now.keys()], original, proposed);
  const splitSide = wordingOf(
    parts.flatMap((p) => p.acceptanceCriteria.map(keyOf)),
    original,
    proposed,
  );
  const counterparts = (key: string, side: Wording): string[] =>
    rewrite.replaces.flatMap((numbers, j) =>
      numbers.flatMap((i) => {
        const [from, to] =
          side === 'original' ? [original[i], proposed[j]] : [proposed[j], original[i]];
        return from === key && to !== undefined ? [to] : [];
      }),
    );
  const align = (criterion: string, partSide: Wording | null): string[] => {
    const key = keyOf(criterion);
    const isOriginal = original.includes(key);
    const isProposed = proposed.includes(key);
    if (!now.has(key) && !isOriginal && !isProposed) return [criterion];
    const side =
      isOriginal === isProposed
        ? isOriginal
          ? partSide
          : null
        : isOriginal
          ? 'original'
          : 'proposed';
    const others = side ? counterparts(key, side) : [];
    // A sentence of the other wording moves even when the task has the same text.
    const moves = side !== null && settled !== null && side !== settled;
    const related = others.length > 0 && (moves || !now.has(key)) ? others : [key];
    return related.flatMap((k) => now.get(k) ?? []);
  };
  return parts.map((p) => {
    const partSide = wordingOf(p.acceptanceCriteria.map(keyOf), original, proposed) ?? splitSide;
    return {
      ...p,
      acceptanceCriteria: [...new Set(p.acceptanceCriteria.flatMap((c) => align(c, partSide)))],
    };
  });
}

/**
 * The criterion of a part none of whose sentences survived the rewrite.
 *
 * @param title - The part's title / 部の題
 * @returns A criterion pointing back at the task's description / 参照条件
 */
export function ownShareCriterion(title: string): string {
  return `分割元の本文のうち「${title}」の担当分を実装し、テストで確かめる`;
}
