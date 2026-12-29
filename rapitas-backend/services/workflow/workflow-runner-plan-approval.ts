/**
 * workflow-runner-plan-approval
 *
 * The WorkflowRunner's handling of a task sitting at plan_created: wait for a
 * human, hand the item back, or auto-approve. Not responsible for judging or
 * bouncing the plan (phase-critic) or for the rest of the phase loop.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import {
  getTaskExecutionCancellationVersion,
  isTaskExecutionLocked,
} from '../agents/task-execution-lock';
import { awaitCriticSettled, hasCritiqueInFlight } from './phase-critic/critic-inflight';
import { shouldAutoApprovePlan, type BlockedPlan } from './workflow-runner-item-helpers';

const log = createLogger('workflow-runner');

type QueueWriter = {
  updateStatus(id: number, status: string, extra?: { currentPhase?: string }): Promise<unknown>;
};
type Item = { id: number; taskId: number };
type Broadcast = (itemId: number, taskId: number, event: string, phase: string) => void;

const readTask = (taskId: number) =>
  prisma.task.findUnique({
    where: { id: taskId },
    select: { workflowStatus: true, updatedAt: true },
  });

/** Hand the item back for a question already on the task: it is not an approval wait. */
async function leaveForQuestion(queue: QueueWriter, item: Item, broadcast: Broadcast) {
  await queue.updateStatus(item.id, 'queued', { currentPhase: 'awaiting_question' });
  broadcast(item.id, item.taskId, 'execution_requeued', 'awaiting_question');
  return 'break' as const;
}

/**
 * Wait for a person's approval. When a question is already on the task, the guarded
 * writer requeues the item instead (atomically); the read here only picks the event.
 */
async function waitForApproval(queue: QueueWriter, item: Item, broadcast: Broadcast) {
  await queue.updateStatus(item.id, 'waiting_approval', { currentPhase: 'plan_created' });
  const asked = (await readTask(item.taskId))?.workflowStatus === 'awaiting_question';
  const [event, phase] = asked
    ? ['execution_requeued', 'awaiting_question']
    : ['waiting_approval', 'plan_created'];
  broadcast(item.id, item.taskId, event, phase);
  return 'break' as const;
}

/**
 * Ask the operator about a plan the decision check blocked (task 1870). A write
 * failure is thrown on to the item's retry path, never turned into an approval wait.
 */
async function askAboutBlockedPlan(
  queue: QueueWriter,
  item: Item,
  broadcast: Broadcast,
  blocked: BlockedPlan,
  judged: { updatedAt: Date },
  version: number,
): Promise<'continue' | 'break'> {
  const { isManualPlanApprovalHeld } = await import('./plan-auto-approve.policy');
  if (await isManualPlanApprovalHeld(item.taskId)) return waitForApproval(queue, item, broadcast);
  if (hasCritiqueInFlight(item.taskId)) {
    await awaitCriticSettled(item.taskId);
    return 'continue';
  }
  if (isTaskExecutionLocked(item.taskId)) {
    await queue.updateStatus(item.id, 'queued', { currentPhase: 'plan_created' });
    broadcast(item.id, item.taskId, 'execution_requeued', 'plan_created');
    return 'break';
  }
  const { raiseDecisionQuestion } = await import('./plan-decision');
  const stopped = () =>
    getTaskExecutionCancellationVersion(item.taskId) !== version ||
    hasCritiqueInFlight(item.taskId);
  if (await raiseDecisionQuestion(item.taskId, blocked, stopped)) {
    return leaveForQuestion(queue, item, broadcast);
  }
  const now = await readTask(item.taskId);
  if (now?.workflowStatus === 'awaiting_question') return leaveForQuestion(queue, item, broadcast);
  const moved =
    now?.workflowStatus !== 'plan_created' ||
    now.updatedAt.getTime() !== judged.updatedAt.getTime();
  if (moved || hasCritiqueInFlight(item.taskId)) return 'continue';
  return waitForApproval(queue, item, broadcast);
}

/**
 * Settle one loop pass for a plan_created task.
 *
 * @param queue - The item's guarded queue writer. / 所有確認付きのキュー書き込み
 * @param item - Queue item id and task id. / キュー項目
 * @param broadcast - Runner event broadcaster. / 配信関数
 * @returns 'continue' to re-read the status, 'break' to leave the loop. / ループの次の動き
 */
