/**
 * plan-human-hold
 *
 * Resolves why a plan must wait for a human (schema change, protected path or an
 * unreadable plan), records that wait and notifies once. Not responsible for the
 * auto-approve settings or for flipping the task status.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import {
  resolveForbiddenChangePlanHold,
  PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE,
} from './forbidden-change-plan-hold';
import { findProtectedPlanPaths } from './protected-plan-paths';
import { TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision/plan-decision-causes';

const log = createLogger('workflow:plan-human-hold');

/** Paths listed in a notification before it is cut off. */
const NOTIFY_PATH_LIMIT = 5;

/** Why a plan is waiting for a human. */
export interface PlanHumanHold {
  /** Union of schema and protected paths. / 対象パスの和集合 */
  paths: string[];
  /** Paths held by the schema-override gate. / スキーマ保留のパス */
  schemaPaths: string[];
  /** Protected paths found in the plan. / 保護パス */
  protectedPaths: string[];
  /** What the operator should do. / 運用者向けの指示 */
  instruction: string;
  /** The plan could not be read, so it cannot be cleared. / 計画の読み取り失敗 */
  unreadable: boolean;
}

/** `a, b, … ほか N 件` for a notification body. */
function summarize(paths: string[]): string {
  const rest = paths.length - NOTIFY_PATH_LIMIT;
  const head = paths.slice(0, NOTIFY_PATH_LIMIT).join(', ');
  return rest > 0 ? `${head} ほか ${rest} 件` : head;
}

/**
 * Whether this task's plan needs a human before it may be approved. Fails CLOSED
 * on a read error: nothing after plan approval asks a human about protected
 * paths. A task with no plan row yet is not held, because the effective
 * auto-approve setting is also asked before the plan is saved.
 *
 * @param taskId - Task whose plan is judged. / 対象タスク
 * @returns The hold, or null when auto-approval may proceed. / 保留内容、無ければ null
 */
export async function resolvePlanHumanHold(taskId: number): Promise<PlanHumanHold | null> {
  const schemaHold = await resolveForbiddenChangePlanHold(taskId);
  let protectedPaths: string[] = [];
  let unreadable = false;
  try {
    const plan = await prisma.workflowFile.findFirst({
      where: { taskId, fileType: 'plan' },
      orderBy: { updatedAt: 'desc' },
      select: { content: true },
    });
    protectedPaths = findProtectedPlanPaths(plan?.content);
  } catch (err) {
    log.warn({ err, taskId }, '[plan-human-hold] plan unreadable — holding auto-approval');
    unreadable = true;
  }
  if (!schemaHold && !unreadable && protectedPaths.length === 0) return null;

  const schemaPaths = schemaHold?.paths ?? [];
  const instruction =
    schemaHold?.instruction ??
    (unreadable
      ? `タスク #${taskId} の計画を読み取れないため自動承認しません。計画を確認して承認か差し戻しをしてください。`
      : `タスク #${taskId} の計画は保護パスの変更を含みます: ${summarize(protectedPaths)}。内容を確認して承認か差し戻しをしてください。`);
  return {
    paths: [...new Set([...schemaPaths, ...protectedPaths])],
    schemaPaths,
    protectedPaths,
    instruction,
    unreadable,
  };
}

/** Notification title and body matching the kind of hold. */
async function notifyHold(
  taskId: number,
  themeId: number | null,
  hold: PlanHumanHold,
): Promise<void> {
  try {
    const { notifyOnce, taskLabel } = await import('./auto-run/auto-run-notifications-shared');
    const label = await taskLabel(taskId);
    const others = hold.protectedPaths.filter((p) => !p.includes('prisma/schema'));
    let title = '計画の承認待ち（保護パスの変更）';
    let message = `「${label}」: ${hold.instruction}`;
    if (hold.schemaPaths.length > 0) {
      title = '計画の承認待ち（人間の override が必要）';
      message = `「${label}」の計画は禁止変更を宣言しているため自動承認されません。${hold.instruction}`;
      if (others.length > 0) message += ` 保護パスの変更も含みます: ${summarize(others)}`;
    } else if (hold.unreadable) {
      title = '計画の承認待ち（計画の読み取り失敗）';
    }
    await notifyOnce({
      type: 'auto_run_awaiting_approval',
      themeId,
      taskId,
      title,
      message,
    });
  } catch (err) {
    log.error({ err, taskId }, '[plan-human-hold] plan-hold notification failed');
  }
}

/**
 * Record the wait in the transition history (so it is not a silent plan_created)
 * and notify unless the newest transition is already this hold. Never throws.
 *
 * @param taskId - Held task. / 保留中のタスク
 * @param hold - Result of resolvePlanHumanHold. / 保留内容
 */
export async function recordPlanHumanHold(taskId: number, hold: PlanHumanHold): Promise<void> {
  try {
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
      metadata: {
        paths: hold.paths,
        protectedPaths: hold.protectedPaths,
        instruction: hold.instruction,
        unreadable: hold.unreadable,
      },
    }).catch((err) => {
      log.warn({ err, taskId }, '[plan-human-hold] Failed to record the hold');
    });
    if (previous?.cause === PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE) return;
    const task = await prisma.task
      .findUnique({ where: { id: taskId }, select: { themeId: true } })
      .catch(() => null);
    await notifyHold(taskId, task?.themeId ?? null, hold);
  } catch (err) {
    log.error({ err, taskId }, '[plan-human-hold] Failed to record the hold');
  }
}
