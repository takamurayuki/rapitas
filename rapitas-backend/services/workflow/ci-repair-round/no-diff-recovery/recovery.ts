/**
 * ci-repair-round / no-diff-recovery / recovery
 *
 * When a CI-repair round has nothing to change, update the PR branch (head
 * behind its base) or re-run the failed jobs (head up to date) once per head
 * SHA and at most three times per task, then hand the task back to the
 * AutoMergeWatcher. Not responsible for what the callers do when nothing was
 * recovered (they keep their previous behaviour).
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../../config/logger';
import type { PrCheck } from '../../auto-merge-checks';
import type { RecordTransitionInput } from '../../transition-recorder';
import { withTaskLifecycleLock } from '../../task-lifecycle-lock';
import type { CiRepairRoundRecord } from '../round-state';
import type { GitRunner, PublishTarget } from '../publish-target';
import {
  CI_NO_DIFF_FAILED_CAUSE,
  CI_NO_DIFF_RERUN_CAUSE,
  CI_NO_DIFF_UPDATE_CAUSE,
  MAX_NO_DIFF_RECOVERIES_PER_TASK,
  NO_DIFF_RECOVERY_SOURCE,
  RERUN_SPENDING_CAUSES,
  UPDATE_SPENDING_CAUSES,
  countTaskRecoveries,
  hasLiveRecoveryHold,
  jobIdOf,
  recoveryMeta,
  roundReservation,
  spentForHead,
  type RecoveryRow,
} from './records';
import { loadDefaultRecoveryDeps } from './recovery-default-deps';

const log = createLogger('workflow:ci-no-diff-recovery');

const HOLDABLE_TASK_STATUSES = ['todo', 'in-progress', 'in_progress'];

/** Everything the recovery reads or does — injectable so tests never reach GitHub or the DB. */
export interface RecoveryDeps {
  readRound(taskId: number): Promise<CiRepairRoundRecord | null>;
  isCancelled(taskId: number): Promise<boolean>;
  readTask(taskId: number): Promise<{ status: string; workflowStatus: string | null } | null>;
  readHistory(taskId: number): Promise<RecoveryRow[] | null>;
  resolveTarget(taskId: number): Promise<PublishTarget | null>;
  listChanges(cwd: string): Promise<string[] | null>;
  git: GitRunner;
  readPrHead(cwd: string, prNumber: number): Promise<string | null>;
  /** Failed (not cancelled) blocking checks; null when unreadable. */
  readFailedChecks(cwd: string, prNumber: number): Promise<PrCheck[] | null>;
  readBehindBy(cwd: string, base: string, headSha: string): Promise<number | null>;
  readRun(cwd: string, runId: string): Promise<{ headSha: string; status: string } | null>;
  rerunRun(cwd: string, runId: string): Promise<boolean>;
  updateBranch(cwd: string, prNumber: number): Promise<boolean>;
  record(input: RecordTransitionInput): Promise<void>;
  hold(p: {
    taskId: number;
    fromStatus: string | null;
    source: string;
    metadata: Record<string, unknown>;
  }): Promise<boolean>;
}

/** What the recovery did. `recovered: false` means the caller carries on as before. */
export interface RecoveryResult {
  recovered: boolean;
  action?: 'rerun' | 'update' | 'hold_only';
  reason?: string;
}

const no = (reason: string): RecoveryResult => ({ recovered: false, reason });

function holdTask(
  d: RecoveryDeps,
  taskId: number,
  fromStatus: string | null,
  attemptId: unknown,
): Promise<boolean> {
  return d.hold({
    taskId,
    fromStatus,
    source: NO_DIFF_RECOVERY_SOURCE,
    metadata: { attemptId },
  });
}

