/**
 * recheck-companion-mark
 *
 * Writes the implementer re-check mark of a companion admitted without a plan
 * (task 1572). Moved out of companion-selection.ts (file-size limit, task
 * 1673). Not responsible for deciding whether the companion is admitted.
 */
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { createLogger } from '../../../../../config/logger';
import { writePendingMark } from './recheck-state';
import type { PlanlessAdmission } from '../parallel-filter';

const log = createLogger('companion-selection');

/** The writer override selection accepts (tests). */
export interface RecheckMarkDeps {
  /** Writes the re-check mark of a planless companion; throws on failure (task 1572). */
  writeRecheckMark?: (input: {
    taskId: number;
    themeId: number;
    workflowStatus: string | null;
  }) => Promise<void>;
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
