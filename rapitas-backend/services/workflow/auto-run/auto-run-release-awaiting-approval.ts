/**
 * auto-run-release-awaiting-approval
 *
 * Scheduler-tick hand-back of a theme slot held by a task whose plan waits for a human
 * (task 1736): replan limit, protected path, forbidden schema change and the manual-approval
 * setting all leave the task at `plan_created` with a `waiting_approval` queue item. The item is
 * parked with an `approval` mark (back to `queued`, invisible to dispatch and the slot count),
 * the slot is released and the theme selects its next task. The mark ends once the task leaves
 * `plan_created`; selection then claims it with the implementer re-check mark.
 *
 * Not responsible for approving or rejecting plans, nor for taking the task lifecycle lock —
 * the caller (advanceActiveTaskLocked / processPausedThemesImpl) already decides under it.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { logCycleEvent } from '../../observability';
import { parseParkResult, isParkableResult, type ParkMark } from './parallel/parked-mark';
import { parkQueueItem } from './parallel/parked-item';
import { claimReleasedParked } from './parallel/parked-selection';
import { readThemeActiveSet, releaseThemeSlot } from './parallel/theme-active-set';
import { notifyAwaitingPlanApproval } from './auto-run-notifications';
import { broadcastAutoRunUpdateImpl } from './auto-run-lifecycle';
import { selectAndEnqueueNextTask } from './auto-run-advance-select';

const log = createLogger('auto-run-release-awaiting-approval');

/** Cycle-log cause recorded when an approval wait gives its slot back. */
export const PLAN_APPROVAL_SLOT_RELEASED_CAUSE = 'plan_approval_slot_released';

const IN_FLIGHT_EXECUTION_STATUSES = ['running', 'pending', 'waiting_for_input'];

/** What {@link parkApprovalWait} did. */
export type ApprovalParkOutcome =
  /** Parked (now or earlier) and the slot was given back. / 印を付けて枠を返した */
  | 'released'
  /** Parked, but the task held no slot (or the theme moved on). / 印はあるが枠は無い */
  | 'parked_without_slot'
  /** Approved while still holding the slot: claimed back in place. / 枠を持ったまま再開 */
  | 'unparked_in_slot'
  /** Not an approval wait (running item, other phase, no item). / 承認待ちではない */
  | 'not_waiting'
  /** An agent is still running for the task. / 実行中のエージェントがある */
  | 'in_flight'
  /** The item's result carries state a mark must not overwrite. / 印を書けない */
  | 'unparkable'
  /** The item changed between the read and the park. / 書き込みの CAS が外れた */
  | 'lost'
  /** The task or its items could not be read. / 読み取れない */
  | 'unreadable';

/** Test seams; unused in production. */
export interface ApprovalParkHooks {
  /** After the mark is written, before the slot is released. */
  afterPark?: () => Promise<void>;
}

interface ApprovalParkInput {
  themeId: number;
  taskId: number;
  /** Theme status the slot release must match (`paused_approval` for an old pause row). */
  expectedThemeStatus?: string;
}

interface OpenItem {
  id: number;
  status: string;
  result: string | null;
}

/** The approval-wait mark: no peers, no expiry — only a human decision ends it. */
function approvalMark(): ParkMark {
  return {
    kind: 'approval',
    peerTaskIds: [],
    peerPrNumbers: [],
    files: [],
    since: new Date().toISOString(),
    until: null,
    reason: 'plan awaiting human approval',
  };
}

async function readState(
  prisma: PrismaClient,
  taskId: number,
): Promise<{ workflowStatus: string | null; item: OpenItem | null } | null> {
  const model = (prisma as { workflowQueueItem?: { findFirst?: unknown } }).workflowQueueItem;
  // Older test doubles have no findFirst: treat as unreadable and keep the legacy path.
  if (typeof model?.findFirst !== 'function') return null;
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true },
    });
    if (!task) return null;
    const item = await prisma.workflowQueueItem.findFirst({
      where: { taskId, status: { in: ['waiting_approval', 'queued', 'running'] } },
      orderBy: { id: 'desc' },
      select: { id: true, status: true, result: true },
    });
    return { workflowStatus: task.workflowStatus ?? null, item: item ?? null };
  } catch (err) {
    log.warn({ err, taskId }, '[approval-release] state unreadable — keeping the slot');
    return null;
  }
}

/**
 * Whether an agent execution may still be live for the task; true when unreadable.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task to check / 対象タスク
 * @returns True when in flight or unknown / 実行中か不明なら true
 */
