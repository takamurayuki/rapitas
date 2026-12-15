/**
 * auto-merge green step
 *
 * What the AutoMergeWatcher does once a PR is green: complete the task (pr mode)
 * or merge and complete (merge mode). Also owns the transition mark. NOT
 * responsible for deciding whether the PR is green.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { mergePullRequest } from '../../agents/orchestrator/git-operations/pr/branch-pr-ops';
import { recordTransition } from '../transition-recorder';
import { notify } from '../auto-merge-notify';
import { canContinueAutoMerge, checkPreMergeDecision } from '../auto-merge-task-guard';
import { verifierConfirmedForCompletion } from '../verifier-completion-check';
import { completeTaskRow } from '../auto-merge-completion';
import { readHoldStatus } from './hold-status';
import { recordAutoMergeHold } from './hold-record';
import type { Candidate } from '../auto-merge-candidates';

const log = createLogger('workflow:auto-merge-watcher');

/** Causes written only after completeTaskRow moved the task to completed. */
const COMPLETION_CAUSES = ['auto_merged', 'pr_ci_completed'];

/**
 * Record an auto-merge outcome (completion or hold). A hold keeps the task's
 * actual workflowStatus; a completion needs no read, so a read failure cannot
 * turn a landed task into `unknown`.
 *
 * @param taskId - Candidate task. / 対象タスク
 * @param cause - WorkflowTransition cause. / 記録の原因
 * @param reason - Detail stored in the metadata. / 詳細
 */
export async function mark(taskId: number, cause: string, reason: string): Promise<void> {
  const status = COMPLETION_CAUSES.includes(cause) ? 'completed' : await readHoldStatus(taskId);
  await recordTransition({
    taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause,
    phase: 'verify',
    metadata: { reason },
  }).catch(() => {});
}

/**
 * How a green-PR attempt ended. completed: task completed (pr mode) or PR merged;
 * hold: waiting on a person, a retry or a conflict task; error: a step failed or the merge was blocked.
 */
export type GreenOutcome = 'completed' | 'hold' | 'error';

/**
 * Complete or merge a green PR.
 *
 * @param c - The auto-merge candidate. / 自動マージ候補
 * @param tryHandleConflict - DIRTY-conflict handler for a failed merge. / 競合処理
 * @returns How the attempt ended. / 結果
 */
