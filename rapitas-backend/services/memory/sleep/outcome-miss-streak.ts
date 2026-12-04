/**
 * outcome-miss-streak
 *
 * Moves an active entry to dormant when its last three uses, on three
 * different tasks, all ended in a bounce or a recurrence. Leaves archived and
 * merged-away entries where they are, and never rewrites content.
 */
import { DORMANT_DECAY_CAP, MERGED_INTO_PREFIX } from './sleep-config';
import type { OutcomeClass } from './outcome-collect';
import type { RunSleepTx } from './sleep-db';

/** Consecutive missed tasks that make a streak. */
export const MISS_STREAK = 3;

/** Ledger `triggerSource` prefix of a miss-streak row. */
export const MISS_STREAK_TRIGGER_PREFIX = 'sleep:miss-streak:';

const ROW_RE = /^sleep:outcome:k\d+:t(\d+):(completed|bounced|recurred)$/;

/**
 * Check one entry's latest outcomes and send it to dormant on a streak.
 *
 * @param runTx - Transaction runner. / トランザクション
 * @param entryId - Entry to check. / 対象の知識
 * @returns Whether the entry was moved to dormant now. / dormant にしたか
 */
export async function applyMissStreak(runTx: RunSleepTx, entryId: number): Promise<boolean> {
  return runTx(async (tx) => {
    const rows = await tx.knowledgeReconsolidation.findMany({
      where: { entryId, triggerSource: { startsWith: `sleep:outcome:k${entryId}:` } },
      select: { id: true, triggerSource: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    // Latest row per task carries that task's current (heaviest) class.
    const perTask: Array<{ taskId: number; cls: OutcomeClass }> = [];
    const seen = new Set<number>();
    for (const r of rows) {
      const m = r.triggerSource ? ROW_RE.exec(r.triggerSource) : null;
      if (!m) continue;
      const taskId = Number(m[1]);
      if (seen.has(taskId)) continue;
      seen.add(taskId);
      perTask.push({ taskId, cls: m[2] as OutcomeClass });
    }
    const recent = perTask.slice(0, MISS_STREAK);
    if (recent.length < MISS_STREAK || recent.some((r) => r.cls === 'completed')) return false;

    const trigger = `${MISS_STREAK_TRIGGER_PREFIX}k${entryId}:t${recent[0].taskId}`;
    const already = await tx.knowledgeReconsolidation.findFirst({
      where: { entryId, triggerSource: trigger },
      select: { id: true },
    });
    if (already) return false;

    const entry = await tx.knowledgeEntry.findUnique({
      where: { id: entryId },
      select: { decayScore: true, content: true, workspaceId: true },
    });
    if (!entry) return false;
    // NOTE: conditional so an entry archived or merged away meanwhile is never
    // lifted back to dormant (it would become recallable at a higher weight).
    const moved = await tx.knowledgeEntry.updateMany({
      where: {
        id: entryId,
        forgettingStage: 'active',
        validationStatus: { not: 'rejected' },
        OR: [
          { validationMethod: null },
          { NOT: { validationMethod: { startsWith: MERGED_INTO_PREFIX } } },
        ],
      },
      data: {
        forgettingStage: 'dormant',
        decayScore: Math.min(entry.decayScore, DORMANT_DECAY_CAP),
      },
    });
    if (moved.count !== 1) return false;
    await tx.knowledgeReconsolidation.create({
      data: {
        entryId,
        workspaceId: entry.workspaceId,
        predictionError: `直近${MISS_STREAK}件のタスク（${recent.map((r) => `#${r.taskId}`).join('、')}）で使われ、いずれも差し戻しか同じ指摘の再発だったため dormant に回した（本文は変えていない）`,
        errorMagnitude: 0,
        previousContent: entry.content,
        newContent: entry.content,
        triggerSource: trigger,
      },
    });
    return true;
  });
}
