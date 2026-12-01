/**
 * Save response assembly
 *
 * Builds the HTTP response of PUT /workflow/tasks/:taskId/files/:fileType from
 * the pipeline stages' results. Not responsible for running any stage.
 */

import { createLogger } from '../../../../../config/logger';
import type { CriticGateOutcome } from '../critic-gate';
import type { PlanPostProcessingOutcome } from '../plan-post-processing';
import type { CommitPrCompletionOutcome } from '../verify-commit-pr';
import type { VerifyReviewOutcome } from '../verify-post-save-pipeline';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Assemble the save response.
 *
 * @param p - Stage results of this save / この保存の各段階の結果
 * @returns The response body / レスポンス本文
 */
export function buildSaveResponse(p: {
  taskId: number;
  fileType: string;
  currentStatus: string | null | undefined;
  newStatus: string | undefined;
  autoApproved: PlanPostProcessingOutcome['autoApproved'];
  splitResult: PlanPostProcessingOutcome['splitResult'];
  criticRejection: CriticGateOutcome['criticRejection'];
  taskMarkedDone: boolean;
  autoCommitPRResult: CommitPrCompletionOutcome['autoCommitPRResult'];
  lateFailAdmitted: boolean;
  /** How the independent review of a passing verify.md ended (task 1687). */
  reviewOutcome?: VerifyReviewOutcome;
}): Record<string, unknown> {
  const { taskId, fileType, newStatus, criticRejection, taskMarkedDone, autoCommitPRResult } = p;
  const response: Record<string, unknown> = {
    success: true,
    fileType,
    workflowStatus: newStatus || p.currentStatus,
    autoApproved: p.autoApproved,
  };

  if (p.splitResult) {
    response.subtaskSplit = p.splitResult;
  }

  if (p.lateFailAdmitted) {
    response.lateFailAdmitted = true;
    response.message =
      '合格の保存後に届いた不合格の verify.md を受け付けました。マージと完了は、再検証が合格するまで停止します。' +
      '同じ内容を再送信する必要はありません。';
  }

  if (criticRejection) {
    // Deliberately verbose and unambiguous: the saving agent reads this
    // response directly, and its own narration of it is what the user sees
    // in the execution log. A terse flag risks being paraphrased away as
    // "saved successfully" — spell out that this is expected self-repair
    // behavior, not a failure or a bug, so the agent reports it as such.
    response.criticGateRejected = true;
    response.message =
      `${criticRejection.phase}.md の内容は保存されましたが、自動品質レビュー（批評ゲート）が不合格と判定したためアーカイブされ、` +
      `workflowStatus は ${criticRejection.rolledBackTo} に巻き戻されました。これはバグではなく、内容を改善して再生成するための想定内の自己修復動作です。` +
      `再開後は次の指摘事項に対応した内容で ${criticRejection.phase}.md を再保存してください。`;
    response.criticReasons = criticRejection.reasons;
    if (criticRejection.severity !== undefined) response.criticSeverity = criticRejection.severity;
    log.info(
      {
        taskId,
        phase: criticRejection.phase,
        rolledBackTo: criticRejection.rolledBackTo,
        severity: criticRejection.severity,
        reasons: criticRejection.reasons,
      },
      '[Workflow] Save response includes critic-gate rejection details for the saving agent',
    );
  }

  if (p.reviewOutcome) response.reviewOutcome = p.reviewOutcome;

  // NOTE: newStatus is the DB state after the review (task 1687): verify_done
  // only when the review passed; in_progress while held / deferred / blocked.
  if (fileType === 'verify' && newStatus === 'verify_done') {
    // Reflect actual DB state — taskMarkedDone gates on
    // commit/PR/merge success above.
    response.taskCompleted = taskMarkedDone;
    response.taskStatus = taskMarkedDone ? 'done' : 'in-progress';
    response.workflowStatus = taskMarkedDone ? 'completed' : 'verify_done';
    if (taskMarkedDone) response.completedAt = new Date().toISOString();

    if (autoCommitPRResult.autoCommitResult)
      response.autoCommit = autoCommitPRResult.autoCommitResult;
    if (autoCommitPRResult.autoPRResult) response.autoPR = autoCommitPRResult.autoPRResult;
    if (autoCommitPRResult.autoMergeResult) response.autoMerge = autoCommitPRResult.autoMergeResult;
    if (autoCommitPRResult.worktreeCleanupResult)
      response.worktreeCleanup = autoCommitPRResult.worktreeCleanupResult;
  }

  return response;
}
