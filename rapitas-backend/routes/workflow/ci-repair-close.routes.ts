/**
 * ci-repair-close routes
 *
 * POST /workflow/tasks/:taskId/ci-repair-round/close — an operator closes an
 * open CI-repair round with a reason (task 1751), for rounds the watcher cannot
 * prove closed (ci-repair-round/settle.ts). No git or CI check happens here and
 * nothing is merged: the watcher's ordinary merge path still decides.
 *
 * NOTE: X-Rapitas-Source is self-declared, not authentication — the same
 * boundary as the other human-only workflow routes. Refusals are logged only;
 * a refused request writes nothing.
 */
import { Elysia } from 'elysia';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import {
  AWAITING_MERGE_CAUSE,
  readCiRepairRound,
  type RoundDb,
} from '../../services/workflow/ci-repair-round/round-state';
import { CI_REPAIR_SETTLED_CAUSE } from '../../services/workflow/ci-repair-round/settle';
import { isRepairQueueItem } from '../../services/workflow/ci-repair-round/settle-judge';
import { humanSourceLabel } from '../../utils/common/human-source';
import { isValidEntityId } from '../../utils/common/id-validation';

const log = createLogger('routes:ci-repair-close');

/** Only a person at the UI may close a round. */
const CLOSE_SOURCE_LABELS: Record<string, string> = { ui: 'ユーザー操作' };
/** `blocked` is included for rounds whose repair publication failed. */
const CLOSABLE_STATUSES = ['in-progress', 'in_progress', 'blocked'];
const MAX_REASON_CHARS = 500;

type AbortReason = 'task_changed' | 'round_unreadable' | 'not_in_round' | 'queue_changed';

/** Thrown inside the transaction to roll every write back. */
class CloseAbort extends Error {
  constructor(readonly reason: AbortReason) {
    super(reason);
  }
}

interface CloseWrite {
  taskId: number;
  task: { status: string; workflowStatus: string | null };
  closedBy: string;
  reason: string;
}

/**
 * Task state, cancelled repair items and both records, all or nothing.
 *
 * @returns Ids of the cancelled queue items / 取り消した項目のID
 * @throws {CloseAbort} When the task, round or queue changed since it was read / 読み取り後の変化
 */
async function writeClose({ taskId, task, closedBy, reason }: CloseWrite): Promise<number[]> {
  return prisma.$transaction(async (tx) => {
    const cas = await tx.task.updateMany({
      where: { id: taskId, status: task.status, workflowStatus: task.workflowStatus },
      data: { status: 'in-progress', workflowStatus: 'verify_done', updatedAt: new Date() },
    });
    if (cas.count !== 1) throw new CloseAbort('task_changed');
    // NOTE: Re-read AFTER the CAS took the write lock. A double send can leave
    // status and workflowStatus matching, so the CAS alone does not stop it.
    const round = await readCiRepairRound(taskId, tx as unknown as RoundDb);
    if (!round) throw new CloseAbort('round_unreadable');
    if (!round.inRound) throw new CloseAbort('not_in_round');

    const queued = await tx.workflowQueueItem.findMany({
      where: { taskId, status: 'queued' },
      select: { id: true, priority: true, result: true },
    });
    const cancelled: number[] = [];
    for (const item of queued.filter(isRepairQueueItem)) {
      const res = await tx.workflowQueueItem.updateMany({
        where: { id: item.id, status: 'queued' },
        data: {
          status: 'cancelled',
          completedAt: new Date(),
          errorMessage: 'ci repair closed by operator',
        },
      });
      if (res.count !== 1) throw new CloseAbort('queue_changed');
      cancelled.push(item.id);
    }

    const row = { taskId, toStatus: 'verify_done', actor: 'user', phase: 'verify' };
    await tx.workflowTransition.create({
      data: {
        ...row,
        fromStatus: task.workflowStatus,
        // The same cause as the watcher's close: only it lifts a CI-failure park.
        cause: CI_REPAIR_SETTLED_CAUSE,
        metadata: JSON.stringify({
          source: 'operator',
          closedBy,
          reason,
          failedHead: round.failedHeadSha,
          fromTaskStatus: task.status,
          cancelledQueueItemIds: cancelled,
        }),
      },
    });
    // Written after the settle row so the round reads as closed (round-state compares with `>`).
    await tx.workflowTransition.create({
      data: {
        ...row,
        fromStatus: 'verify_done',
        cause: AWAITING_MERGE_CAUSE,
        metadata: JSON.stringify({ source: CI_REPAIR_SETTLED_CAUSE, closedBy }),
      },
    });
    return cancelled;
  });
}

const ciRepairCloseRoute = new Elysia({ prefix: '/workflow' }).post(
  '/tasks/:taskId/ci-repair-round/close',
  async (ctx) => {
    const params = ctx.params as { taskId: string };
    const headers = ctx.headers as Record<string, string | undefined> | undefined;
    const rawSource = headers?.['x-rapitas-source'];
    const refuse = (status: number, error: string, err?: unknown) => {
      log.warn(
        { err, taskId: params.taskId, source: rawSource ?? null, status, error },
        '[ci-repair-close] Refused',
      );
      ctx.set.status = status;
      return { success: false, error };
    };

    if (!isValidEntityId(params.taskId)) return refuse(400, 'invalid taskId');
    const taskId = Number(params.taskId);
    const closedBy = humanSourceLabel(rawSource, CLOSE_SOURCE_LABELS);
    if (!closedBy) {
      return refuse(403, 'CI 修理の回を閉じるには人間の操作が必要です（X-Rapitas-Source: ui）。');
    }
    const body = ctx.body as { reason?: unknown } | null | undefined;
    const trimmed = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!trimmed) return refuse(400, '回を閉じる理由（reason）を指定してください。');

    let task: CloseWrite['task'] | null;
    try {
      task = await prisma.task.findUnique({
        where: { id: taskId },
        select: { status: true, workflowStatus: true },
      });
    } catch (err) {
      return refuse(500, 'task_unreadable', err);
    }
    if (!task) return refuse(404, 'not_found');
    // A finished or cancelled task must never be written back into the merge path.
    if (!CLOSABLE_STATUSES.includes(task.status) || task.workflowStatus === 'completed') {
      return refuse(409, 'status_ineligible');
    }
    const round = await readCiRepairRound(taskId, prisma as unknown as RoundDb);
    if (!round) return refuse(500, 'round_unreadable');
    if (!round.inRound) return refuse(409, 'not_in_round');

    let cancelledQueueItemIds: number[];
    try {
      cancelledQueueItemIds = await writeClose({
        taskId,
        task,
        closedBy,
        reason: trimmed.slice(0, MAX_REASON_CHARS),
      });
    } catch (err) {
      if (!(err instanceof CloseAbort)) return refuse(500, 'write_failed', err);
      return refuse(err.reason === 'round_unreadable' ? 500 : 409, err.reason);
    }
    log.info({ taskId, closedBy, cancelledQueueItemIds }, '[ci-repair-close] Round closed');
    return { success: true, taskId, workflowStatus: 'verify_done', cancelledQueueItemIds };
  },
);

export default ciRepairCloseRoute;
