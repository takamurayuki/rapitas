/**
 * ContradictionNegativeCleanup
 *
 * Closes stored contradiction rows whose description says there is no
 * contradiction, and returns the knowledge they dragged down to 'pending'.
 * Idempotent. Never deletes rows, edits content, or revives retired knowledge.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { deniesContradiction, NEGATION_PHRASES } from './contradiction-verdict';

const log = createLogger('memory:contradiction-negative-cleanup');

/** Rows per transaction; keeps `IN` lists under SQLite's variable limit. */
const DEFAULT_CHUNK_SIZE = 500;

/** Counts of what one cleanup run changed. */
export interface NegativeCleanupResult {
  rowsDismissed: number;
  datesFilled: number;
  entriesReverted: number;
}

/**
 * Clean up one chunk of candidate rows inside a single transaction.
 *
 * @param ids - Candidate contradiction ids. / 候補行ID
 * @returns Counts changed by this chunk. / この塊の変更件数
 */
async function cleanupChunk(ids: number[]): Promise<NegativeCleanupResult> {
  const { result, previous } = await prisma.$transaction(async (tx) => {
    // Re-read inside the transaction: a resolve may have landed since the id scan.
    const rows = await tx.knowledgeContradiction.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        entryAId: true,
        entryBId: true,
        description: true,
        claimA: true,
        resolution: true,
        resolvedAt: true,
        needsReview: true,
      },
    });

    // NOTE: description falls back to claimA when the verdict had no explanation;
    // such a copy is the entry's claim, not a judgement. Classified here rather
    // than with a Prisma NOT, which would drop NULL-resolution rows in SQL.
    const negative = rows.filter(
      (r) =>
        r.description !== null && r.description !== r.claimA && deniesContradiction(r.description),
    );
    const settled = (r: (typeof rows)[number]) => r.resolution === 'dismiss' && !r.needsReview;
    const toDismiss = negative.filter((r) => !settled(r));
    const toDate = negative.filter((r) => settled(r) && !r.resolvedAt);

    const now = new Date();
    const result: NegativeCleanupResult = { rowsDismissed: 0, datesFilled: 0, entriesReverted: 0 };
    const previous: Record<string, number[]> = {};

    if (toDate.length > 0) {
      const dated = await tx.knowledgeContradiction.updateMany({
        where: { id: { in: toDate.map((r) => r.id) } },
        data: { resolvedAt: now },
      });
      result.datesFilled = dated.count;
    }

    if (toDismiss.length > 0) {
      for (const r of toDismiss) (previous[r.resolution ?? 'unresolved'] ??= []).push(r.id);
      // NOTE: Not resolveContradiction('dismiss') — that marks both entries 'validated'.
      const dismissed = await tx.knowledgeContradiction.updateMany({
        where: { id: { in: toDismiss.map((r) => r.id) } },
        data: { resolution: 'dismiss', resolvedAt: now, needsReview: false },
      });
      result.rowsDismissed = dismissed.count;

      // Rows must be updated first: the `none` filters below see them as resolved.
      const reverted = await tx.knowledgeEntry.updateMany({
        where: {
          id: { in: [...new Set(toDismiss.flatMap((r) => [r.entryAId, r.entryBId]))] },
          validationStatus: { in: ['conflict', 'validated'] },
          forgettingStage: { not: 'archived' },
          contradictions: { none: { resolution: null } },
          contradictedBy: { none: { resolution: null } },
        },
        data: { validationStatus: 'pending' },
      });
      result.entriesReverted = reverted.count;
    }

    return { result, previous };
  });

  // The overwritten resolution values vanish from the table, so log them.
  if (result.rowsDismissed > 0 || result.datesFilled > 0) {
    log.info(
      { ...result, previousResolutions: previous },
      '[contradiction-negative-cleanup] Cleaned up rows that deny the contradiction',
    );
  }
  return result;
}

/**
 * Dismiss every stored contradiction whose description denies it. A failure
 * leaves finished chunks committed; the next run picks up the rest.
 *
 * @param options.chunkSize - Rows per transaction. / 1トランザクションの行数
 * @returns Total counts changed. / 変更件数の合計
 * @throws When a read or transaction fails. / 読み取りか更新に失敗した場合
 */
export async function cleanupNegativeContradictions(options?: {
  chunkSize?: number;
}): Promise<NegativeCleanupResult> {
  const chunkSize = options?.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const candidates = await prisma.knowledgeContradiction.findMany({
    where: { OR: NEGATION_PHRASES.map((phrase) => ({ description: { contains: phrase } })) },
    select: { id: true },
    orderBy: { id: 'asc' },
  });

  const total: NegativeCleanupResult = { rowsDismissed: 0, datesFilled: 0, entriesReverted: 0 };
  for (let i = 0; i < candidates.length; i += chunkSize) {
    const chunk = await cleanupChunk(candidates.slice(i, i + chunkSize).map((c) => c.id));
    total.rowsDismissed += chunk.rowsDismissed;
    total.datesFilled += chunk.datesFilled;
    total.entriesReverted += chunk.entriesReverted;
  }
  return total;
}
