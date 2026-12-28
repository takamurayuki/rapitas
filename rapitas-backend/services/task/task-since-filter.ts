/**
 * Task since filter
 *
 * Builds the OR conditions of the incremental `GET /tasks?since=` fetch. The
 * remaining filters (theme, status, ...) stay in the route.
 */
import type { Prisma, PrismaClient } from '../../generated/prisma-postgres';
import {
  STAGE_FINISHED_EVENT,
  STAGE_STARTED_EVENT,
  STAGES_SETTLED_EVENT,
} from '../workflow/verify-stage/stage-types';
import { AWAITING_REQUIRED_MERGE_CAUSE } from '../workflow/awaiting-ci';
import { AUTO_MERGE_HELD_CAUSE, MERGE_STOPPED_CAUSES } from '../workflow/record-only-causes';

/** Records that change the card's merge word without touching the task row. */
const MERGE_DISPLAY_CAUSES = [
  AUTO_MERGE_HELD_CAUSE,
  ...MERGE_STOPPED_CAUSES,
  'ci_repair',
  AWAITING_REQUIRED_MERGE_CAUSE,
];

/**
 * Surface a parent when EITHER it changed OR any of its subtasks changed. A
 * subtask status change does not bump the parent's updatedAt, so without the
 * subtask clause the parent's nested `subtasks` (and the card's progress bar /
 * status) never refreshed.
 *
 * Queue items count as a change too: parking at acquisition, clearing a CI
 * repair yield and cancelling on stop write only WorkflowQueueItem, so the
 * card's hold badge would otherwise never appear or never go away.
 *
 * So do the post-verify stage records: they only write TimelineEvent rows.
 * Auto-merge holds, stops, CI repairs and the return to the merge wait may only write
 * WorkflowTransition rows (task 2074, 2350).
 *
 * NOTE: A restart needs no extra resend — the startup sweep writes an
 * interrupted record for every stage the restart cut off.
 *
 * @param prisma - Prisma client. / Prismaクライアント
 * @param since - Boundary of the previous fetch. / 前回取得の境界
 * @returns Conditions to pass as `where.OR`, and `complete: false` when the queue
 *   or the stage records could not be read — the caller must then keep the old boundary. / where.OR の
 *   条件と、キューを読めたか(false なら境界を進めない)
 */
export async function buildTaskSinceConditions(
  prisma: PrismaClient,
  since: Date,
): Promise<{ conditions: Prisma.TaskWhereInput[]; complete: boolean }> {
  const base: Prisma.TaskWhereInput[] = [
    { updatedAt: { gt: since } },
    { subtasks: { some: { updatedAt: { gt: since } } } },
  ];
  try {
    // Not narrowed by `result`: a rewritten result would hide the removal.
    const items = await prisma.workflowQueueItem.findMany({
      where: { updatedAt: { gt: since } },
      select: { taskId: true },
    });
    const events = await prisma.timelineEvent.findMany({
      where: {
        eventType: { in: [STAGE_STARTED_EVENT, STAGE_FINISHED_EVENT, STAGES_SETTLED_EVENT] },
        createdAt: { gt: since },
      },
      select: { correlationId: true },
    });
    const merges = await prisma.workflowTransition.findMany({
      where: { cause: { in: MERGE_DISPLAY_CAUSES }, createdAt: { gt: since } },
      select: { taskId: true },
    });
    // stageCorrelationId's shape.
    const staged = events.flatMap(({ correlationId }) => {
      const id = Number(correlationId?.replace(/^task-/, ''));
      return Number.isSafeInteger(id) && id > 0 ? [id] : [];
    });
    const merged = merges.map((row) => row.taskId);
    const ids = [...new Set([...items.map((item) => item.taskId), ...staged, ...merged])];
    if (ids.length === 0) return { conditions: base, complete: true };
    const queued = [{ id: { in: ids } }, { subtasks: { some: { id: { in: ids } } } }];
    return { conditions: [...base, ...queued], complete: true };
  } catch {
    // The list must still load. A queue-only change in this window is not lost
    // as long as the caller asks for the same window again.
    return { conditions: base, complete: false };
  }
}
