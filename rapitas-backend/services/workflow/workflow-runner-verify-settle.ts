/**
 * workflow-runner-verify-settle
 *
 * Bounded wait for a `verify_done` task's async commit/PR/merge completion to
 * settle, so the runner does not misreport a transient `verify_done` as a
 * failure. Extracted from workflow-runner.ts (file-size split); contains no
 * scheduling or dispatch logic.
 */
import { resolveTaskWorkflowState } from '../task/task-resolver';
import { hasVerifyCompletionInFlight } from './verify-completion-inflight';

/**
 * Landed-PR check + self-heal, loaded lazily so this timing-only module keeps
 * no static DB-writing dependency (runner tests mock `../../config` alone).
 * Any failure yields false — the caller then falls through to `stuck`.
 *
 * A fresh verify-phase rejection (adversarial-review FAIL, bounce,
 * non-convergence cutoff, failed PR creation) vetoes the landed-artifact
 * completion: the jury's verdict owns the task's next step, and a PR merely
 * existing on record must not overrule it (task 755 — jury FAIL immediately
 * followed by settle force-completing from PR #537). Mirrors the same guard
 * already used by the HTTP/CLI epilogue (workflow-cli-executor-verify-gate.ts).
 *
 * @param taskId - Task about to be judged stuck. / stuck 判定直前のタスクID
 * @returns `completed` when the task was completed from landed evidence, `none` when there is
 *   nothing to recover from, `withdraw` when the task waits for its required merge OR that cannot
 *   be determined: the merge watcher is the only completion writer, so the runner leaves the task
 *   and its item alone. / 復旧結果（CI待ちまたは不明なら withdraw）
 */
async function recoverFromLandedArtifact(
  taskId: number,
): Promise<'completed' | 'none' | 'withdraw'> {
  // Task 1568: checked first and fail-closed — a failed import, task read or transition read
  // must never fall through to a second completion writer.
  try {
    const { readTaskAwaitingCi } = await import('./awaiting-ci-lookup');
    if (await readTaskAwaitingCi(taskId)) return 'withdraw';
  } catch {
    return 'withdraw';
  }
  try {
    const { hasFreshVerifyRejection } = await import('./verify-self-repair');
    if (await hasFreshVerifyRejection(taskId).catch(() => false)) return 'none';
    // Task 1585: the stop row can cover that rejection and is itself a reason not to complete.
    const { hasFreshVerificationStop } = await import('./publish/verification-stop-record');
    if (await hasFreshVerificationStop(taskId)) return 'none';
    const { recoverFromLandedArtifact: recover } =
      await import('./verify-settle-artifact-recovery');
    return (await recover(taskId)) ? 'completed' : 'none';
  } catch {
    return 'none';
  }
}

/** The wait's verdict for a recovery attempt: a withdrawal is reported like a CI hand-back. */
async function settleByRecovery(taskId: number): Promise<'completed' | 'stuck' | 'awaiting_ci'> {
  const outcome = await recoverFromLandedArtifact(taskId);
  if (outcome === 'completed') return 'completed';
  return outcome === 'withdraw' ? 'awaiting_ci' : 'stuck';
}

/**
 * Whether THIS queue item is no longer the runner's own (handed back for a CI wait, completed,
 * cancelled, missing, unreadable or, when `claimedAt` is given, taken again). Lazy and
 * fail-closed: when ownership cannot be asked at all (the import or the lookup throws) the runner
 * withdraws too.
 */
async function itemHandedBack(
  itemId: number | undefined,
  claimedAt: Date | null | undefined,
): Promise<boolean> {
  if (itemId === undefined) return false;
  try {
    // Task 1568: ownership, not just "handed back" — a missing row or an unreadable item is not
    // ours either, so the runner stops waiting and leaves the task to the watcher.
    if (claimedAt === undefined) {
      const { isItemStillOwned } = await import('./awaiting-ci-lookup');
      return !(await isItemStillOwned(itemId));
    }
    const { isClaimStillOwned } = await import('./workflow-runner-item-claim');
    return !(await isClaimStillOwned({ itemId, claimedAt }));
  } catch {
    return true;
  }
}

/** Whether the verifier agent is still alive; false on any lookup failure. */
async function verifierStillRunning(taskId: number): Promise<boolean> {
  try {
    const { isVerifierStillRunning } = await import('./verify-settle-live-verifier');
    return await isVerifierStillRunning(taskId);
  } catch {
    return false;
  }
}

