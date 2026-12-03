/**
 * auto-run-release-awaiting-decision
 *
 * Scheduler-tick hand-back of a theme slot held by a task that came to wait on a human between
 * its selection and its dequeue (task 1595). The claim refuses such a task but leaves its item
 * `queued`, which keeps the theme slot and the global slot. The item is parked with a `decision`
 * mark, the slot is released and the theme selects its next task; selection claims the item again
 * once nothing waits on a human.
 *
 * Not responsible for judging the decision (parallel/decision-wait.ts), for plan approval waits
 * (auto-run-release-awaiting-approval.ts), nor for taking the task lifecycle lock — the caller
 * (advanceActiveTaskLocked) already decides under it.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { logCycleEvent } from '../../observability';
import { parseParkResult, isParkableResult, type ParkMark } from './parallel/parked-mark';
import { parkQueueItem } from './parallel/parked-item';
import { claimReleasedParked } from './parallel/parked-selection';
import { releaseThemeSlot } from './parallel/theme-active-set';
import { isTaskDecisionPending } from './parallel/decision-wait';
import { hasInFlightAgent, holdsSlot } from './auto-run-release-awaiting-approval';
import { broadcastAutoRunUpdateImpl } from './auto-run-lifecycle';
import { selectAndEnqueueNextTask } from './auto-run-advance-select';

const log = createLogger('auto-run-release-awaiting-decision');

/** Items already recorded as unparkable, so the record is written once per item. */
const unparkableReported = new Set<number>();

/** Test seams; unused in production. */
export interface DecisionParkHooks {
  /** After the mark is written, before the slot is released. */
  afterPark?: () => Promise<void>;
  /** Replaces the human-wait check. */
  decisionPending?: (taskId: number) => Promise<boolean>;
}

type DecisionParkOutcome = 'released' | 'parked_without_slot' | 'kept';

interface TaskRow {
  parentId: number | null;
  status: string;
  workflowStatus: string | null;
  workflowDisabled: boolean;
}

/** The decision-wait mark: no peers, no expiry — only a human decision ends it. */
function decisionMark(): ParkMark {
  return {
    kind: 'decision',
    peerTaskIds: [],
    peerPrNumbers: [],
    files: [],
    since: new Date().toISOString(),
    until: null,
    reason: 'waiting on a human decision',
  };
}

/** Whether selection can pick the task again (see tick/candidate-query.ts). */
function isReclaimable(task: TaskRow): boolean {
  // Same exclusions as hasDecisionParkedWork: a mark selection cannot lift would strand the item.
  if (task.parentId != null || task.workflowDisabled) return false;
  if (task.status === 'todo') return true;
  return (
    task.status === 'in-progress' &&
    task.workflowStatus !== 'verify_done' &&
    task.workflowStatus !== 'completed'
  );
}

async function releaseSlot(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
  recovered: boolean,
): Promise<DecisionParkOutcome> {
  const freed = await releaseThemeSlot(prisma, themeId, taskId, 'released');
  if (freed === 'not_member') return 'parked_without_slot';
  logCycleEvent('task.skipped', {
    theme: themeId,
    task: taskId,
    cause: 'decision_wait_slot_released',
    recovered,
    msg: 'task waits on a human decision — slot given back, item parked until it is decided',
  });
  broadcastAutoRunUpdateImpl(themeId);
  return 'released';
}

