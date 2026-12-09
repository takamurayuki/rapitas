/**
 * Artifact Reuse Decisions
 *
 * Tells the reuse reconciler whether the operator's decisions changed after the
 * saved plan.md was last checked against them. Not responsible for judging a
 * plan against decisions (plan-decision-gate does that).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import {
  collectOperatorDecisions,
  hashDecisions,
  hashText,
} from './plan-decision/operator-decisions';
import { PLAN_DECISION_CHECKED_CAUSE } from './plan-decision/plan-decision-causes';

const log = createLogger('artifact-reuse-decisions');

/**
 * Whether the decisions differ from the set the saved plan was last checked
 * against. A carve-out adds a decision (task 1888): reusing the plan that was
 * checked before it fast-forwards to a conflict the planner was never asked to
 * avoid.
 *
 * NOTE: No check row, or a check made for another plan.md, is not a change —
 * a task without a recorded check reuses as before. A read failure counts as
 * changed: approving past decisions we could not read is the accident this
 * guards against, and the cost of being wrong is one extra planner run.
 *
 * @param taskId - Task whose plan is a reuse candidate. / 対象タスク
 * @param plan - Content of the candidate plan.md. / 再利用候補の plan.md
 * @returns True when the plan must not be reused. / 再利用してはいけないとき true
 */
export async function decisionsChangedSinceCheck(taskId: number, plan: string): Promise<boolean> {
  try {
    const rows = await prisma.workflowTransition.findMany({
      where: { taskId, cause: PLAN_DECISION_CHECKED_CAUSE },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, metadata: true },
    });
    const latest = [...rows].sort((a, b) => b.id - a.id)[0];
    if (!latest) return false;
    const meta = JSON.parse(latest.metadata ?? '{}') as Record<string, unknown>;
    if (meta.planHash !== hashText(plan) || typeof meta.decisionsHash !== 'string') return false;
    const current = hashDecisions(await collectOperatorDecisions(taskId));
    return current !== meta.decisionsHash;
  } catch (err) {
    log.warn(
      { err, taskId },
      '[artifact-reuse-decisions] could not compare decisions — not reusing',
    );
    return true;
  }
}
