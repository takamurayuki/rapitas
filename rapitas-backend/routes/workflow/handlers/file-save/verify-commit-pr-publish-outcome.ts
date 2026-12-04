/**
 * FileSave Verify Commit/PR — publication outcome
 *
 * Whether the pipeline's push / PR creation satisfied the PR requirement, and the block written
 * when it did not. Split out of verify-commit-pr-pipeline.ts (file-size limit). Not responsible
 * for publishing or for completing the task.
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { writeBlockedTask } from '../../../../services/workflow/blocked-task-write';
import { recordTransition } from '../../../../services/workflow/transition-recorder';
import {
  publicationStateAfter,
  type PublicationState,
} from '../../../../services/workflow/github-outage/publish-wait';
import {
  waitForInFlightPr,
  PR_CREATION_IN_FLIGHT_ERROR,
} from '../../../../services/workflow/pr-in-flight-wait';
import type { AutoCommitPRResult } from '../../../../services/workflow/publish/workflow-auto-commit-types';
import { markLatestExecutionFailed } from './shared';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Judge the PR requirement for one publication result.
 *
 * @param taskId - Task id / タスクID
 * @param result - performAutoCommitAndPR result / 公開処理の結果
 * @param prRequested - Whether a PR was requested / PR作成が要求されたか
 * @returns The publication state and whether a PR satisfies completion / 状態とPR要件の成否
 */
export async function resolvePrPublication(
  taskId: number,
  result: AutoCommitPRResult,
  prRequested: boolean,
): Promise<{ state: PublicationState; prSatisfied: boolean }> {
  const pr = result.autoPRResult;
  let prSatisfied = pr?.success === true;
  // Lost the PR-creation lock to the CLI executor's epilogue: the PR is being
  // made right now — wait for it rather than blocking the task (task 1027).
  if (prRequested && !prSatisfied && pr?.error === PR_CREATION_IN_FLIGHT_ERROR) {
    log.info({ taskId }, '[Workflow] PR creation in flight elsewhere — waiting');
    prSatisfied = await waitForInFlightPr(taskId);
  }
  const state = await publicationStateAfter(prisma, taskId, result);
  if (state !== 'normal') return { state, prSatisfied: false };
  if (prRequested && !prSatisfied) {
    const linked = await prisma.gitHubPullRequest
      .findFirst({ where: { linkedTaskId: taskId }, select: { id: true } })
      .catch(() => null);
    if (linked) {
      prSatisfied = true;
    } else {
      const taskRow = await prisma.task
        .findUnique({ where: { id: taskId }, select: { githubPrId: true } })
        .catch(() => null);
      prSatisfied = taskRow?.githubPrId != null;
    }
  }
  return { state, prSatisfied };
}

/**
 * Verify passed but no PR was produced — do NOT complete. Keep the task
 * actionable (blocked) and surface why, so "完了" always implies a PR.
 *
 * @param taskId - Task id / タスクID
 * @param result - The publication result that produced no PR / PRを作れなかった結果
 */
export async function blockForMissingPr(taskId: number, result: AutoCommitPRResult): Promise<void> {
  const commit = result.autoCommitResult;
  const pr = result.autoPRResult;
  const reason = pr?.error || commit?.error || result.error || 'PRが作成されませんでした';
  await writeBlockedTask(prisma, taskId).catch(() => {});
  await markLatestExecutionFailed(
    taskId,
    `検証は通過しましたがPRが作成されませんでした: ${reason}。完了にはPR作成が必要です。まだ自動リカバリの再試行回数に余裕があれば、数分以内にPR再作成のみを行う軽量な自動リトライが1回行われます — 緊急でなければ、今すぐの手動リトライは控えて自動リトライの結果を待ってください。`,
  );
  await recordTransition({
    taskId,
    fromStatus: 'verify_done',
    toStatus: 'verify_done',
    actor: 'system',
    cause: 'verify_pr_not_created',
    phase: 'verify',
    metadata: { commit: commit?.success, prError: pr?.error, error: result.error },
    invariantViolation: true,
    invariantMessage: '検証通過後にPRが作成されませんでした。PR作成成功まで完了にしません。',
  });
  log.warn(
    { taskId, prError: pr?.error, commitOk: commit?.success, error: result.error },
    '[Workflow] verify passed but no PR created — NOT completing (completion requires a PR).',
  );
}
