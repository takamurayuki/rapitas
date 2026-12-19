/**
 * recheck-companion-mark
 *
 * Writes the implementer re-check mark of a companion admitted without a plan
 * (task 1572). Moved out of companion-selection.ts (file-size limit, task
 * 1673), and the mark of a still-researching task it was admitted next to
 * (task 2052). Not responsible for deciding whether the companion is admitted.
 */
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { createLogger } from '../../../../../config/logger';
import { readRecheckMark, writePendingMark } from './recheck-state';
import { isBeforeImplementation } from './recheck-planning-active';
import { writeRecheckPassed } from './recheck-passed';
import type { WorkflowStatus } from '../../../workflow-types';
import type { PlanlessAdmission } from '../parallel-filter';

const log = createLogger('companion-selection');

/** The writer override selection accepts (tests). */
export interface RecheckMarkDeps {
  /** Writes the re-check mark of a planless companion; throws on failure (task 1572). */
  writeRecheckMark?: (input: {
    taskId: number;
    themeId: number;
    workflowStatus: string | null;
    reason?: string;
  }) => Promise<void>;
}

/**
 * Mark the researching tasks a planned candidate is admitted next to, so each
 * compares itself with the candidate once its own plan exists (task 2052).
 *
 * NOTE: the status is read before and after the write. An opponent approved in
 * between may already be past its re-check, so the mark is cancelled and the
 * candidate is refused. An unconsumed mark is left alone: rewriting it would
 * move the task back in the waiting order.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme used when the opponent row names none / 予備のテーマID
 * @param opponentIds - Researching tasks without a plan / 調査中の相手
 * @param deps - Test overrides / テスト用差し替え
 * @returns False when any opponent could not be marked safely / 安全に印を書けなければ false
 */
export async function markPlanningOpponents(
  prisma: unknown,
  themeId: number | null,
  opponentIds: number[],
  deps: RecheckMarkDeps,
): Promise<boolean> {
  const read = (id: number) =>
    (prisma as PrismaClient).task.findUnique({
      where: { id },
      select: { workflowStatus: true, workflowMode: true, themeId: true },
    });
  const write = deps.writeRecheckMark ?? ((input) => writePendingMark(prisma, input));
  for (const taskId of opponentIds) {
    try {
      if ((await readRecheckMark(prisma, taskId)).pending) continue;
      const row = await read(taskId);
      if (!row || !isBeforeImplementation(row.workflowStatus, row.workflowMode)) return false;
      await write({
        taskId,
        // Only informational in the row's metadata; 0 = a task without a theme.
        themeId: row.themeId ?? themeId ?? 0,
        workflowStatus: row.workflowStatus,
        reason: 'planning_active',
      });
      const after = await read(taskId);
      if (!after || !isBeforeImplementation(after.workflowStatus, after.workflowMode)) {
        const status = (after?.workflowStatus ?? 'draft') as WorkflowStatus;
        await writeRecheckPassed(prisma, taskId, status, []);
        return false;
      }
    } catch (err) {
      log.error({ err, taskId }, 're-check mark of a researching task failed');
      return false;
    }
  }
  return true;
}

/**
 * Write the re-check mark when the selected companion was admitted without a plan.
 *
 * NOTE: decided from the filter's verdict, not a re-read — a plan saved or a
 * status advanced between the filter and here used to drop the mark (F1).
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param taskId - Selected task / 選定したタスク
 * @param admission - Verdict the filter admitted it on; missing → mark (safe side) / 選定時の判定
 * @param deps - Test overrides / テスト用差し替え
 * @returns False when a needed mark could not be written / 必要な印を書けなければ false
 */
export async function markPlanlessCompanion(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
  admission: PlanlessAdmission | undefined,
  deps: RecheckMarkDeps,
): Promise<boolean> {
  const opponents = admission?.planningOpponentIds ?? [];
  if (!(await markPlanningOpponents(prisma, themeId, opponents, deps))) return false;
  if (admission && !admission.planless) return true;
  try {
    const workflowStatus = admission?.workflowStatus ?? null;
    const write = deps.writeRecheckMark ?? ((input) => writePendingMark(prisma, input));
    await write({ taskId, themeId, workflowStatus });
    return true;
  } catch (err) {
    log.error({ err, themeId, taskId }, 're-check mark write failed — companion not added');
    return false;
  }
}
