/**
 * merge-wait-reason-status
 *
 * Marks task-list rows whose merge is held because auto-run is off (task 2074). Read-only; the
 * judgement itself lives in services/workflow/awaiting-ci-display.ts.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { isCiWaitTask } from '../workflow/awaiting-ci';
import { readDisplayMergeWait } from '../workflow/awaiting-ci-display';
import type { TaskLikeForAutoRunCardStatus } from './auto-run-card-status';

/**
 * Set `autoRunMergeHeld` on every such task, nested subtasks included. A task whose state cannot
 * be read stays unmarked.
 *
 * @param prisma - Prisma client. / Prismaクライアント
 * @param tasks - Task list to annotate in place. / 注釈対象のタスク一覧
 */
export async function attachMergeHeldStatus(
  prisma: PrismaClient,
  tasks: TaskLikeForAutoRunCardStatus[],
): Promise<void> {
  for (const task of tasks) {
    if (task.themeId != null && isCiWaitTask(task)) {
      const wait = await readDisplayMergeWait(task.id, prisma).catch(() => null);
      if (wait?.autoRunOff) task.autoRunMergeHeld = true;
    }
    if (task.subtasks?.length) await attachMergeHeldStatus(prisma, task.subtasks);
  }
}