/** True when the worktree and the PR head hold nothing the failed head did not. */
async function hasNoDiff(
  d: RecoveryDeps,
  target: PublishTarget,
  failedHead: string,
): Promise<boolean> {
  const { cwd, branch, prNumber } = target;
  const onBranch = (await d.git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim();
  if (onBranch !== branch) return false;
  const changes = await d.listChanges(cwd);
  if (changes == null || changes.length > 0) return false;
  await d.git(['fetch', 'origin', branch], cwd);
  // Counts local commits on top of the failed head; a stale HEAD (after update-branch) is 0.
  const ahead = (await d.git(['rev-list', '--count', `${failedHead}..HEAD`], cwd)).trim();
  return ahead === '0' && (await d.readPrHead(cwd, prNumber)) === failedHead;
}

async function recoverLocked(taskId: number, d: RecoveryDeps): Promise<RecoveryResult> {
  const round = await d.readRound(taskId);
  const head = round?.failedHeadSha;
  if (!round?.inRound || !head) return no('not in a CI-repair round');
  if (await d.isCancelled(taskId)) return no('stopped');
  const task = await d.readTask(taskId);
  if (!task || !HOLDABLE_TASK_STATUSES.includes(task.status)) return no('task is not active');
  const history = await d.readHistory(taskId);
  if (!history) return no('history unreadable');

  // A restart between the reservation and the hold: finish the hold, never repeat gh.
  const reserved = roundReservation(history);
  if (reserved) {
    const held = await holdTask(d, taskId, task.workflowStatus, recoveryMeta(reserved).attemptId);
    return held ? { recovered: true, action: 'hold_only' } : no('hold refused');
  }
  if (countTaskRecoveries(history) >= MAX_NO_DIFF_RECOVERIES_PER_TASK) return no('task cap');

  const target = await d.resolveTarget(taskId);
  if (!target) return no('no open PR/worktree');
  const { cwd, prNumber } = target;
  if (!(await hasNoDiff(d, target, head))) return no('there is a diff');
  const failed = await d.readFailedChecks(cwd, prNumber);
  if (!failed || failed.length === 0) return no('no failed blocking check');
  const behindBy = await d.readBehindBy(cwd, target.baseBranch, head);
  if (behindBy == null) return no('base comparison unreadable');

  const action = behindBy > 0 ? 'update' : 'rerun';
  const spending = action === 'update' ? UPDATE_SPENDING_CAUSES : RERUN_SPENDING_CAUSES;
  if (spentForHead(history, spending, head)) return no(`${action} already spent for this head`);

  const runIds = [
    ...new Set(failed.flatMap((c) => c.link?.match(/\/actions\/runs\/(\d+)/)?.[1] ?? [])),
  ];
  const jobIds = failed.flatMap((c) => jobIdOf(c.link) ?? []);
  if (action === 'rerun') {
    if (jobIds.length !== failed.length) return no('a failed check is not an Actions job');
    for (const runId of runIds) {
      const run = await d.readRun(cwd, runId);
      if (!run || run.headSha !== head || run.status !== 'completed') {
        return no(`run ${runId} cannot be re-run`);
      }
    }
  }
  // Closing re-check right before acting: a stop or a push during the lookups wins.
  if (await d.isCancelled(taskId)) return no('stopped');
  if ((await d.readPrHead(cwd, prNumber)) !== head) return no('PR head moved');

  const attemptId = randomUUID();
  const cause = action === 'update' ? CI_NO_DIFF_UPDATE_CAUSE : CI_NO_DIFF_RERUN_CAUSE;
  const status = task.workflowStatus ?? 'in_progress';
  const row = (rowCause: string, metadata: Record<string, unknown>): RecordTransitionInput => ({
    taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: rowCause,
    phase: 'implement',
    metadata,
  });
  const repair = [...history]
    .filter((r) => r.cause === 'ci_repair')
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  // NOTE: Booked BEFORE gh: recordTransition swallows write errors and a restart can land
  // between the two, and either would let the same head be acted on twice.
  await d.record(
    row(cause, {
      headSha: head,
      failedChecks: failed.map((c) => c.name),
      repairFailedChecks: repair ? (recoveryMeta(repair).failedChecks ?? []) : [],
      runIds,
      jobIds,
      prNumber,
      behindBy,
      attemptId,
    }),
  );
  const booked = await d.readHistory(taskId);
  if (!booked?.some((r) => recoveryMeta(r).attemptId === attemptId)) {
    return no('reservation not confirmed');
  }

  let accepted = false;
  if (action === 'update') {
    accepted = await d.updateBranch(cwd, prNumber);
  } else {
    for (const runId of runIds) {
      if (await d.rerunRun(cwd, runId)) accepted = true;
    }
  }
  if (!accepted) {
    await d.record(row(CI_NO_DIFF_FAILED_CAUSE, { headSha: head, attemptId, action }));
    return no('gh refused');
  }
  if (!(await holdTask(d, taskId, task.workflowStatus, attemptId))) return no('hold refused');
  log.info({ taskId, prNumber, headSha: head, action, runIds }, '[ci-no-diff] recovered');
  return { recovered: true, action };
}

/**
 * Try to recover a no-diff CI-repair round. Serialized per task; never throws.
 *
 * @param taskId - Task id / タスクID
 * @param injected - Deps override (tests) / 依存の差し替え
 * @returns Whether the task was recovered and held for the merge / 回復して保留にしたか
 */
export async function recoverCiNoDiff(
  taskId: number,
  injected?: RecoveryDeps,
): Promise<RecoveryResult> {
  try {
    const d = injected ?? (await loadDefaultRecoveryDeps());
    const result = await withTaskLifecycleLock(taskId, () => recoverLocked(taskId, d));
    if (!result.recovered) {
      log.info({ taskId, reason: result.reason }, '[ci-no-diff] not recovered');
    }
    return result;
  } catch (err) {
    log.warn({ err, taskId }, '[ci-no-diff] recovery failed — keeping the previous behaviour');
    return no('error');
  }
}

/**
 * Re-assert the merge hold of an already recovered round, so a transition
 * written after it (the implementer's epilogue) does not hide the CI wait from
 * the runner. Never throws.
 *
 * @param taskId - Task id / タスクID
 * @param injected - Deps override (tests) / 依存の差し替え
 * @returns True when the task is held for a recovery / 回復の保留中なら true
 */
export async function resumeRecoveryHold(
  taskId: number,
  injected?: RecoveryDeps,
): Promise<boolean> {
  try {
    const d = injected ?? (await loadDefaultRecoveryDeps());
    return await withTaskLifecycleLock(taskId, async () => {
      const history = await d.readHistory(taskId);
      if (!history || !hasLiveRecoveryHold(history)) return false;
      const task = await d.readTask(taskId);
      if (task?.workflowStatus !== 'verify_done') return false;
      if (await d.isCancelled(taskId)) return false;
      const attemptId = recoveryMeta(roundReservation(history)!).attemptId;
      return holdTask(d, taskId, 'verify_done', attemptId);
    });
  } catch (err) {
    log.warn({ err, taskId }, '[ci-no-diff] could not re-assert the recovery hold');
    return false;
  }
}
