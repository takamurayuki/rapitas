/**
 * verifier-completion-check
 *
 * The single "may this task be completed / landed now?" check for every
 * automatic path that completes a task outside the verify.md save gates
 * themselves — the runner's landed-PR recovery, the merge watcher's merge /
 * CI-green completion and merged-PR recovery, the blocked-task PR retry and
 * evidence correction, the split parent's finalization, publication after a
 * human override, the status sync after a run and the post-execution review's
 * completion write. Not responsible for judging the verifier
 * (verifier-eligibility does that) or for the completion write.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { overrideTargetDrift, parseHoldMetadata, readOverrideTarget } from './review-hold-records';
import { hasUnresolvedLateFailVerify } from './late-fail-verify/state';
import { isPublishWaitOpen } from './github-outage/publish-wait-records';
import { isOverrideAwaitingVerifierRun } from './publish/override/override-publish-claim';
import { readResolutionBaseline } from './publish/override/resolution-baseline';

const log = createLogger('workflow:verifier-completion-check');

/** Which completion path is asking, for the hold record. */
export type CompletionCheckSource =
  | 'runner_recovery'
  | 'merge_watcher'
  | 'merge_recovery'
  | 'blocked_pr_retry'
  | 'blocked_evidence'
  | 'subtask_parent'
  | 'override_publish'
  | 'status_sync'
  | 'post_execution_review';

/**
 * Whether a resolution record is a human override of an ineligible-verifier
 * hold that still covers the task as it is now: the verify.md version,
 * publish worktree and git tree the override was bound to must all be current.
 * An override recorded without that binding is not honoured.
 */
async function overrideStillCovers(
  taskId: number,
  source: CompletionCheckSource,
  raw: unknown,
): Promise<boolean> {
  const meta = parseHoldMetadata(raw);
  if (meta.action !== 'override' || meta.holdReason !== 'ineligible_verifier') return false;
  const target = readOverrideTarget(meta);
  const drift = target
    ? await overrideTargetDrift(taskId, target)
    : '上書きの対象が記録されていません';
  if (drift) {
    log.warn(
      { taskId, source, drift },
      '[completion-check] Verifier override no longer covers this task — judging again',
    );
    return false;
  }
  return true;
}

/**
 * Whether the newest verify verdict is confirmed to come from an eligible
 * verifier (or no verifier run exists), judged again now that the run has
 * ended. Refuses, in this order:
 *  - an open deferral (the newest verify save withheld completion because the
 *    model was not reported; that save skipped commit/PR);
 *  - a current review hold (without a second hold write — tick-driven callers
 *    ask every minute). The current hold wins over any earlier override;
 *  - an unresolved late verification failure (task 1663);
 *  - an override publication that has not judged the verifier yet (task 1845):
 *    completion only — the hold write itself is guarded in review-hold.ts;
 *  - an open publication wait (task 1732), except for the paths that publish first;
 *  - then, unless the newest record is a human override of the ineligible-
 *    verifier hold whose bound target is still current, a verifier that is
 *    not confirmed eligible (held for a human, best-effort).
 * A failure to read the verify records, the current hold, the override target
 * or the verifier run refuses.
 *
 * @param taskId - Task about to be completed / 完了させようとしているタスクID
 * @param source - Completion path asking / 問い合わせ元の完了経路
 * @param opts.fromStatus - Workflow status the caller observed, for the hold CAS (default verify_done) / 呼び出し元が見た状態
 * @returns True only when completion may proceed / 完了してよい場合のみ true
 */
export async function verifierConfirmedForCompletion(
  taskId: number,
  source: CompletionCheckSource,
  opts: { fromStatus?: string } = {},
): Promise<boolean> {
  // Taken first: a resolution that lands during this inquiry outranks it.
  const baseline = await readResolutionBaseline(taskId);
  try {
    const {
      VERIFIER_ELIGIBILITY_DEFERRED_CAUSE,
      VERIFIER_ELIGIBILITY_SETTLED_CAUSE,
      holdIfVerifierIneligible,
    } = await import('./verifier-eligibility');
    const { REVIEW_HOLD_CAUSE, REVIEW_HOLD_RESOLVED_CAUSE, probeReviewHold } =
      await import('./review-hold');
    // NOTE: Hold creations are part of the search — a re-hold written after an
    // override (publication's binding mismatch) makes that override stale.
    const latest = await prisma.workflowTransition.findFirst({
      where: {
        taskId,
        cause: {
          in: [
            'file_saved:verify',
            VERIFIER_ELIGIBILITY_DEFERRED_CAUSE,
            // NOTE: newer than the deferral it settles, so it unblocks completion (#1553).
            VERIFIER_ELIGIBILITY_SETTLED_CAUSE,
            REVIEW_HOLD_CAUSE,
            REVIEW_HOLD_RESOLVED_CAUSE,
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, metadata: true },
    });
    if (latest?.cause === VERIFIER_ELIGIBILITY_DEFERRED_CAUSE) {
      log.warn(
        { taskId, source },
        '[completion-check] Verify completion still deferred — refusing',
      );
      return false;
    }
    // NOTE: probeReviewHold, not readReviewHold — the latter folds a failed
    // read into "not held", which let a bound override complete a task whose
    // current hold could not be checked (G2 routing1 re-review 5).
    const hold = await probeReviewHold(taskId);
    if (hold.state !== 'clear') {
      if (hold.state === 'unknown') {
        log.warn({ taskId, source }, '[completion-check] Review hold unreadable — refusing');
      }
      return false;
    }
    if (await hasUnresolvedLateFailVerify(taskId)) {
      log.warn({ taskId, source }, '[completion-check] Late verify failure unresolved — refusing');
      return false;
    }
    if (source !== 'override_publish' && isOverrideAwaitingVerifierRun(taskId)) {
      log.warn({ taskId, source }, '[completion-check] Override awaits the verifier — refusing');
      return false;
    }
    const publishesFirst = source === 'blocked_pr_retry' || source === 'override_publish';
    if (!publishesFirst && (await isPublishWaitOpen(prisma, taskId))) {
      log.warn({ taskId, source }, '[completion-check] Publication outstanding — refusing');
      return false;
    }
    if (
      latest?.cause === REVIEW_HOLD_RESOLVED_CAUSE &&
      (await overrideStillCovers(taskId, source, latest.metadata))
    ) {
      return true;
    }
    const gate = await holdIfVerifierIneligible({
      taskId,
      source,
      phase: 'after_run',
      baseline,
      ...(opts.fromStatus ? { fromStatus: opts.fromStatus } : {}),
    });
    if (gate.outcome === 'ok') return true;
    log.warn(
      { taskId, source, outcome: gate.outcome, status: gate.judgement.status },
      '[completion-check] Verifier not confirmed eligible — refusing completion',
    );
    return false;
  } catch (err) {
    log.warn({ err, taskId, source }, '[completion-check] Eligibility re-check failed — refusing');
    return false;
  }
}
