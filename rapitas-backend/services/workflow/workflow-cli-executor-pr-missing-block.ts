/** 検証を通過したが必要な PR を作成できなかった実行をブロックする。 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { writeBlockedTask } from './blocked-task-write';
import { recordTransition, type TransitionActor } from './transition-recorder';

const log = createLogger('workflow-cli-executor');

export async function blockVerifyWithoutRequiredPr(params: {
  taskId: number;
  workflowStatus: string;
  actor: TransitionActor;
  sessionId: number;
  prError: string | undefined;
}): Promise<void> {
  const { taskId, workflowStatus, actor, sessionId, prError } = params;
  await writeBlockedTask(prisma, taskId).catch(() => {});
  await recordTransition({
    taskId,
    fromStatus: workflowStatus,
    toStatus: workflowStatus,
    actor,
    cause: 'verify_pr_not_created',
    phase: 'verify',
    sessionId,
    metadata: { reason: prError ?? 'PRが作成されませんでした' },
    invariantViolation: true,
    invariantMessage: '検証通過後にPRが作成されませんでした。PR作成成功まで完了にしません。',
  });
  log.warn(
    { taskId, prError },
    '[WorkflowCLIExecutor] Verify passed but no PR — blocking (completion requires a PR).',
  );
}
