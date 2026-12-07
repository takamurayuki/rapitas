import { saveCommittedRepairFeedback } from './verify-repair-feedback-save';
/** Atomic repair admission, feedback, and audit. Dispatch happens after commit. */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { withTaskLifecycleLock } from './task-lifecycle-lock';
import { THEME_STOP_INTENT } from '../agents/theme-stop-intent';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';
import { notDelegatedActivity, notDelegatedTransition } from './delegated-answer-marker';

export interface RepairAdmission {
  taskId: number;
  updatedAt: Date;
  workflowStatus: string | null;
  executionId: number | null;
  max: number;
  reason: string;
  verifyContent: string;
  caller: string;
  /**
   * Structured findings of the diff review behind this bounce. Stored on the
   * bounce row itself: the review's own `adversarial_review_failed` row is
   * written only after this commit and is skipped once the status has moved,
   * so routing could not see the grounds (routing2a-fix1 item 1).
   */
  findings?: unknown[];
  /**
   * Where the bounce goes. 'replan' sends the task to the planner
   * (research_done) when a plan exists; without one there is no planner and
   * it degrades to the implementer entry. Default 'implement'.
   */
  route?: RepairRoute;
}

/** Where a committed repair sends the task. */
export type RepairRoute = 'implement' | 'replan';

export type RepairCommit =
  | { committed: false; reason: string }
  | { committed: true; attempt: number; newStatus: string; updatedAt: Date };

/** State and budget-bearing evidence either both persist or neither persists. */
export async function commitVerifyRepair(
  db: PrismaClient,
  input: RepairAdmission,
): Promise<RepairCommit> {
  if (!Number.isSafeInteger(input.max) || input.max < 1)
    return { committed: false, reason: 'repair_disabled' };
  return withTaskLifecycleLock(input.taskId, () =>
    db.$transaction(
      async (tx) => {
        const taskId = input.taskId;
        const task = await tx.task.findUnique({
          where: { id: taskId },
          select: {
            status: true,
            workflowStatus: true,
            updatedAt: true,
            themeId: true,
          },
        });
        if (
          !task ||
          task.status !== 'in-progress' ||
          task.workflowStatus === 'completed' ||
          task.workflowStatus !== input.workflowStatus ||
          task.updatedAt.getTime() !== input.updatedAt.getTime()
        )
          return { committed: false, reason: 'stale_task' };
        // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
        const ofTask = await taskExecutionFilter(tx, taskId);
        const execution = ofTask
          ? await tx.agentExecution.findFirst({
              where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              select: { id: true, status: true, startedAt: true },
            })
          : null;
        if ((execution?.id ?? null) !== input.executionId)
          return { committed: false, reason: 'execution_superseded' };
        if (['canceled', 'cancelled', 'canceling', 'cancelling'].includes(execution?.status ?? ''))
          return { committed: false, reason: 'execution_stopped' };
        const stop = await tx.workflowTransition.findFirst({
          where: {
            taskId,
            cause: {
              in: [
                THEME_STOP_INTENT,
                'manual_execution_stop_revert',
                'manual_execution_stop_withdraw',
                'auto_run_stop_revert',
              ],
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { createdAt: true },
        });
        if (stop && (!execution?.startedAt || execution.startedAt <= stop.createdAt))
          return { committed: false, reason: 'stop_requested' };
        const theme =
          task.themeId === null
            ? null
            : await tx.themeAutoRun.findFirst({
                where: { themeId: task.themeId },
                select: { status: true },
              });
        if (theme && ['stopping', 'paused'].includes(theme.status))
          return { committed: false, reason: 'theme_stopped' };
        // Read the reset boundary and count in the same snapshot as the mutation.
        // NOTE: ラピ's delegated answers (task 1746) never reset the budget.
        const activity = await tx.activityLog.findFirst({
          where: {
            taskId,
            action: { in: ['task_retried', 'acceptance_criteria_changed'] },
            AND: [notDelegatedActivity],
          },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        });
        const transition = await tx.workflowTransition.findFirst({
          where: {
            taskId,
            cause: { in: ['question_resolved', 'plan_invalid_replan'] },
            AND: [notDelegatedTransition],
          },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        });
        const boundaries = [activity?.createdAt, transition?.createdAt].filter(
          (d): d is Date => !!d,
        );
        const windowStart = boundaries.length
          ? new Date(Math.max(...boundaries.map((d) => d.getTime())))
          : null;
        const prior = await tx.workflowTransition.count({
          where: {
            taskId,
            cause: 'verify_repair',
            ...(windowStart ? { createdAt: { gt: windowStart } } : {}),
          },
        });
        if (prior >= input.max) return { committed: false, reason: 'budget_exhausted' };
        const plan = await tx.workflowFile.findUnique({
          where: { taskId_fileType: { taskId, fileType: 'plan' } },
          select: { id: true },
        });
        const verify = await tx.workflowFile.findUnique({
          where: { taskId_fileType: { taskId, fileType: 'verify' } },
          select: { content: true, sha256: true, sizeBytes: true },
        });
        if (verify && verify.content !== input.verifyContent)
          return { committed: false, reason: 'stale_verification' };
        // A replan without plan.md has no planner to go to (lightweight mode:
        // research_done IS the implementer entry), so it degrades to implement.
        const route: RepairRoute = input.route === 'replan' && plan ? 'replan' : 'implement';
        const newStatus = route === 'replan' || !plan ? 'research_done' : 'plan_approved';
        const updatedAt = new Date(Math.max(Date.now(), input.updatedAt.getTime() + 1));
        const changed = await tx.task.updateMany({
          where: {
            id: taskId,
            status: 'in-progress',
            workflowStatus: input.workflowStatus,
            updatedAt: input.updatedAt,
          },
          data: { workflowStatus: newStatus, updatedAt },
        });
        if (changed.count !== 1) return { committed: false, reason: 'stale_task' };
        const attempt = prior + 1;
        await saveCommittedRepairFeedback(
          tx,
          taskId,
          input.reason,
          input.verifyContent,
          attempt,
          verify,
        );
        await tx.workflowTransition.create({
          data: {
            taskId,
            executionId: input.executionId,
            fromStatus: input.workflowStatus,
            toStatus: newStatus,
            actor: 'system',
            phase: 'verify',
            cause: 'verify_repair',
            metadata: JSON.stringify({
              attempt,
              max: input.max,
              reason: input.reason,
              caller: input.caller,
              windowStart: windowStart?.toISOString() ?? null,
              // Recovery retains the exact rejection if feedback delivery fails after commit.
              verifyContent: input.verifyContent,
              route,
              ...(input.route && input.route !== route ? { requestedRoute: input.route } : {}),
              ...(input.findings ? { findings: input.findings } : {}),
              resumeReceipt: {
                updatedAt: updatedAt.toISOString(),
                workflowStatus: newStatus,
                executionId: input.executionId,
              },
            }),
          },
        });
        return { committed: true, attempt, newStatus, updatedAt };
      },
      { isolationLevel: 'Serializable' },
    ),
  );
}