// Grace window for a `verify_done` task's async commit/PR/merge completion to
// settle before the runner judges it failed — prevents a transient "blocked"
// flash in the UI while the task is actually completing (observed: verify_done →
// completed took ~20-30s). Override with RAPITAS_VERIFY_SETTLE_MS.
export const VERIFY_SETTLE_TIMEOUT_MS = Number(process.env.RAPITAS_VERIFY_SETTLE_MS) || 60_000;

// Hard cap for the same wait when the commit/PR automation is still registered
// as in-flight. The base window above only bounds the case where nothing is
// running; a live pipeline is given until this cap so slow-but-healthy work
// (network-bound `gh pr create`, large test scopes) is never judged failed.
export const VERIFY_SETTLE_HARD_CAP_MS =
  Number(process.env.RAPITAS_VERIFY_SETTLE_CAP_MS) || 600_000;
export const VERIFY_SETTLE_POLL_MS = 2_000;

/** The slice of the workflow queue the deferred-release path touches. */
export interface DeferrableQueue {
  updateStatus: (
    itemId: number,
    status: 'completed',
    extra: { currentPhase: string; result: string },
  ) => Promise<unknown>;
}

/**
 * Release a verify_done queue item whose PR conflicts and whose resolver task
 * now needs the theme's single slot. The item is marked completed-for-now
 * (phase `awaiting_merge`); the TASK stays verify_done and is completed from
 * the landed PR by the merge watcher once the resolver merges. Task 1053
 * (2026-09-25): the 90-minute merge hold starved resolver #1078 for an hour.
 *
 * @param queue - Workflow queue (updateStatus only). / ワークフローキュー
 * @param itemId - Queue item held for the merge. / merge 待ちのキュー項目
 * @returns False when a guarded writer skipped the write. / 書き込みが省かれたら false
 */
export async function deferVerifyItem(
  queue: DeferrableQueue,
  itemId: number,
  why: 'conflict_resolution_pending' | 'review_hold' = 'conflict_resolution_pending',
): Promise<boolean> {
  const applied = await queue.updateStatus(itemId, 'completed', {
    currentPhase: why === 'review_hold' ? 'awaiting_review' : 'awaiting_merge',
    result: JSON.stringify({
      deferredAt: new Date().toISOString(),
      reason: why,
    }),
  });
  return applied !== false;
}

/**
 * Whether the task is parked for a human review decision (review-hold.ts).
 * Lazy and fail-closed to `false`, like the other settle checks.
 */
async function isUnderReviewHold(taskId: number): Promise<boolean> {
  try {
    const { readReviewHold } = await import('./review-hold');
    return (await readReviewHold(taskId)) !== null;
  } catch {
    return false;
  }
}

/**
 * Wait (bounded) for the post-verify completion automation (commit/PR/merge) to
 * settle a `verify_done` task, so a transient `verify_done` is not misreported as
 * a failure (which flashed a misleading "blocked" in the UI). The automation runs
 * async after verify.md is saved and usually finishes within ~20-30s.
 *
 * @param taskId - The task sitting at verify_done. / verify_done のタスクID
 * @param signal - Abort signal (auto-run stop). / 中断シグナル
 * @param itemId - The runner's queue item. / 実行役のキュー項目ID
 * @param claimedAt - Its startedAt at claim time; a re-claim then ends the wait. / 取得時の startedAt
 * @returns `completed` when it reached completed/done (or was completed here
 *   from a PR already on record), `moved` when it left verify_done for another
 *   phase (e.g. self-repair), `stuck` when it stayed verify_done past the grace
 *   window with no landed evidence (a real, persistent block), `deferred` when
 *   its PR conflicts and a resolver task now needs the slot this wait holds
 *   (the task stays verify_done for the merge watcher), `held` when it is parked
 *   for a human review decision (review-hold.ts). / 判定結果
 */
