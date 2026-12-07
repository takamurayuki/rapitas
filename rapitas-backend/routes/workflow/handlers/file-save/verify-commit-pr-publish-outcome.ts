/**
 * FileSave Verify Commit/PR — publication outcome
 *
 * 公開結果から待機状態と PR 要件の成否を判定する。
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import {
  publicationStateAfter,
  type PublicationState,
} from '../../../../services/workflow/github-outage/publish-wait';
import {
  waitForInFlightPr,
  PR_CREATION_IN_FLIGHT_ERROR,
} from '../../../../services/workflow/pr-in-flight-wait';
import type { AutoCommitPRResult } from '../../../../services/workflow/publish/workflow-auto-commit-types';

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
