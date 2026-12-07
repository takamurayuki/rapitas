/**
 * verification-job-begin
 *
 * The fast part of a verification job: load the inputs, refuse a worktree
 * swollen by an uncommitted merge, fingerprint it, mint a runId and persist the
 * start event. Split out of verification-job-runner.ts (300-line limit); does
 * not run the gate.
 */
import { randomUUID } from 'crypto';
import { createLogger } from '../../config/logger';
import { runGitCommand } from '../github/git-exec';
import {
  buildCacheInputs,
  computeVerificationCacheKey,
  type VerificationCacheInputs,
} from './verification-cache-key';
import {
  recordJobStart,
  recordJobFinish,
  type VerificationJobContext,
} from './verification-job-store';
import { getActivityStore } from './self-verification-activity';
import { pinMeasurement } from './verification-job-inflight';
import { captureContentSnapshot } from './implementation-summary/verification-view/content-snapshot';
import { inspectUncommittedMerge } from './verification-merge-guard';
import { VerificationRefusedError } from './verification-refusal';

const log = createLogger('services:workflow:verification-job-runner');

/**
 * Write a marker without ever failing the job: a lost marker only means a
 * watchdog may stop waiting early, which is the pre-1582 behaviour.
 *
 * @param action - Marker name for the log. / 記録名
 * @param fn - The write. / 書き込み
 */
export function safeMark(action: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    log.warn({ err, action }, '[self-verification] activity marker write failed');
  }
}

/** Fast-path result of starting a verification job — everything the POST handler awaits. */
export interface BeginVerificationRunResult {
  runId: string;
  cacheInputsBefore: VerificationCacheInputs;
  keyBefore: string | null;
}

async function jobContext(
  taskId: number,
  worktreePath: string,
  changedFileCount: number | null,
): Promise<VerificationJobContext> {
  const revision = (
    await runGitCommand(['rev-parse', 'HEAD'], worktreePath, {
      timeoutMs: 5_000,
      skipLog: true,
    }).catch(() => '')
  ).trim();
  return {
    operation: `POST /workflow/tasks/${taskId}/run-verification`,
    worktreePath,
    revision: revision || null,
    // Omitted when unknown, so it is never read as "0 files".
    ...(changedFileCount === null ? {} : { changedFileCount }),
  };
}

/** Record the refusal as a failed job, so the status GET and the self-check show why. */
async function refuse(
  taskId: number,
  worktreePath: string,
  reason: string,
  changedFileCount: number | null,
): Promise<never> {
  const runId = randomUUID();
  try {
    await recordJobStart(
      taskId,
      runId,
      null,
      await jobContext(taskId, worktreePath, changedFileCount),
    );
    await recordJobFinish(taskId, runId, { status: 'failed', error: reason, durationMs: 0 });
  } catch (err) {
    // Still refused below: a lost record must not turn into a measurement.
    log.warn({ err, taskId, runId }, '[self-verification] failed to record the refusal');
  }
  log.warn({ taskId, runId, changedFileCount }, '[self-verification] refused: uncommitted merge');
  throw new VerificationRefusedError(reason, runId, changedFileCount);
}

/**
 * Fingerprint the worktree, mint a runId, and persist the start event. This
 * is the ONLY part of a verification job the POST handler awaits — it must
 * stay fast (no gate execution) so the response returns well within
 * `index.ts`'s `idleTimeout: 30`.
 *
 * @param taskId - Task to verify. / 対象タスクID
 * @param worktreePath - Task's agent worktree. / worktreeパス
 * @returns The new job's runId and the inputs/fingerprint captured at start time. / 起動結果
 * @throws {VerificationRefusedError} When a merge is left uncommitted. / 取り込みが未コミット
 */
export async function beginVerificationRun(
  taskId: number,
  worktreePath: string,
): Promise<BeginVerificationRunResult> {
  const cacheInputsBefore = await buildCacheInputs(taskId, worktreePath);
  const { refusal, changedFileCount } = await inspectUncommittedMerge(
    worktreePath,
    cacheInputsBefore.preferredBaseBranch,
  );
  if (refusal) await refuse(taskId, worktreePath, refusal, changedFileCount);
  const keyBefore = await computeVerificationCacheKey(cacheInputsBefore);
  pinMeasurement(cacheInputsBefore, taskId, keyBefore);
  // NOTE: Taken right after the fingerprint: a later edit makes the finish
  // fingerprint differ, so the run ends up unverifiable.
  const contentSnapshot = await captureContentSnapshot(
    worktreePath,
    cacheInputsBefore.preferredBaseBranch,
  );
  const runId = randomUUID();
  await recordJobStart(taskId, runId, keyBefore, {
    ...(await jobContext(taskId, worktreePath, changedFileCount)),
    contentSnapshot,
  });
  // NOTE: Lets agent watchdogs in any process see the run (task 1582) — the
  // waiting CLI prints nothing while the gate runs and was killed as hung.
  safeMark('start', () => getActivityStore().markStarted({ runId, taskId, worktreePath }));
  return { runId, cacheInputsBefore, keyBefore };
}