export async function waitForVerifyCompletion(
  taskId: number,
  signal: AbortSignal,
  itemId?: number,
  claimedAt?: Date | null,
): Promise<'completed' | 'moved' | 'stuck' | 'deferred' | 'held' | 'awaiting_ci'> {
  const deadline = Date.now() + VERIFY_SETTLE_TIMEOUT_MS;
  const hardDeadline = Date.now() + VERIFY_SETTLE_HARD_CAP_MS;
  const mergeDeadline = Date.now() + 90 * 60_000;
  // First check immediately — the automation often completes before this runs.
  for (;;) {
    // Task 1568: ownership BEFORE the task's state. Once the scheduler handed this item back for
    // the CI wait, the item (and the theme's slot) are no longer ours: whatever the task did next
    // — merged by the watcher, sent to repair by ci-self-repair, row gone — completing, advancing
    // or failing it from here would rewrite someone else's item. The runner only stops.
    if (await itemHandedBack(itemId, claimedAt)) return 'awaiting_ci';
    const t = await resolveTaskWorkflowState(taskId);
    if (!t) return settleByRecovery(taskId);
    if (t.workflowStatus === 'completed' || t.status === 'done') return 'completed';
    if (t.workflowStatus !== 'verify_done') return 'moved';
    if (['blocked', 'failed', 'canceling', 'canceled', 'cancelled'].includes(t.status))
      return 'stuck';
    if (signal.aborted) return 'stuck';
    // Task 1766: a runner that re-claimed the item after a restart runs no advance, so nothing
    // else moves it to the CI-wait phase. Asked every pass: the hold may be recorded mid-wait.
    if (itemId !== undefined && claimedAt !== undefined) {
      try {
        const { handOverWaitingItem } = await import('./workflow-runner-wait-handoff');
        await handOverWaitingItem(taskId, { itemId, claimedAt });
      } catch {
        // The wait's verdict must not depend on the hand-over; the next pass retries.
      }
    }
    // Never call a task stuck WHILE its commit/PR automation is still
    // running: that work is unbounded (scoped tests, git push, `gh pr create`
    // over the network), so the fixed window was always a guess. Task 580's
    // pipeline needed 127s, the window expired at 60s, auto-run skipped a
    // task that then created PR #7 — a success parked as blocked. Keep
    // waiting while it is in flight, bounded by a hard cap so a wedged
    // pipeline still fails eventually.
    // NOTE: A verifier that saved verify.md but has not exited counts too: the
    // commit / PR epilogue starts only after it exits, so nothing is in flight
    // yet. Task 1547's Codex verifier exited 110 s after saving and was blocked
    // at the 60 s window before its PR existed (2026-11-25).
    // NOTE: In-flight is asked again after the awaited lookup (task 1678): the epilogue can
    // register and settle the deferral during it, which would read as neither.
    const stillWorking =
      Date.now() < hardDeadline &&
      (hasVerifyCompletionInFlight(taskId) ||
        (await verifierStillRunning(taskId)) ||
        hasVerifyCompletionInFlight(taskId));
    if (!stillWorking && Date.now() >= deadline) {
      const recovery = await import('./verify-settle-artifact-recovery').catch(() => null);
      const pendingMerge = await Promise.resolve(
        recovery &&
          typeof recovery.isAwaitingRequiredMerge === 'function' &&
          recovery.isAwaitingRequiredMerge(taskId),
      ).catch(() => false);
      // A DIRTY PR now has a resolver task queued behind THIS hold: keep
      // waiting and the theme deadlocks until the 90-minute cap (task 1053,
      // 2026-09-25). Hand the slot back; the merge watcher re-merges the PR
      // once the resolver lands and completes the task from the landed PR.
      const conflictPending = await Promise.resolve(
        pendingMerge &&
          recovery &&
          typeof recovery.hasConflictResolutionPending === 'function' &&
          recovery.hasConflictResolutionPending(taskId),
      ).catch(() => false);
      if (conflictPending) return 'deferred';
      // A review hold waits for a human, not for automation: report it as such
      // instead of a stuck/failed item (the task stays verify_done, held).
      if (await isUnderReviewHold(taskId)) return 'held';
      if (!(pendingMerge && Date.now() < mergeDeadline)) {
        // Last check before blocking: the registry is an in-memory inference,
        // but a PR row is a fact. Task 658 (task 660) sat unregistered while
        // its jury deliberated and was blocked 3.5 minutes before PR #458
        // landed — if the evidence of success is already on record, complete
        // the task from it instead of parking a success as blocked. A task
        // with no PR on record still fails here exactly as before.
        return settleByRecovery(taskId);
      }
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, VERIFY_SETTLE_POLL_MS);
      signal.addEventListener('abort', finish, { once: true });
      // A stop may arrive during the asynchronous state/merge checks above.
      if (signal.aborted) finish();
    });
  }
}
