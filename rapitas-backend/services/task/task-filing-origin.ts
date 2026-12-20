/**
 * task-filing-origin
 *
 * Which task filed which task (task 2120), kept as ActivityLog rows on the
 * filing task. Not responsible for judging the filed tasks' contents.
 *
 * NOTE: The database is imported lazily, so a context test's replacement of
 * `config/database` applies and no real database is opened.
 */
import { createLogger } from '../../config/logger';
import { withTaskLifecycleLock } from '../workflow/task-lifecycle-lock';

const logger = createLogger('task-filing-origin');

/** ActivityLog action of a filing record; the row's taskId is the filing task. */
const TASK_FILED_ACTION = 'task_filed';

/** A filed task, as the verifier needs it. */
export interface FiledTask {
  id: number;
  title: string;
  description: string | null;
  priority: string;
  status: string;
  workflowStatus: string | null;
  autoRunExcluded: boolean;
  acceptanceCriteria: string | null;
}

/** The filed task id a record names, or null for a row that cannot be read. */
function filedIdOf(metadata: string | null): number | null {
  if (!metadata) return null;
  try {
    const id = (JSON.parse(metadata) as { filedTaskId?: unknown } | null)?.filedTaskId;
    return typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

async function filedIds(originTaskId: number): Promise<number[]> {
  const { prisma } = await import('../../config/database');
  const logs = await prisma.activityLog.findMany({
    where: { taskId: originTaskId, action: TASK_FILED_ACTION },
    select: { metadata: true },
  });
  const ids = logs.map((log) => filedIdOf(log.metadata));
  return [...new Set(ids.filter((id): id is number => id !== null))];
}

/**
 * Record that originTaskId filed filedTaskId, once per pair. An absent or
 * unknown origin records nothing; a failure is logged and never thrown, so the
 * filing or update itself still succeeds.
 *
 * @param originTaskId - Filing task as sent by the caller / 元のタスクの番号(呼び出し元の値)
 * @param filedTaskId - The filed task / 起票されたタスクの番号
 */
export async function recordTaskFiling(originTaskId: unknown, filedTaskId: number): Promise<void> {
  if (typeof originTaskId !== 'number' || !Number.isInteger(originTaskId)) return;
  if (originTaskId <= 0 || originTaskId === filedTaskId) return;
  try {
    // Check and create under one lock, so a doubled send leaves one row.
    await withTaskLifecycleLock(filedTaskId, async () => {
      const { prisma } = await import('../../config/database');
      const origin = await prisma.task.findUnique({
        where: { id: originTaskId },
        select: { id: true, workspaceId: true },
      });
      if (!origin || (await filedIds(originTaskId)).includes(filedTaskId)) return;
      await prisma.activityLog.create({
        data: {
          taskId: originTaskId,
          workspaceId: origin.workspaceId,
          action: TASK_FILED_ACTION,
          metadata: JSON.stringify({ filedTaskId }),
        },
      });
    });
  } catch (err) {
    logger.warn({ err, originTaskId, filedTaskId }, 'Failed to record the filing origin');
  }
}

/**
 * The tasks a task filed that still exist.
 *
 * @param originTaskId - Filing task / 元のタスクの番号
 * @returns The filed tasks, without duplicates / 起票されたタスク(重複なし)
 * @throws {Error} When the database cannot be read / DBを読めないとき
 */
export async function readFiledTasks(originTaskId: number): Promise<FiledTask[]> {
  const ids = await filedIds(originTaskId);
  if (ids.length === 0) return [];
  const { prisma } = await import('../../config/database');
  return prisma.task.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      title: true,
      description: true,
      priority: true,
      status: true,
      workflowStatus: true,
      autoRunExcluded: true,
      acceptanceCriteria: true,
    },
  });
}
