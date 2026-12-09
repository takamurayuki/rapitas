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

/**
 * The rewrite the latest criteria review proposed.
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
  const replaces = Array.isArray(meta.replaces) ? meta.replaces : [];
  return {
    original: meta.original,
    proposed: meta.proposed,
    replaces: meta.proposed.map((_, j) => (Array.isArray(replaces[j]) ? replaces[j] : [])),
  };
}

/**
 * Each part's criteria as the task words them now: a sentence of either
 * wording becomes itself and its counterparts, those the task still has.
 * Sentences of neither wording stay as they are.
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
  const align = (criterion: string): string[] => {
    const key = keyOf(criterion);
    if (!now.has(key) && !original.includes(key) && !proposed.includes(key)) return [criterion];
    const related = [key];
    rewrite.replaces.forEach((numbers, j) => {
      for (const i of numbers) {
        if (original[i] === key) related.push(proposed[j]!);
        if (proposed[j] === key && original[i] !== undefined) related.push(original[i]!);
      }
    });
    return related.flatMap((k) => now.get(k) ?? []);
  };
  return parts.map((p) => ({
    ...p,
    acceptanceCriteria: [...new Set(p.acceptanceCriteria.flatMap(align))],
  }));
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
