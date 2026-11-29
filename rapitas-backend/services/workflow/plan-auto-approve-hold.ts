/**
 * plan-auto-approve-hold
 *
 * Records and announces a forbidden-change hold for plan auto-approval. Whether
 * a plan needs the hold is decided by forbidden-change-plan-hold.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import {
  PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE,
  type ForbiddenChangeHold,
} from './forbidden-change-plan-hold';
import { TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision/plan-decision-causes';

// NOTE: Logger name and wording are matched by log-health suppression rules.
const log = createLogger('plan-auto-approve');

/**
 * Tells a human once that a plan is parked for a forbidden-change override. Stagnation
 * detection now treats a fresh hold as a deliberate wait (#1205), so this notice is
 * what keeps the wait visible. Never throws — a notify problem must not alter the hold.
 */
async function notifyPlanHold(
  taskId: number,
  themeId: number | null,
  instruction: string,
): Promise<void> {
  try {
    const { notifyOnce, taskLabel } = await import('./auto-run/auto-run-notifications-shared');
    const label = await taskLabel(taskId);
    await notifyOnce({
      type: 'auto_run_awaiting_approval',
      themeId,
      taskId,
      title: '計画の承認待ち（人間の override が必要）',
      message: `「${label}」の計画は禁止変更を宣言しているため自動承認されません。${instruction}`,
    });
  } catch (err) {
    log.error({ err, taskId }, '[plan-auto-approve] plan-hold notification failed');
  }
}

/**
 * Record the hold as a transition, so the history says why the task is waiting
 * rather than leaving a silent plan_created, and notify on the first one.
 *
 * @param taskId - Held task. / 保留中のタスク
 * @param themeId - Task's theme, null when none. / テーマID
 * @param hold - Declared paths and operator instruction. / 保留理由
 */
export async function recordForbiddenChangeHold(
  taskId: number,
  themeId: number | null,
  hold: ForbiddenChangeHold,
): Promise<void> {
  // Read BEFORE recording: a re-save/heal re-records the hold, and must not re-notify.
  const previous = await prisma.workflowTransition
    .findFirst({
      where: { taskId, NOT: { cause: TASK_DESCRIPTION_UPDATED_CAUSE } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { cause: true },
    })
    .catch(() => null);
  await recordTransition({
    taskId,
    fromStatus: 'plan_created',
    toStatus: 'plan_created',
    actor: 'system',
    cause: PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE,
    phase: 'plan',
    metadata: { paths: hold.paths, instruction: hold.instruction },
  }).catch(() => {});
  log.warn(
    { taskId, paths: hold.paths },
    '[plan-auto-approve] auto-approval withheld — plan needs a human forbidden-change override',
  );
  if (previous?.cause !== PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE) {
    await notifyPlanHold(taskId, themeId, hold.instruction);
  }
}
