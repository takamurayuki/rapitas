/**
 * workflow-cli-executor-pr-missing-block
 *
 * Blocks a task whose verify passed but whose requested PR was not produced, on
 * the CLI / orchestrator verify epilogue. Not responsible for deciding that the
 * PR is missing (workflow-cli-executor-verify-gate.ts).
 *
 * NOTE: Split out of workflow-cli-executor-verify-gate.ts unchanged
 * (file-size limit, task 1665).
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { writeBlockedTask } from './blocked-task-write';
import { recordTransition, type TransitionActor } from './transition-recorder';
import type { WorkflowAdvanceResult } from './workflow-types';

// NOTE: Same logger name as the executor body — keeps the observed log `name`
// field identical after the file split.
const log = createLogger('workflow-cli-executor');

/**
 * Keep the task actionable (blocked) so "completed" always implies a PR.
 *
 * @param p.taskId - Task / タスクID
 * @param p.currentWfStatus - Workflow status evaluated / 評価時の状態
 * @param p.actor - Role that ran the phase / フェーズを実行した役割
 * @param p.sessionId - Session for the transition / セッションID
 * @param p.prError - Why no PR was created, when known / PR未作成の理由
 * @returns The phase status the epilogue reports (unchanged status) / エピローグが報告する状態
 */
export async function blockVerifyWithoutPr(p: {
  taskId: number;
  currentWfStatus: string;
  actor: TransitionActor;
  sessionId: number;
  prError: string | undefined;
}): Promise<WorkflowAdvanceResult['status']> {
  const { taskId, prError } = p;
  await writeBlockedTask(prisma, taskId).catch(() => {});
  await recordTransition({
    taskId,
    fromStatus: p.currentWfStatus,
    toStatus: p.currentWfStatus,
    actor: p.actor,
    cause: 'verify_pr_not_created',
    phase: 'verify',
    sessionId: p.sessionId,
    metadata: { reason: prError ?? 'PRが作成されませんでした' },
    invariantViolation: true,
    invariantMessage: '検証通過後にPRが作成されませんでした。PR作成成功まで完了にしません。',
  });
  log.warn(
    { taskId, prError },
    '[WorkflowCLIExecutor] Verify passed but no PR — blocking (completion requires a PR).',
  );
  return p.currentWfStatus as WorkflowAdvanceResult['status'];
}