export async function hasInFlightAgent(prisma: PrismaClient, taskId: number): Promise<boolean> {
  try {
    const rows = await prisma.agentExecution.findMany({
      where: { status: { in: IN_FLIGHT_EXECUTION_STATUSES }, session: { config: { taskId } } },
      select: { id: true },
      take: 1,
    });
    return rows.length > 0;
  } catch {
    // Unreadable: treat as in flight so a live agent's item is never rewritten.
    return true;
  }
}

/**
 * Whether the task is the theme's head or a companion; false when the set is unreadable.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param taskId - Task to check / 対象タスク
 * @returns True when the task holds a slot / 枠を持っていれば true
 */
export async function holdsSlot(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
): Promise<boolean> {
  const set = await readThemeActiveSet(prisma, themeId);
  if (!set.readable) return false;
  return set.headTaskId === taskId || set.companions.some((c) => c.taskId === taskId);
}

async function releaseSlot(
  prisma: PrismaClient,
  input: ApprovalParkInput,
  recovered: boolean,
): Promise<ApprovalParkOutcome> {
  const freed = await releaseThemeSlot(
    prisma,
    input.themeId,
    input.taskId,
    'released',
    undefined,
    false,
    input.expectedThemeStatus,
  );
  if (freed === 'not_member') return 'parked_without_slot';
  // NOTE: no WorkflowTransition — a newer latest cause would hide the plan hold from
  // isPlanHoldAwaitingHuman and the approval-notification dedupe (plan-human-hold.ts).
  logCycleEvent('task.awaiting_approval', {
    theme: input.themeId,
    task: input.taskId,
    cause: PLAN_APPROVAL_SLOT_RELEASED_CAUSE,
    recovered,
    msg: 'plan awaiting approval — slot given back, item parked until a human decides',
  });
  log.info(
    { themeId: input.themeId, taskId: input.taskId, recovered },
    '[approval-release] plan waits for a human — slot given back',
  );
  await notifyAwaitingPlanApproval(input.themeId, input.taskId).catch(() => {});
  broadcastAutoRunUpdateImpl(input.themeId);
  return 'released';
}

/**
 * Park a task whose plan waits for a human and give its slot back. Also repairs the two states
 * a crash between the park and the release can leave: a parked item still holding the slot is
 * released (still waiting) or claimed back in place (approved meanwhile).
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param input - Theme, task and the theme status the release must match / 対象
 * @param hooks - Test seams / テスト用の注入点
 * @returns What was done / 実施内容
 */
export async function parkApprovalWait(
  prisma: PrismaClient,
  input: ApprovalParkInput,
  hooks: ApprovalParkHooks = {},
): Promise<ApprovalParkOutcome> {
  const state = await readState(prisma, input.taskId);
  if (!state) return 'unreadable';
  const { workflowStatus, item } = state;
  if (!item || item.status === 'running') return 'not_waiting';

  if (item.status === 'queued') {
    const mark = parseParkResult(item.result);
    if (mark?.kind !== 'approval' || item.result === null) return 'not_waiting';
    if (workflowStatus === 'plan_created') return releaseSlot(prisma, input, true);
    if (await holdsSlot(prisma, input.themeId, input.taskId).catch(() => false)) {
      const claimed = await claimReleasedParked(
        prisma,
        { id: item.id, taskId: input.taskId, themeId: input.themeId, result: item.result, mark },
        workflowStatus,
      );
      return claimed ? 'unparked_in_slot' : 'lost';
    }
    return 'parked_without_slot';
  }

  // waiting_approval
  if (workflowStatus !== 'plan_created') return 'not_waiting';
  if (await hasInFlightAgent(prisma, input.taskId)) return 'in_flight';
  if (!isParkableResult(item.result)) return 'unparkable';
  const parked = await parkQueueItem(prisma, {
    itemId: item.id,
    taskId: input.taskId,
    mark: approvalMark(),
    fromStatuses: ['waiting_approval'],
    expectedResult: item.result,
  });
  if (!parked) return 'lost';
  await hooks.afterPark?.();
  return releaseSlot(prisma, input, false);
}

/**
 * Scheduler entry: give the slot back when the current (or companion) task's plan waits for a
 * human, then select the next task. Runs before the tenure wall so a long human wait is never
 * read as a hang.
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
export async function releaseAwaitingApprovalSlot(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
  order: 'priority' | 'created',
  globalActive: number,
  barrierHoldSince: Map<number, number>,
  hooks: ApprovalParkHooks = {},
): Promise<boolean> {
  const outcome = await parkApprovalWait(prisma, { themeId, taskId }, hooks);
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
