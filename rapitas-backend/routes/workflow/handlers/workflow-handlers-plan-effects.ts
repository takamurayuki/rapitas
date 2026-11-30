/**
 * Workflow Plan Approval Effects
 *
 * What the approve-plan handler does around an approval: the growth check
 * before it (task 1622) and, after it, the decision journal, activity log,
 * deviation audit, queue sync and the advance to the next phase. Moved out of
 * workflow-handlers-plan.ts for its size; the behaviour is unchanged.
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import type { PlanGrowthGateVerdict } from '../../../services/workflow/plan-growth/plan-growth-gate';

const log = createLogger('routes:workflow:handlers:plan');

/**
 * Run the growth check for a person's approval. A UI approval is never stopped
 * (d7): the check only records it, and its failure is ignored.
 *
 * @param taskId - Task being approved / 承認するタスク
 * @param source - 'ui' or 'operator' / 承認元
 * @param language - Planner language for a redispatch / 再依頼の言語
 * @returns The gate's verdict / 判定
 */
export async function gatePlanApproval(
  taskId: number,
  source: string,
  language: 'ja' | 'en',
): Promise<PlanGrowthGateVerdict> {
  try {
    const { evaluatePlanGrowth } =
      await import('../../../services/workflow/plan-growth/plan-growth-gate');
    return await evaluatePlanGrowth(taskId, {
      approver: source === 'ui' ? 'ui' : 'operator',
      redispatch: true,
      language,
    });
  } catch (err) {
    log.warn({ err, taskId }, '[Workflow] Plan growth check failed');
    return source === 'ui'
      ? { verdict: 'pass', content: null }
      : { verdict: 'hold', reason: 'unreadable' };
  }
}

/** Input of runPlanApprovalEffects. */
export interface PlanApprovalEffectsInput {
  taskId: number;
  approved: boolean;
  reason: string | undefined;
  comment: unknown;
  source: string;
  language: 'ja' | 'en';
  previousStatus: string | null;
  newStatus: string;
  updatedTask: { title: string; themeId: number | null };
}

/**
 * Everything after the status update of an approval or rejection.
 *
 * @param input - The decision and the updated task / 判断と更新後のタスク
 * @returns The deviation audit outcome / 逸脱監査の結果
 */
export async function runPlanApprovalEffects(input: PlanApprovalEffectsInput) {
  const { taskId, approved, language } = input;
  // Decision journal: every human gate call becomes a calibratable
  // prediction (correct/wrong once the task reaches a terminal outcome), so
  // human approval accuracy is measurable against the auto-approve policy.
  // Fire-and-forget — journaling never blocks the approval.
  void import('../../../services/memory/decision-journal')
    .then(({ recordPlanDecision }) =>
      recordPlanDecision({
        taskId,
        approved,
        decidedBy: 'user',
        reason: input.reason ?? null,
        taskTitle: input.updatedTask.title,
        themeId: input.updatedTask.themeId,
      }),
    )
    .catch(() => {});

  await prisma.activityLog.create({
    data: {
      taskId,
      action: approved ? 'plan_approved' : 'plan_rejected',
      metadata: JSON.stringify({
        reason: input.reason,
        previousStatus: input.previousStatus,
        newStatus: input.newStatus,
      }),
      createdAt: new Date(),
    },
  });

  // Deviation audit (task 1218): counts / kinds / comment. Never blocks approval.
  const deviationAudit = await import('../deviation/deviation-handlers')
    .then(({ recordApprovalDeviationAudit }) =>
      recordApprovalDeviationAudit({
        taskId,
        decision: approved ? 'approved' : 'rejected',
        comment: typeof input.comment === 'string' ? input.comment : null,
        source: input.source,
      }),
    )
    .catch((err: unknown) => ({ saved: false as const, error: String(err) }));

  if (approved) {
    // Release waiting_approval queue items (also covers the subtask branch,
    // which never reaches resumeAfterApproval), then resume a paused theme.
    try {
      const { syncAfterPlanApprovalAndNotifyTheme } =
        await import('../../../services/workflow/plan-approval-queue-sync');
      await syncAfterPlanApprovalAndNotifyTheme(taskId);
    } catch (err) {
      log.warn({ err }, '[Workflow] Failed to notify ThemeAutoRunScheduler of plan approval');
    }

    try {
      const { AIOrchestra } = await import('../../../services/workflow/ai-orchestra');
      const orchestra = AIOrchestra.getInstance();

      // If the plan was split into subtasks, the parent does NOT implement
      // directly — enqueue the subtasks for sequential execution instead of
      // advancing the parent to its own implementer phase. Completing the last
      // subtask triggers the parent's integration verify.md (→ PR → done).
      const pendingSubtasks = await prisma.task.count({
        where: { parentId: taskId, status: { notIn: ['done', 'cancelled', 'archived'] } },
      });

      if (pendingSubtasks > 0) {
        await orchestra.enqueueSubtasksForExecution(taskId);
      } else {
        orchestra.handlePlanApproved(taskId).catch((err) => {
          log.warn(
            { err },
            `[Workflow] Orchestra resume failed for task ${taskId}, falling back to direct advance`,
          );
        });

        const { WorkflowOrchestrator } =
          await import('../../../services/workflow/workflow-orchestrator');
        WorkflowOrchestrator.getInstance()
          .advanceWorkflow(taskId, language)
          .then((result) => {
            log.info(
              `[Workflow] Auto-advance after approval for task ${taskId}: ${result.success ? 'success' : result.error}`,
            );
          })
          .catch((err) => {
            log.error({ err }, `[Workflow] Auto-advance after approval failed for task ${taskId}`);
          });
      }
    } catch (err) {
      log.error({ err }, '[Workflow] Failed to auto-advance after approval');
    }
  }
  return deviationAudit;
}
