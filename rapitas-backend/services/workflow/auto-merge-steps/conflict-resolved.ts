/**
 * auto-merge conflict-resolved step
 *
 * Writes the "back to waiting for the required merge" record once a PR whose conflict was filed is
 * no longer conflicted. NOT responsible for filing conflicts (conflict.ts) or for the CI-wait
 * predicate itself (awaiting-ci-lookup.ts) — it only adds the record that predicate reads.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { readHeadSha, readMergeState } from '../auto-merge-checks';
import { AWAITING_REQUIRED_MERGE_CAUSE } from '../awaiting-ci';
import { NOT_CI_WAIT_SKIPPED } from '../record-only-causes';
import { recordTransition, type RecordTransitionInput } from '../transition-recorder';

const log = createLogger('workflow:auto-merge-watcher');

const CONFLICT_FILED_CAUSE = 'auto_merge_conflict_filed';

/** Injectable dependencies (tests replace them; production uses the real ones). */
export interface ConflictResolvedDeps {
  db: {
    task: {
      findUnique: (q: {
        where: { id: number };
        select: { workflowStatus: true; haltReason: true };
      }) => Promise<{ workflowStatus: string | null; haltReason: string | null } | null>;
    };
    workflowTransition: {
      findFirst: (q: {
        where: { taskId: number } & typeof NOT_CI_WAIT_SKIPPED;
        orderBy: Array<{ createdAt: 'desc' } | { id: 'desc' }>;
        select: { cause: true };
      }) => Promise<{ cause: string } | null>;
    };
  };
  readMergeState: (cwd: string, prNumber: number) => Promise<string | null>;
  readHeadSha: (cwd: string, prNumber: number) => Promise<string | null>;
  recordTransition: (input: RecordTransitionInput) => Promise<void>;
}

const defaultDeps = (): ConflictResolvedDeps => ({
  db: prisma as unknown as ConflictResolvedDeps['db'],
  readMergeState,
  readHeadSha,
  recordTransition,
});

/**
 * Record that a task whose PR conflict was filed is waiting for its required merge again.
 *
 * Writes nothing unless the task is a held verify_done task, its newest non-skipped record is the
 * conflict filing, GitHub reads the PR as neither DIRTY, UNKNOWN nor unreadable, and the head SHA
 * is known. Idempotent: afterwards the newest record is the return record, so a later pass stops
 * at the second check. Never throws.
 *
 * @param c - Candidate task and PR. / 対象タスクとPR
 * @param deps - Replaceable dependencies. / 差し替え可能な依存
 * @returns True only when a record was written. / 記録を書いたときだけ true
 */
export async function markConflictResolved(
  c: { taskId: number; prNumber: number; cwd: string },
  deps: ConflictResolvedDeps = defaultDeps(),
): Promise<boolean> {
  try {
    const task = await deps.db.task.findUnique({
      where: { id: c.taskId },
      select: { workflowStatus: true, haltReason: true },
    });
    if (task?.workflowStatus !== 'verify_done' || task.haltReason) return false;
    // NOTE: same filter and order as readTaskAwaitingCi (plus id as tie-break), so "latest" means
    // the same row there and here.
    const latest = await deps.db.workflowTransition.findFirst({
      where: { taskId: c.taskId, ...NOT_CI_WAIT_SKIPPED },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { cause: true },
    });
    // NOTE: dedup is by "newest record is the filing", not by head SHA: a new conflict episode on an
    // unchanged head (base moved) files again and needs its own return record, otherwise the task
    // stays unreadable as CI-waiting. Back-to-back records are impossible: the return record itself
    // is then the newest.
    if (latest?.cause !== CONFLICT_FILED_CAUSE) return false;
    // GitHub is read only for tasks that passed the DB checks above.
    const mergeState = await deps.readMergeState(c.cwd, c.prNumber);
    if (!mergeState || mergeState === 'DIRTY' || mergeState === 'UNKNOWN') return false;
    // Without the head SHA the record would lack what the task asks for: retry next tick.
    const headSha = await deps.readHeadSha(c.cwd, c.prNumber);
    if (!headSha) return false;
    // NOTE: the record moves waitSince (auto-merge-candidates) forward — the CI timeout restarts
    // from the resolution, which is the intended start of the new wait.
    await deps.recordTransition({
      taskId: c.taskId,
      fromStatus: 'verify_done',
      toStatus: 'verify_done',
      actor: 'system',
      cause: AWAITING_REQUIRED_MERGE_CAUSE,
      phase: 'verify',
      metadata: { prNumber: c.prNumber, headSha, source: 'auto_merge_conflict_resolved' },
    });
    log.info(
      { taskId: c.taskId, prNumber: c.prNumber, headSha },
      '[auto-merge] Conflict resolved — task is waiting for the required merge again',
    );
    return true;
  } catch (err) {
    log.warn({ err, taskId: c.taskId }, '[auto-merge] Could not record the resolved conflict');
    return false;
  }
}