/** The queued item and task to act on with the human-wait answer, or null to leave them alone. */
async function readDecisionWait(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
  hooks: DecisionParkHooks,
) {
  const model = (prisma as { workflowQueueItem?: { findFirst?: unknown } }).workflowQueueItem;
  // Older test doubles have no findFirst: keep the legacy path.
  if (typeof model?.findFirst !== 'function') return null;
  // The task is read first, like the approval release: no task, no queue read.
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { parentId: true, status: true, workflowStatus: true, workflowDisabled: true },
  });
  if (!task) return null;
  const item = await prisma.workflowQueueItem.findFirst({
    where: { taskId, themeId, status: { in: ['waiting_approval', 'queued', 'running'] } },
    orderBy: { id: 'desc' },
    select: { id: true, status: true, result: true },
  });
  if (item?.status !== 'queued') return null;
  const mark = parseParkResult(item.result);
  if (mark && mark.kind !== 'decision') return null;
  if (!mark && !isReclaimable(task)) return null;
  const pending = hooks.decisionPending
    ? await hooks.decisionPending(taskId)
    : await isTaskDecisionPending(prisma, taskId);
  return { item, mark, task, pending };
}

/**
 * Park a selected task that waits on a human and give its slot back. Also repairs the state a
 * crash between the park and the release leaves: still waiting → release; decided meanwhile →
 * claim back in place.
 */
async function parkDecisionWait(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
  hooks: DecisionParkHooks,
): Promise<DecisionParkOutcome> {
  const state = await readDecisionWait(prisma, themeId, taskId, hooks).catch((err) => {
    log.warn({ err, themeId, taskId }, '[decision-release] check failed — keeping the slot');
    return null;
  });
  if (!state) return 'kept';
  const { item, mark, task, pending } = state;

  if (mark && item.result !== null) {
    if (pending) return releaseSlot(prisma, themeId, taskId, true);
    if (!(await holdsSlot(prisma, themeId, taskId).catch(() => false))) {
      return 'parked_without_slot';
    }
    await claimReleasedParked(
      prisma,
      { id: item.id, taskId, themeId, result: item.result, mark },
      task.workflowStatus,
    );
    return 'kept';
  }

  if (!pending || (await hasInFlightAgent(prisma, taskId))) return 'kept';
  if (!isParkableResult(item.result)) {
    // CI repair admission / yield / continuation state must not be overwritten (decision D1).
    if (!unparkableReported.has(item.id)) {
      unparkableReported.add(item.id);
      logCycleEvent('task.skipped', {
        theme: themeId,
        task: taskId,
        cause: 'decision_wait_unparkable',
        msg: 'task waits on a human decision but its item carries repair state — slot kept',
      });
    }
    return 'kept';
  }
  const parked = await parkQueueItem(prisma, {
    itemId: item.id,
    taskId,
    mark: decisionMark(),
    fromStatuses: ['queued'],
    expectedResult: item.result,
  });
  // Lost the compare-and-set: the item was claimed or cancelled meanwhile.
  if (!parked) return 'kept';
  await hooks.afterPark?.();
  return releaseSlot(prisma, themeId, taskId, false);
}

/**
 * Scheduler entry: give the slot back when the current (or companion) task, selected but not yet
 * dequeued, waits on a human, then select the next task. Runs before the tenure wall so the human
 * wait is never read as a hang. A failed check or read keeps the slot.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme being advanced / 進めるテーマID
 * @param taskId - Current or companion task / 対象タスクID
 * @param order - Task selection order / タスク選択順序
 * @param globalActive - Current global auto-run active count / グローバルアクティブ数
 * @param barrierHoldSince - Per-theme merge-barrier hold start / マージバリア保留開始時刻
 * @param hooks - Test seams / テスト用の注入点
 * @returns True when the tick is fully handled / 処理済みなら true
 */
export async function releaseAwaitingDecisionSlot(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
  order: 'priority' | 'created',
  globalActive: number,
  barrierHoldSince: Map<number, number>,
  hooks: DecisionParkHooks = {},
): Promise<boolean> {
  const outcome = await parkDecisionWait(prisma, themeId, taskId, hooks);
  if (outcome === 'parked_without_slot') return true;
  if (outcome !== 'released') return false;
  await selectAndEnqueueNextTask(
    prisma,
    themeId,
    order,
    Math.max(0, globalActive - 1),
    barrierHoldSince,
  );
  return true;
}
