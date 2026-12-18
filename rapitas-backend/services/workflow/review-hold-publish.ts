/**
 * review-hold-publish
 *
 * Commit / PR / merge for a task whose review hold a human overrode. Mirrors
 * the existing in-place publication from `verify_done` (blocked-pr-retry-
 * recovery.ts) and the HTTP pipeline's outcome handling: the verification
 * gate inside performAutoCommitAndPR still decides (a gate failure goes to
 * the bounded repair loop), a missing PR blocks with `verify_pr_not_created`
 * (which the reconciler's PR-only retry already handles), a requested merge or
 * staged completion holds for the watcher, otherwise the task completes.
 * Not responsible for clearing the hold (review-hold-resolve.ts) or for turning
 * the result into the task's next state (publish/publication-settle.ts).
 *
 * The override waives the review hold, not the verifier check: when the verifier
 * run is still live and its model unreported, publication first waits for the
 * run to end (publish/override/verifier-run-end-wait.ts), and it claims the
 * publication so the run's CLI epilogue yields to it.
 *
 * The override is bound to the worktree, verify.md version and diff the human
 * looked at. Publication checks them first, and passes the binding to
 * performAutoCommitAndPR, which checks again right before and after it commits
 * in the worktree it actually uses. Any mismatch, or an identifier that cannot
 * be read, re-parks the task on the review hold instead of publishing.
 * Completion also requires the requested commit to have succeeded and no
 * stop/error from commit/PR, overall or from any single step (PR, merge). A
 * "no change" completion needs a step's own "nothing to publish" report:
 * filesChanged 0 also means "already committed", not "nothing to publish".
 */
import { type ReviewHoldDetails } from './review-hold';
import { verifierConfirmedForCompletion } from './verifier-completion-check';
import { publishBindingDrift, type PublishBinding } from './publish/workflow-auto-commit-binding';
import type { OverridePublisher } from './publish/override-publisher';
import {
  reHoldOverride,
  settlePublication,
  type OverridePublication,
} from './publish/publication-settle';
import { withdrawIfWorktreeChanged } from './no-change-shortcut/completion';
import { claimOverridePublish } from './publish/override/override-publish-claim';
import type { OverridePublishClaimHandle } from './publish/override/override-publish-claim';
import { waitForVerifierRunEnd } from './publish/override/verifier-run-end-wait';
import type { VerifierRunWaitTiming } from './publish/override/verifier-run-end-wait';

export type { OverridePublication } from './publish/publication-settle';

/** The worktree + verify.md version + diff a human override was given for. */
export type OverrideBinding = PublishBinding;

/**
 * Publish an overridden task. Never throws for publication errors.
 *
 * @param taskId - Task at verify_done whose hold was overridden / 上書きされたタスク
 * @param verifyContent - The verify.md body / verify.md 本文
 * @param ctx.binding - Artifact + diff the override covers / 上書きの対象
 * @param ctx.hold - The hold that was overridden (re-parked on mismatch) / 上書きされた保留
 * @param publisher - Commit/PR operations, injected by the route / commit/PR 処理（route から注入）
 * @param timing - Limits of the wait for the verifier run (tests) / 検証役の待ちの上限と時計
 * @returns How it ended / 結果
 */
export async function publishAfterReviewOverride(
  taskId: number,
  verifyContent: string,
  ctx: { binding: OverrideBinding; hold: ReviewHoldDetails },
  publisher: OverridePublisher,
  timing?: VerifierRunWaitTiming,
): Promise<OverridePublication> {
  // Claimed before the first await, so the epilogue cannot slip in between.
  const claim = claimOverridePublish(taskId);
  try {
    return await publishClaimed(taskId, verifyContent, ctx, publisher, claim, timing);
  } finally {
    claim.settle();
  }
}

async function publishClaimed(
  taskId: number,
  verifyContent: string,
  ctx: { binding: OverrideBinding; hold: ReviewHoldDetails },
  publisher: OverridePublisher,
  claim: OverridePublishClaimHandle,
  timing: VerifierRunWaitTiming | undefined,
): Promise<OverridePublication> {
  // Early, cheap refusal; the commit side repeats this check where it commits.
  const mismatch = await publishBindingDrift(taskId, ctx.binding.worktreePath, ctx.binding);
  if (mismatch) return reHoldOverride(taskId, ctx, mismatch);
  // The override waives the hold it resolved, not the verifier check: a jury
  // hold is written before the verifier is judged (common completion check).
  // An ineligible-verifier override already names the verifier it accepts.
  if (ctx.hold.reason !== 'ineligible_verifier') {
    const waited = await waitForVerifierRunEnd(taskId, timing);
    if (waited === 'moved') return 'already_moved';
    if (waited !== 'not_waited') {
      // The run that just ended may have changed the diff or verify.md.
      const drift = await publishBindingDrift(taskId, ctx.binding.worktreePath, ctx.binding);
      if (drift) return reHoldOverride(taskId, ctx, drift);
    }
  }
  const confirmed = await verifierConfirmedForCompletion(taskId, 'override_publish');
  // Judged: the other completion paths may ask again.
  claim.setAwaitingVerifierRun(false);
  if (!confirmed) return 'verifier_unconfirmed';
  // Task 2023: a "no change" verifier that left a change behind publishes nothing.
  try {
    if (await withdrawIfWorktreeChanged(taskId)) return 'already_moved';
  } catch {
    return reHoldOverride(taskId, ctx, '修正不要の近道の差分を確認できません');
  }

  // NOTE: Injected, not imported — the implementations live in routes/, which
  // services must not import (services-must-not-import-routes).
  const acpr = await publisher
    .performAutoCommitAndPR(taskId, verifyContent, {
      binding: ctx.binding,
      // Task 1732: the binding and hold travel with the wait so the resume can re-check them.
      outageWait: { source: 'review_override', override: { ...ctx } },
    })
    .catch(
      (err: unknown) =>
        ({
          error: `commit/PR が例外で終了しました: ${err instanceof Error ? err.message : String(err)}`,
        }) as Awaited<ReturnType<OverridePublisher['performAutoCommitAndPR']>>,
    );

  // NOTE(merge #1732): outcome handling lives in publish/publication-settle.ts. develop's inline
  // changes here (guarded blocked writes via blockTaskOrRecordReason) must be reflected there.
  return settlePublication({
    taskId,
    verifyContent,
    acpr,
    publisher,
    source: 'review-hold-override',
    metadata: { reviewOverride: true },
    onBindingMismatch: (why) => reHoldOverride(taskId, ctx, why),
  });
}
