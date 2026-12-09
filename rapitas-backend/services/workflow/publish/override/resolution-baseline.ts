/**
 * resolution-baseline
 *
 * The newest hold resolution an eligibility inquiry started from, identified by
 * its record id (always increasing, unlike a timestamp). Taken when the inquiry
 * starts and handed to the hold's write point; the judgement itself is
 * override-hold-guard.ts, not here.
 */
import { createLogger } from '../../../../config/logger';

const log = createLogger('workflow:resolution-baseline');

/** `resolvedId` 0 means no resolution existed yet. */
export type ResolutionBaseline =
  | { readable: true; resolvedId: number; action: string | null }
  | { readable: false };

/**
 * Read the task's newest hold resolution. Never throws.
 *
 * @param taskId - Task being inquired about / 照会対象のタスク
 * @returns The baseline; unreadable when the read or the id fails / 基準値（読めなければ readable: false）
 */
export async function readResolutionBaseline(taskId: number): Promise<ResolutionBaseline> {
  try {
    const { prisma } = await import('../../../../config/database');
    const { REVIEW_HOLD_RESOLVED_CAUSE } = await import('../../review-hold-state');
    const { parseHoldMetadata } = await import('../../review-hold-records');
    const row = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: REVIEW_HOLD_RESOLVED_CAUSE },
      orderBy: { id: 'desc' },
      select: { id: true, metadata: true },
    });
    if (!row) return { readable: true, resolvedId: 0, action: null };
    if (typeof row.id !== 'number') return { readable: false };
    const { action } = parseHoldMetadata(row.metadata);
    return {
      readable: true,
      resolvedId: row.id,
      action: typeof action === 'string' ? action : null,
    };
  } catch (err) {
    log.warn({ err, taskId }, '[resolution-baseline] Resolution unreadable');
    return { readable: false };
  }
}
