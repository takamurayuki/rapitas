/**
 * abandoned-run
 *
 * What happens when the phase timeout gives up on a run (task 1789): mark the
 * run, its publications and its ledger registrations, and keep the task counted
 * whenever a publication of it is running. Not responsible for stopping processes,
 * nor for the restart count itself (see restart-snapshot).
 */
import type { ActiveExecutionEntry } from '../../../agents/resumable-execution/current-active-task-ids';
import {
  abandonPublications,
  hasTrackedPublication,
  type RunScope,
} from '../../../workflow/publish/publication-activity';
// NOTE: Namespace import — tests mock this module partially, and a named import of a
// missing export would stop the whole test file from loading.
import * as verifyInFlight from '../../../workflow/verify-completion-inflight';
import { abandonExecutions, registerExecutionHold } from '../execution-ledger';

/**
 * Whether the task has publication work (review, commit, push, PR) in progress.
 *
 * @param taskId - Task to check / 対象タスクID
 * @returns True while any is running / 実行中なら true
 */
export function isPublicationRunning(taskId: number): boolean {
  return hasTrackedPublication(taskId) || verifyInFlight.hasVerifyCompletionInFlight(taskId);
}

/**
 * Give up on a timed-out run. Everything here is synchronous, so no publication
 * or retry can slip in between the marks and the hold. The hold is added even
 * with nothing publishing yet: work left behind can start one later.
 *
 * @param taskId - Task whose phase timed out / 時間切れになったタスクID
 * @param scope - Scope the run was started in / 実行を開始したスコープ
 */
export function abandonTimedOutRun(taskId: number, scope: RunScope): void {
  const now = Date.now();
  scope.abandon();
  abandonPublications(taskId);
  abandonExecutions(taskId, now);
  registerExecutionHold(taskId, () => isPublicationRunning(taskId), now);
}

/**
 * Whether a counted entry belongs wholly to the abandoned run. A source without
 * a time, or registered later (a retry), keeps it from being treated so.
 *
 * @param entry - Counted entry / 数えている登録
 * @param abandonedAt - When the task was abandoned, null if it was not / 放棄時刻
 * @returns True when every source predates the abandonment / 全 source が放棄以前なら true
 */
export function isAbandonedEntry(entry: ActiveExecutionEntry, abandonedAt: number | null): boolean {
  if (abandonedAt === null || entry.sources.length === 0) return false;
  return entry.sources.every(
    ({ registeredAt }) => registeredAt !== null && Date.parse(registeredAt) <= abandonedAt,
  );
}
