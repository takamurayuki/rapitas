/**
 * verify-gate-pr-missing
 *
 * The block the CLI verify gate writes when verification passed but no PR was produced. Split out
 * of workflow-cli-executor-verify-gate.ts (file-size limit). Not responsible for deciding that
 * the PR is missing.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { writeBlockedTask } from './blocked-task-write';
import { recordTransition, type TransitionActor } from './transition-recorder';

// NOTE: Same logger name as the executor body, as before the split.
const log = createLogger('workflow-cli-executor');

/**
 * Keep the task actionable (blocked) so "完了" always implies a PR.
 *
 * @param p - Task, observed status, actor, session and the PR error / タスクと失敗の内容
 */
export async function blockVerifyForMissingPr(p: {
  taskId: number;
  currentWfStatus: string;
  actor: TransitionActor;
  sessionId: number;
  prError: string | undefined;
}): Promise<void> {
  const { taskId, currentWfStatus, prError } = p;
  await writeBlockedTask(prisma, taskId).catch(() => {});
  await recordTransition({
    taskId,
    fromStatus: currentWfStatus,
    toStatus: currentWfStatus,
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
}
