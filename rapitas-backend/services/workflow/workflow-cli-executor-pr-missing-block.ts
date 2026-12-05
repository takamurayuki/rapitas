/** 検証を通過したが必要な PR を作成できなかった実行をブロックする。 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { blockTaskOrRecordReason } from './blocked-write-support';
import type { TransitionActor } from './transition-recorder';

const log = createLogger('workflow-cli-executor');

export async function blockVerifyWithoutRequiredPr(params: {
  taskId: number;
  workflowStatus: string;
  actor: TransitionActor;
  sessionId: number;
  prError: string | undefined;
}): Promise<void> {
  const { taskId, workflowStatus, actor, sessionId, prError } = params;
  await blockTaskOrRecordReason(
    prisma,
    {
      taskId,
      cause: 'verify_pr_not_created',
      reason: prError || 'PRが作成されませんでした',
      actor,
      phase: 'verify',
      source: 'workflow-cli-executor-verify-gate',
      sessionId,
      rowStatus: { fromStatus: workflowStatus, toStatus: workflowStatus },
      invariantViolation: true,
      invariantMessage: '検証通過後にPRが作成されませんでした。PR作成成功まで完了にしません。',
    },
    log,
  );
}
