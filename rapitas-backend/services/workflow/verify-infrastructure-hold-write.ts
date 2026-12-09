/**
 * verify-infrastructure-hold-write
 *
 * Writes the infrastructure hold for the three paths that would otherwise bounce
 * a rejected verify.md. Records no `verify_repair`, so the hold never counts
 * against the repair budget. Not responsible for deciding to hold
 * (verify-infrastructure-hold.ts).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { writeBlockedStatusDurable } from './durable-blocked-write';
import { VERIFICATION_UNVERIFIABLE_HOLD_CAUSE } from './blocked-task-policy';
import { VERIFY_INFRASTRUCTURE_HOLD_KIND } from './verify-infrastructure-hold';
import type { TransitionActor } from './transition-recorder';

const log = createLogger('workflow:verify-infrastructure-hold');

/**
 * `stale`: the task had moved on, nothing was written. `unheld`: the write did
 * not land (the durable writer kept the reason and escalated).
 */
export type InfrastructureHoldOutcome = 'held' | 'stale' | 'unheld';

/**
 * Block the task as a verification infrastructure problem, only while it is
 * still at the stage the report was judged at.
 *
 * @param params - Task, expected stage, reason, check names and writer identity / 保留の入力一式
 * @returns Whether the hold landed / 保留できたか
 * @throws When the task cannot be read; the caller must not bounce / タスクを読めない場合
 */
export async function holdForVerifyInfrastructure(params: {
  taskId: number;
  expectedWorkflowStatus: string | null;
  summary: string;
  checks: string[];
  actor: TransitionActor;
  source: string;
  sessionId?: number;
}): Promise<InfrastructureHoldOutcome> {
  const { taskId, expectedWorkflowStatus, summary, checks, actor, source, sessionId } = params;
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { workflowStatus: true },
  });
  if (!task || (task.workflowStatus ?? null) !== expectedWorkflowStatus) {
    log.warn({ taskId, source }, '[Workflow] task moved on — not holding the verify report');
    return 'stale';
  }
  const held = await writeBlockedStatusDurable({
    taskId,
    log,
    source,
    notification: {
      title: 'ブロック処理の書き込みに失敗',
      message: `タスク #${taskId} を blocked にする更新が2回失敗しました（${summary}）。手動確認が必要です。`,
    },
    reason: {
      cause: VERIFICATION_UNVERIFIABLE_HOLD_CAUSE,
      reason: summary,
      actor,
      source,
      phase: 'verify',
      sessionId,
      // The blocked-task passes search unverifiable holds by these stages.
      rowStatus: { fromStatus: null, toStatus: 'blocked' },
      metadata: { unverifiableChecks: checks, holdKind: VERIFY_INFRASTRUCTURE_HOLD_KIND },
      expected: { workflowStatus: expectedWorkflowStatus },
    },
  });
  return held ? 'held' : 'unheld';
}