export async function settlePlanCreated(
  queue: QueueWriter,
  item: Item,
  broadcast: Broadcast,
): Promise<'continue' | 'break'> {
  const version = getTaskExecutionCancellationVersion(item.taskId);
  // NOTE: Read BEFORE the plan is judged: a plan saved while judging moves the
  // task row, and the conditional approval below must then miss (task 1601).
  const judged = await prisma.task.findUnique({
    where: { id: item.taskId },
    select: { updatedAt: true, status: true },
  });
  // NOTE: A cancelled task is never approved (the approval would write `in-progress` over the
  // cancellation). One cancelled after this read moves updatedAt, so the approval misses and the
  // next pass stops here (task 2303).
  if (judged?.status === 'cancelled') {
    await queue.updateStatus(item.id, 'cancelled', { currentPhase: 'plan_created' });
    broadcast(item.id, item.taskId, 'execution_cancelled', 'plan_created');
    return 'break';
  }
  let blocked = null as BlockedPlan | null;
  const onBlocked = (evaluation: BlockedPlan) => {
    blocked = evaluation;
  };
  // NOTE: A plan a person rejected stays at plan_created, the same status as a plan
  // awaiting approval; without this check the runner approved it seconds later
  // (task 1937 → 1952). A re-saved plan is judged again.
  const { isPlanRejectedSinceLastSave } = await import('./plan-auto-approve.policy');
  if (judged && (await isPlanRejectedSinceLastSave(item.taskId))) {
    return waitForApproval(queue, item, broadcast);
  }
  if (!judged || !(await shouldAutoApprovePlan(item.taskId, onBlocked))) {
    return judged && blocked
      ? askAboutBlockedPlan(queue, item, broadcast, blocked, judged, version)
      : waitForApproval(queue, item, broadcast);
  }
  // Task 1622: a version grown past the first approved one is carved out, not approved.
  // The loop drives the planner itself, so no redispatch; held versions wait for a person.
  // A plan still under critique may be bounced, so it is not judged until the verdict.
  if (hasCritiqueInFlight(item.taskId)) {
    await awaitCriticSettled(item.taskId);
    return 'continue';
  }
  const { evaluatePlanGrowth } = await import('./plan-growth/plan-growth-gate');
  const growth = await evaluatePlanGrowth(item.taskId, { approver: 'system', redispatch: false });
  if (growth.verdict === 'hold') return waitForApproval(queue, item, broadcast);
  if (growth.verdict !== 'pass') return 'continue';

  // NOTE: No await may be added between these two checks and the update below.
  // The CLI harvest path writes plan_created and registers its critique while
  // holding the execution lock, so a held lock means the critique may be unseen.
  if (isTaskExecutionLocked(item.taskId)) {
    await queue.updateStatus(item.id, 'queued', { currentPhase: 'plan_created' });
    broadcast(item.id, item.taskId, 'execution_requeued', 'plan_created');
    return 'break';
  }
  // NOTE: Approving mid-critique makes its late bounce miss and be discarded
  // (task 1593). Nothing is written after the wait: the loop head re-checks stop,
  // ownership and the status the verdict may have changed.
  if (hasCritiqueInFlight(item.taskId)) {
    await awaitCriticSettled(item.taskId);
    return 'continue';
  }
  // NOTE: Conditional on plan_created and the judged version so a bounce, a re-saved
  // plan or a human decision made since the status was read is not overwritten.
  // Keep task.status in sync with the workflow phase so the subtask-completion handler
  // (which reads both fields) never sees a stale status and strands the parent.
  const approved = await prisma.$transaction(async (tx) => {
    // NOTE: A person may reject while the judgments above were awaited; the early check
    // cannot see that, so read again inside the transaction, right before the write.
    if (await isPlanRejectedSinceLastSave(item.taskId, tx)) return { count: 0 };
    const result = await tx.task.updateMany({
      where: { id: item.taskId, workflowStatus: 'plan_created', updatedAt: judged.updatedAt },
      data: { workflowStatus: 'plan_approved', status: 'in-progress' },
    });
    // 承認と起点の境界を不可分に保存し、古い回答による次版の許可を防ぐ。
    if (result.count === 1)
      await tx.workflowTransition.create({
        data: {
          taskId: item.taskId,
          fromStatus: 'plan_created',
          toStatus: 'plan_approved',
          actor: 'system',
          cause: 'auto_approve_plan',
          phase: 'plan',
          metadata: JSON.stringify({ source: 'runner' }),
        },
      });
    return result;
  });
  if (approved.count === 1) {
    broadcast(item.id, item.taskId, 'phase_completed', 'plan_created');
    log.info(`[WorkflowRunner] Plan auto-approved for task ${item.taskId}`);
    if (growth.content != null) {
      const { recordPlanBaseline } = await import('./plan-growth/plan-baseline');
      await recordPlanBaseline(item.taskId, growth.content, 'runner');
    }
  }
  return 'continue';
}