export async function handleGreenPr(
  c: Candidate,
  tryHandleConflict: (c: Candidate, reason?: string) => Promise<boolean>,
): Promise<GreenOutcome> {
  // PR mode: CI is green and we DO NOT merge — completion is reaching green.
  if (c.mode === 'pr') {
    if (!(await completeTaskRow(c.taskId))) return 'error';
    await mark(c.taskId, 'pr_ci_completed', `PR #${c.prNumber} CI green`);
    await notify({
      taskId: c.taskId,
      type: 'pr_ci_completed',
      title: 'CI通過で完了',
      message: `PR #${c.prNumber} のCIが通過したためタスクを完了にしました（マージは手動）。`,
    });
    log.info(
      { taskId: c.taskId, prNumber: c.prNumber },
      '[auto-merge] PR CI green — task completed (no merge, pr mode)',
    );
    return 'completed';
  }

  // A merge cannot be undone, so an unconfirmed verifier must not reach it
  // either — completeTaskRow's re-check would only fire after the fact.
  if (!(await verifierConfirmedForCompletion(c.taskId, 'merge_watcher'))) {
    const detail = 'verifierConfirmedForCompletion refused';
    await recordAutoMergeHold(c, 'verifier_unconfirmed', detail);
    return 'hold';
  }
  // Task 1537: the PR is re-read right before the merge is sent — a protected
  // path still waiting on a person, an exclusion or an unreadable PR holds it.
  const res = await mergePullRequest(
    c.cwd,
    c.prNumber,
    c.threshold,
    c.baseBranch,
    () => canContinueAutoMerge(c.taskId),
    {
      repository: c.repository,
      confirm: () =>
        checkPreMergeDecision({
          taskId: c.taskId,
          prNumber: c.prNumber,
          repository: c.repository,
          cwd: c.cwd,
        }),
    },
  );
  if (res.held) {
    // Waiting on a person (or a re-read) is not a merge failure: no mark, no notification.
    log.info(
      { taskId: c.taskId, prNumber: c.prNumber, reason: res.error },
      '[auto-merge] Merge held before sending — re-evaluated next tick',
    );
    await recordAutoMergeHold(c, res.error ?? 'held', 'merge held before sending');
    return 'hold';
  }
  // Recorded before the guard below, which returns on the same stop.
  if (res.error?.startsWith('Merge canceled before')) {
    await recordAutoMergeHold(c, 'stopped', res.error);
  } else if (res.retriable) {
    await recordAutoMergeHold(c, 'merge_retry', res.error ?? '');
  }
  if (!(await canContinueAutoMerge(c.taskId))) return 'hold';
  if (res.success) {
    // Under staged completion the task is still in-progress at verify_done;
    // completing on merge is the merge-mode completion point. Idempotent for
    // the legacy path where the task was already done.
    if (!(await completeTaskRow(c.taskId))) return 'error';
    // Sync the LOCAL PR mirror to merged. The watcher merged on GitHub, but
    // nothing else updates the local GitHubPullRequest row (there is no webhook
    // in dev), so it kept showing 'open' even though the PR was merged — the
    // "PR won't merge" the user saw was actually a stale local state.
    // MUST scope by repo: prNumber collides across the repos sharing this
    // table, so an unscoped update also flipped ANOTHER project's
    // same-numbered open PR to merged. Task 1537: scoped to the row the
    // candidate was selected from; a vanished row is simply 0 updates.
    await prisma.gitHubPullRequest
      .updateMany({
        where: { integrationId: c.integrationId, prNumber: c.prNumber, state: 'open' },
        data: { state: 'merged', updatedAt: new Date() },
      })
      .catch((err) =>
        log.warn(
          { err, prNumber: c.prNumber },
          '[auto-merge] Failed to sync local PR row to merged',
        ),
      );
    await mark(c.taskId, 'auto_merged', `strategy=${res.mergeStrategy}`);
    await notify({
      taskId: c.taskId,
      type: 'auto_merge_success',
      title: '自動マージ完了',
      message: `PR #${c.prNumber} をCI通過後に自動マージしました（${res.mergeStrategy}）`,
    });
    log.info({ taskId: c.taskId, prNumber: c.prNumber }, '[auto-merge] Merged after CI pass');
    return 'completed';
  }
  if (res.retriable) {
    // Head branch was behind base; mergePullRequest updated it. Do NOT mark
    // terminal — the branch update triggers a fresh CI run; the next tick
    // re-evaluates and merges once checks are green and the branch is current.
    log.info(
      { taskId: c.taskId, prNumber: c.prNumber, reason: res.error },
      '[auto-merge] Head behind base — updated branch, will retry next tick',
    );
    return 'hold';
  }
  if (res.conflict) {
    // NOTE: Task 1939 — classified as DIRTY from a fresh read, so the handler returning false
    // (its own re-read or the filing failed) is treated as transient: hold and retry next tick
    // rather than block a PR that really conflicts. Per the approved plan this is not bounded here.
    if (!(await tryHandleConflict(c, res.error)))
      await recordAutoMergeHold(c, 'conflict_unconfirmed', res.error ?? 'conflict');
    return 'hold';
  }
  if (await tryHandleConflict(c, res.error)) {
    // A real merge conflict — handled by auto-filing a resolution task (or
    // waiting on an in-flight one / parking after the bound). Either way the
    // candidate is NOT marked terminal here so a later tick re-merges once the
    // conflict task pushes its fix and the PR goes CLEAN.
    return 'hold';
  }
  await mark(c.taskId, 'auto_merge_blocked', `merge failed: ${res.error}`);
  await notify({
    taskId: c.taskId,
    type: 'auto_merge_failed',
    title: '自動マージ失敗',
    message: `PR #${c.prNumber} はCI通過後のマージに失敗しました。手動で確認してください: ${res.error ?? ''}`,
  });
  return 'error';
}
