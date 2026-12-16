/**
 * plan-auto-approve policy
 *
 * The read-only questions behind auto-approval (manual rejection hold, effective
 * setting). Not responsible for flipping the task status (plan-auto-approve.ts)
 * or for recording a hold (plan-human-hold.ts).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { resolvePlanHumanHold } from './plan-human-hold';

const log = createLogger('plan-auto-approve');

/**
 * Read-only check: does a manual rejection currently hold auto-approve for
 * this task? A manual rejection remains a human gate until a later manual
 * approval. Does not mutate state.
 *
 * @param taskId - Task to check. / 対象タスク
 * @returns True while a manual rejection is in effect. / 却下保留中かどうか
 */
export async function isManualPlanApprovalHeld(taskId: number): Promise<boolean> {
  try {
    const decision = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: { in: ['manual_plan_rejected', 'manual_plan_approved'] } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { cause: true },
    });
    return decision?.cause === 'manual_plan_rejected';
  } catch (err) {
    log.warn({ err, taskId }, '[plan-auto-approve] Cannot verify manual approval; holding');
    return true;
  }
}

/** Transition causes that record plan.md being saved (again). */
const PLAN_SAVE_CAUSES = ['file_saved:plan', 'phase_completed:planner'] as const;

/**
 * Read-only check: was the current plan.md rejected by a person and not re-saved
 * since? Unlike isManualPlanApprovalHeld, a later plan save lifts the hold, so the
 * runner may judge the re-made plan again. A later manual approval lifts it too.
 *
 * NOTE: Kept separate from isManualPlanApprovalHeld on purpose — its other callers
 * (guards, approval-pause-release, resolveEffectiveAutoApprovePlan) rely on the
 * hold lasting until a human approves (task 1952).
 *
 * @param taskId - Task to check. / 対象タスク
 * @param db - Client to read with; pass the open transaction to check inside it. / 読み取り用クライアント
 * @returns True while the newest plan-related record is a manual rejection; also
 * true when the records cannot be read (fail closed). / 差し戻し後に未保存なら true
 */
export async function isPlanRejectedSinceLastSave(
  taskId: number,
  db: Pick<typeof prisma, 'workflowTransition'> = prisma,
): Promise<boolean> {
  try {
    const latest = await db.workflowTransition.findFirst({
      where: {
        taskId,
        cause: { in: ['manual_plan_rejected', 'manual_plan_approved', ...PLAN_SAVE_CAUSES] },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { cause: true },
    });
    return latest?.cause === 'manual_plan_rejected';
  } catch (err) {
    log.warn({ err, taskId }, '[plan-auto-approve] Cannot read plan rejection; holding');
    return true;
  }
}

/**
 * Resolves whether the plan WILL be auto-approved for this task: task-level flag
 * OR the global userSettings flag OR (for subtasks) the subtask flag — the SAME
 * condition maybeAutoApprovePlan uses to flip the status.
 *
 * NOTE: the agent prompt must branch on this EFFECTIVE value, not just the
 * task-level flag. Otherwise, with only the global setting enabled, the prompt
 * tells the agent to "stop and wait for approval" while the plan is silently
 * auto-approved — so the run ends at plan.md and never implements.
 *
 * @param taskId - Task whose plan policy is being resolved. / 対象タスク
 * @returns True when the plan will be auto-approved. / 自動承認されるか
 */
export async function resolveEffectiveAutoApprovePlan(taskId: number): Promise<boolean> {
  const [userSettings, task] = await Promise.all([
    prisma.userSettings.findFirst().catch(() => null),
    prisma.task
      .findUnique({ where: { id: taskId }, select: { autoApprovePlan: true, parentId: true } })
      .catch(() => null),
  ]);
  if (!task) return false;
  if (await isManualPlanApprovalHeld(taskId)) return false;
  // A plan that commits to a human-override-only change cannot be completed by
  // auto-approving it — the verify-time gate would refuse the result after the
  // whole implementation was paid for (task 1100: 41 files, task 1103: a full
  // implement+verify round). Hold here and let the human answer the same
  // question for the price of one planner run. A protected-path change waits too
  // (task 1601): plan approval is the only human check it ever gets.
  if (await resolvePlanHumanHold(taskId)) return false;
  const isSubtask = task.parentId !== null && task.parentId !== undefined;
  const settings = userSettings as Record<string, unknown> | null;
  return (
    !!task.autoApprovePlan ||
    !!settings?.autoApprovePlan ||
    (isSubtask && !!settings?.autoApproveSubtaskPlan)
  );
}
