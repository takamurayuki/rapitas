/** 検証を通過したが必要な PR を作成できなかった実行をブロックする。 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { blockTaskOrRecordReason } from './blocked-write-support';
import type { PublicationFailureMetadata } from './publish/publication-failure-metadata';
import type { TransitionActor } from './transition-recorder';

const log = createLogger('workflow-cli-executor');

export async function blockVerifyWithoutRequiredPr(params: {
  taskId: number;
  workflowStatus: string;
  actor: TransitionActor;
  sessionId: number;
  prError: string | undefined;
  /** Push output and conflicted files kept on the row. / 行に残す失敗の事実 */
  failure?: PublicationFailureMetadata;
}): Promise<void> {
  const { taskId, workflowStatus, actor, sessionId, prError, failure } = params;
  log.warn(
    { taskId, prError, pushOutput: failure?.pushOutput },
    '[WorkflowCLIExecutor] verify passed but no PR created — NOT completing',
  );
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
      metadata: { ...failure },
      rowStatus: { fromStatus: workflowStatus, toStatus: workflowStatus },
      invariantViolation: true,
      invariantMessage: '検証通過後にPRが作成されませんでした。PR作成成功まで完了にしません。',
    },
    log,
  );
}
