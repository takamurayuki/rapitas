/**
 * verifier-run-end-wait
 *
 * Waits, bounded, for the verifier run to end before an override publication
 * judges its model: the run writes `modelName` only when it ends, so judging a
 * live run reads "unconfirmed" (task 1845). Records the wait on the timeline.
 * Not responsible for judging the verifier — every result but `moved` leads to
 * the ordinary completion check.
 */
import { createLogger } from '../../../../config/logger';
import { recordTransition } from '../../transition-recorder';
import { readLatestReviewRun } from '../../verifier-latest-run';
import { HTTP_VERIFY_REVIEW_MAX_WAIT_MS } from '../../verify-review-pending';

const log = createLogger('workflow:verifier-run-end-wait');

/** Transition causes of the wait; the completion check does not read them. */
export const VERIFIER_WAIT_STARTED_CAUSE = 'review_override_verifier_wait_started';
export const VERIFIER_WAIT_ENDED_CAUSE = 'review_override_verifier_wait_ended';

/**
 * Same set as verifier-eligibility's (pinned by a test). Not imported: tests
 * that partially mock that module would lose the export.
 */
export const LIVE_VERIFIER_RUN_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'running',
  'waiting_for_input',
]);

const POLL_MS = 5_000;
/** One failed read must not bring the defect back; a dead database must not wait 30 minutes. */
const MAX_CONSECUTIVE_READ_FAILURES = 3;

/** Clock and limits, injectable by tests. */
export interface VerifierRunWaitTiming {
  maxMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** How the wait ended. `moved` = the task changed meanwhile: do not publish. */
export type VerifierRunWaitResult = 'not_waited' | 'ended' | 'timed_out' | 'unreadable' | 'moved';

async function isRunUnreported(taskId: number): Promise<boolean> {
  const run = await readLatestReviewRun(taskId);
  return !!run && !run.modelName?.trim() && LIVE_VERIFIER_RUN_STATUSES.has(run.status ?? '');
}

async function readTaskState(taskId: number) {
  const { prisma } = await import('../../../../config/database');
  return prisma.task.findUnique({
    where: { id: taskId },
    select: { workflowStatus: true, haltReason: true, status: true },
  });
}

async function recordWait(taskId: number, cause: string, metadata: Record<string, unknown>) {
  await recordTransition({
    taskId,
    fromStatus: 'verify_done',
    toStatus: 'verify_done',
    actor: 'system',
    cause,
    phase: 'verify',
    metadata,
  }).catch((err: unknown) => log.warn({ err, taskId, cause }, '[verifier-wait] Record failed'));
}

/**
 * Wait until the newest verifier run reported its model or ended.
 *
 * @param taskId - Overridden task at verify_done / 上書きされたタスク
 * @param timing - Limits and clock / 上限と時計
 * @returns How it ended / 待ちの結果
 */
export async function waitForVerifierRunEnd(
  taskId: number,
  timing: VerifierRunWaitTiming = {},
): Promise<VerifierRunWaitResult> {
  const maxMs = timing.maxMs ?? HTTP_VERIFY_REVIEW_MAX_WAIT_MS;
  const pollMs = timing.pollMs ?? POLL_MS;
  const now = timing.now ?? Date.now;
  const sleep = timing.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // Unreadable on the first look: do not wait, the completion check refuses what it cannot read.
  if (!(await isRunUnreported(taskId).catch(() => false))) return 'not_waited';

  const startedAt = now();
  log.info({ taskId, maxMs }, '[verifier-wait] Verifier run still live — waiting for its model');
  await recordWait(taskId, VERIFIER_WAIT_STARTED_CAUSE, {
    reason: '検証役の実行が終わっておらず、実際のモデルが未報告のため終了を待つ',
    maxMs,
  });
  const result = await poll(taskId, { maxMs, pollMs, now, sleep }, startedAt);
  const waitedMs = now() - startedAt;
  log.info({ taskId, result, waitedMs }, '[verifier-wait] Wait ended');
  await recordWait(taskId, VERIFIER_WAIT_ENDED_CAUSE, { outcome: result, waitedMs });
  return result;
}

async function poll(
  taskId: number,
  timing: Required<VerifierRunWaitTiming>,
  startedAt: number,
): Promise<VerifierRunWaitResult> {
  const { maxMs, pollMs, now, sleep } = timing;
  let initialStatus: string | undefined;
  let failures = 0;
  for (let first = true; ; first = false) {
    // The first pass only takes the task's baseline, before any sleep.
    if (!first) await sleep(Math.max(0, Math.min(pollMs, maxMs - (now() - startedAt))));
    try {
      // Run before task: a cancel that landed before the run ended is still seen.
      const unreported = first || (await isRunUnreported(taskId));
      const task = await readTaskState(taskId);
      initialStatus ??= task?.status;
      if (task?.workflowStatus !== 'verify_done' || task.haltReason) return 'moved';
      if (task.status !== initialStatus) return 'moved';
      if (!unreported) return 'ended';
      failures = 0;
    } catch (err) {
      log.warn({ err, taskId }, '[verifier-wait] Read failed while waiting');
      failures += 1;
      if (failures >= MAX_CONSECUTIVE_READ_FAILURES) return 'unreadable';
    }
    if (now() - startedAt >= maxMs) return 'timed_out';
  }
}
