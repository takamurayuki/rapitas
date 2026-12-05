/**
 * FileSave Verify Commit/PR — PR-Not-Created Hold
 *
 * Blocks a task whose verify.md passed but produced no PR, with the reason row written in the
 * same transaction. Not responsible for deciding that the PR is missing
 * (verify-commit-pr-pipeline.ts).
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { blockTaskOrRecordReason } from '../../../../services/workflow/blocked-write-support';
import { markLatestExecutionFailed } from './shared';

// NOTE: Same logger name as the pipeline — keeps the observed log `name` identical.
const log = createLogger('routes:workflow:handlers:files');

/**
 * Hold a verified task that has no PR and mark its latest execution failed. Never throws on the
 * hold itself.
 *
 * @param taskId - Task to hold / 対象タスク
 * @param reason - Why no PR was produced / PR が作られなかった理由
 * @param metadata - Commit and PR results kept on the row / 行に残す公開結果
 */
export async function holdForMissingPr(
  taskId: number,
  reason: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await blockTaskOrRecordReason(
    prisma,
    {
      taskId,
      cause: 'verify_pr_not_created',
      reason,
      actor: 'system',
      phase: 'verify',
      source: 'verify-commit-pr-pipeline',
      rowStatus: { fromStatus: 'verify_done', toStatus: 'verify_done' },
      metadata,
      invariantViolation: true,
      invariantMessage: '検証通過後にPRが作成されませんでした。PR作成成功まで完了にしません。',
    },
    log,
  );
  await markLatestExecutionFailed(
    taskId,
    `検証は通過しましたがPRが作成されませんでした: ${reason}。完了にはPR作成が必要です。まだ自動リカバリの再試行回数に余裕があれば、数分以内にPR再作成のみを行う軽量な自動リトライが1回行われます — 緊急でなければ、今すぐの手動リトライは控えて自動リトライの結果を待ってください。`,
  );
}
