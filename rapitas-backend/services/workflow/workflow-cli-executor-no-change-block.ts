/**
 * workflow-cli-executor-no-change-block
 *
 * Blocks a task whose verify passed without any code change and without a
 * written justification (the silent-skip pattern) on the CLI / orchestrator
 * verify epilogue. Not responsible for deciding that the diff is empty
 * (completion-gate.ts) or for any other verify outcome.
 *
 * NOTE: Split out of workflow-cli-executor-verify-gate.ts unchanged
 * (file-size limit, task 1589).
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { writeBlockedTaskWithReason } from './blocked-task-write';
import type { TransitionActor } from './transition-recorder';
import type { WorkflowAdvanceResult } from './workflow-types';

// NOTE: Same logger name as the executor body — keeps the observed log `name`
// field identical after the file split.
const log = createLogger('workflow-cli-executor');

/**
 * Block the task and record the invariant violation for a change-less verify.
 *
 * @param p.taskId - Task / タスクID
 * @param p.currentWfStatus - Workflow status evaluated / 評価時の状態
 * @param p.actor - Role that ran the phase / フェーズを実行した役割
 * @param p.sessionId - Session for the transition / セッションID
 * @param p.reason - Completion-gate reason / 完了ゲートの理由
 * @returns The phase status the epilogue reports (unchanged status) / エピローグが報告する状態
 */
export async function blockVerifyWithoutChanges(p: {
  taskId: number;
  currentWfStatus: string;
  actor: TransitionActor;
  sessionId: number;
  reason: string | undefined;
}): Promise<WorkflowAdvanceResult['status']> {
  const message =
    '検証は通過しましたが、実装による変更がありません（verify.md に「変更不要の理由」の明記もなし）。暗黙的な完了を防ぐためタスクをブロックしました。';
  // A failed write propagates, as before: neither the hold nor a row is left behind.
  await writeBlockedTaskWithReason(prisma, {
    taskId: p.taskId,
    cause: 'verify_no_changes',
    reason: p.reason || message,
    actor: p.actor,
    phase: 'verify',
    source: 'workflow-cli-executor-no-change-block',
    sessionId: p.sessionId,
    rowStatus: { fromStatus: p.currentWfStatus, toStatus: p.currentWfStatus },
    invariantViolation: true,
    invariantMessage: message,
  });
  log.warn(
    { taskId: p.taskId, reason: p.reason },
    '[WorkflowCLIExecutor] Verify passed but no code changes and no justification — blocking instead of completing',
  );
  return p.currentWfStatus as WorkflowAdvanceResult['status'];
}
